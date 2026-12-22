/**
 * An MCP app: a tool's own page, in a sandboxed frame. The page talks to SF
 * Agents only with messages (MCP Apps, 2026-01-26); what it may do is decided
 * here and by the server, and anything that leaves the app asks first.
 */

import { getJson, postJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { confirmDialog } from './dialogs.js';
import { createButton, scheme } from './vendor/sfgl/src/ui/index.js';

const PROTOCOL = '2026-01-26';

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {object} a the artifact  @param {{send: (text: string) => void}} hooks */
export function openMcpApp(a, { send }) {
  const base = `/api/artifacts/${encodeURIComponent(a.id)}`;
  let app = null;
  let closed = false;
  let asking = Promise.resolve();
  const frame = document.createElement('iframe');
  frame.className = 'ap-frame';
  frame.title = a.title;
  frame.setAttribute('sandbox', 'allow-scripts allow-forms');
  frame.setAttribute('referrerpolicy', 'no-referrer');

  // The sandboxed page has no origin to name, so messages go to its window.
  const post = (message) => frame.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*');
  /** One question at a time; none once the sheet is closed. */
  const ask = (...question) => (asking = asking.catch(() => false).then(() => !closed && confirmDialog(...question)));

  const context = () => ({
    theme: scheme() === 'dark' ? 'dark' : 'light',
    displayMode: 'fullscreen',
    availableDisplayModes: ['fullscreen'],
    containerDimensions: { width: frame.clientWidth, height: frame.clientHeight },
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: 'web',
    deviceCapabilities: { touch: matchMedia('(any-pointer: coarse)').matches, hover: matchMedia('(any-hover: hover)').matches },
    toolInfo: { tool: app.tool },
  });

  const requests = {
    ping: () => ({}),
    'ui/initialize': () => ({
      protocolVersion: PROTOCOL,
      hostInfo: { name: 'SF Agents', version: '1' },
      hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {}, logging: {}, message: { text: {} } },
      hostContext: context(),
    }),
    'tools/call': async (p) => {
      const call = { action: 'call', tool: String(p.name ?? ''), arguments: p.arguments ?? {} };
      let reply = await postJson(`${base}/app`, call);
      if (reply.needsApproval) {
        const allowed = await ask(`Allow “${call.tool}”?`, `The app wants to use this tool of ${app.server}:\n${JSON.stringify(call.arguments, null, 2).slice(0, 1000)}`, 'Allow');
        if (!allowed) throw new RpcError(-32000, 'The person did not allow this call.');
        reply = await postJson(`${base}/app`, { ...call, approved: true });
      }
      return reply.result;
    },
    'resources/read': (p) => postJson(`${base}/app`, { action: 'read', uri: String(p.uri ?? '') }),
    'resources/list': () => postJson(`${base}/app`, { action: 'resources' }),
    'ui/open-link': async (p) => {
      let url;
      try {
        url = new URL(p.url);
      } catch {
        return { isError: true };
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return { isError: true };
      if (!(await ask('Open this link?', url.href.slice(0, 500), 'Open'))) return { isError: true };
      window.open(url.href, '_blank', 'noopener');
      return {};
    },
    'ui/message': async (p) => {
      const blocks = [p.content ?? []].flat();
      const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      if (!text || !(await ask('Send this message?', text.slice(0, 1500), 'Send'))) return { isError: true };
      send(text);
      return {};
    },
    'ui/request-display-mode': () => ({ mode: 'fullscreen' }),
  };

  async function onMessage(e) {
    if (e.source !== frame.contentWindow || !app) return;
    const m = e.data;
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return;
    if (m.id === undefined) {
      if (m.method === 'ui/notifications/initialized') {
        ready = true;
        tellSize();
        post({ method: 'ui/notifications/tool-input', params: { arguments: app.arguments } });
        post({ method: 'ui/notifications/tool-result', params: app.result });
      } else if (m.method === 'ui/notifications/request-teardown') ctx.close();
      return;
    }
    try {
      if (!Object.hasOwn(requests, m.method)) throw new RpcError(-32601, 'Method not found');
      const result = await requests[m.method](m.params ?? {});
      if (!closed) post({ id: m.id, result });
    } catch (error) {
      if (!closed) post({ id: m.id, error: { code: error.code ?? -32000, message: error.message } });
    }
  }

  /** The app hears its size once it has started, and once per change: not for every frame of the sheet's animation. */
  let ready = false;
  let sizeTimer = 0;
  const tellSize = () => {
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => {
      if (ready && !closed) post({ method: 'ui/notifications/host-context-changed', params: { containerDimensions: { width: frame.clientWidth, height: frame.clientHeight } } });
    }, 150);
  };
  const resized = new ResizeObserver(tellSize);

  const target = document.createElement('p');
  target.className = 'ap-target';
  const ctx = openSheet({
    title: a.title,
    detents: ['large'],
    className: 'ap-sheet',
    trailing: createButton({ symbol: 'arrow.clockwise', aria: 'Reload', size: 'large', onClick: () => app && (frame.src = `${base}/app`) }).el,
    build(sheet) {
      sheet.body.classList.add('ap-body');
      const host = document.createElement('div');
      host.className = 'ap-host';
      host.dataset.noSheetDrag = '';
      if (scheme() === 'dark') host.style.background = '#1c1c1e';
      host.append(frame);
      sheet.body.append(target, host);
    },
    onClose: () => {
      closed = true;
      clearTimeout(sizeTimer);
      resized.disconnect();
      window.removeEventListener('message', onMessage);
    },
  });
  window.addEventListener('message', onMessage);
  resized.observe(frame);
  target.textContent = 'Loading…';
  getJson(`${base}/app-info`)
    .then((info) => {
      if (closed) return;
      app = info;
      target.textContent = info.sites.length ? `From ${info.server} · can reach ${info.sites.join(', ')}` : `From ${info.server}`;
      frame.src = `${base}/app`;
    })
    .catch((error) => (target.textContent = error.message));
  return ctx;
}

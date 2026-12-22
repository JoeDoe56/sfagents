/**
 * The agent tree: "You" at the top, each agent the person has messaged under
 * it, and under every agent the threads it started, down to their real depth
 * (see treelayout.js). Agents nobody has messaged come last. Tapping one of
 * your agents switches the chat to it; tapping an agent another agent
 * started opens their thread read-only, with its agent sheet and a stop
 * button. Agents working right now pulse; the sheet follows the threads
 * while it is open.
 */

import { getJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { showMenu } from './menu.js';
import { applySymbol } from './vendor/sfgl/src/symbols.js';
import { showError } from './dialogs.js';
import { layoutThreads } from './treelayout.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A steady hue per agent, so an agent has the same color wherever it appears. */
function hueOf(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

/**
 * @param {{current?: string, onEditFile?: (file: string) => void, onEditAgent?: (id: string) => void, onUseAgent?: (id: string) => void,
 *   onOpenThread?: (key: string, actions: {agent: string, busy: boolean}) => void, onStopThread?: (key: string) => Promise<void>,
 *   onOpenStatus?: (node: object, actions: object[]) => void}} [o]
 */
export function openAgentTree(o = {}) {
  let agents = [];
  let threads = [];
  let messaged = [];
  let working = [];
  let current = o.current ?? null;
  let root = null;
  let timer = 0;
  let lastSig = '';

  /** What can be done with a running agent, listed under its status. */
  function actionsFor(node) {
    const a = node.agent;
    return [
      node.yours && a.id !== current && o.onUseAgent ? { label: 'Chat With This Agent', action: () => o.onUseAgent(a.id) } : null,
      node.thread && o.onOpenThread ? { label: 'Show Thread', action: () => o.onOpenThread(node.thread) } : null,
      o.onEditAgent ? { label: 'Agent Sheet', action: () => o.onEditAgent(a.id) } : null,
      node.thread && o.onStopThread ? { label: 'Stop', destructive: true, action: () => o.onStopThread(node.thread).then(poll) } : null,
    ].filter(Boolean);
  }

  function menuFor(node, card) {
    const a = node.agent;
    if (!a) return;
    // At work: what it is doing.
    if (node.busy && o.onOpenStatus) return o.onOpenStatus(node, actionsFor(node));
    // Your own agent: switch the chat to it.
    if (node.yours) {
      if (a.id !== current && o.onUseAgent) return o.onUseAgent(a.id);
      return showMenu({
        anchor: card,
        align: 'start',
        title: a.description || undefined,
        groups: [[
          o.onEditAgent ? { label: 'Agent Sheet', symbol: 'gear', action: () => o.onEditAgent(a.id) } : null,
          a.file && o.onEditFile ? { label: 'Edit Agent File', symbol: 'square.and.pencil', action: () => o.onEditFile(a.file) } : null,
        ].filter(Boolean)],
      });
    }
    // Started by another agent: its thread with that agent, read-only, plus the agent sheet and stop.
    if (node.thread) {
      return showMenu({
        anchor: card,
        align: 'start',
        title: a.description || undefined,
        groups: [[
          o.onOpenThread ? { label: 'Show Thread', symbol: 'text.alignleft', action: () => o.onOpenThread(node.thread) } : null,
          o.onEditAgent ? { label: 'Agent Sheet', symbol: 'gear', action: () => o.onEditAgent(a.id) } : null,
          node.busy && o.onStopThread ? { label: 'Stop', symbol: 'stop.circle', destructive: true, action: () => o.onStopThread(node.thread).then(poll) } : null,
        ].filter(Boolean)],
      });
    }
    // Not messaged yet: start a conversation with it, or edit it.
    showMenu({
      anchor: card,
      align: 'start',
      title: a.description || undefined,
      groups: [[
        o.onUseAgent ? { label: 'Message This Agent', symbol: 'checkmark.circle', action: () => o.onUseAgent(a.id) } : null,
        o.onEditAgent ? { label: 'Agent Sheet', symbol: 'gear', action: () => o.onEditAgent(a.id) } : null,
      ].filter(Boolean)],
    });
  }

  function card(node, kind) {
    const a = node.agent;
    const c = el(kind === 'you' || a ? 'button' : 'div', 'tree-card');
    if (c.tagName === 'BUTTON') c.type = 'button';
    if (kind === 'you') c.classList.add('root', 'you');
    if (!a && kind !== 'you') c.classList.add('missing');
    if (node.busy) c.classList.add('working');
    c.style.setProperty('--hue', String(hueOf(node.id)));
    const label = kind === 'you' ? 'You' : (a?.name ?? node.id);
    const avatar = el('span', 'tree-avatar', label.trim().charAt(0).toUpperCase());
    const text = el('span', 'tree-text');
    const name = el('span', 'tree-name', label);
    if (a && node.yours && a.id === current) name.append(el('span', 'tree-tag', 'Chatting'));
    text.append(name);
    let sub = '';
    if (kind === 'you') sub = '';
    else if (!a) sub = 'Not loaded: no agent file with this name';
    else if (node.thread) sub = [`Thread ${node.instance}`, a.model].filter(Boolean).join(' · ');
    else sub = a.model ?? '';
    if (sub) text.append(el('span', 'tree-sub', sub));
    text.append(el('span', 'tree-live', node.busy ? 'Working' : ''));
    c.append(avatar, text);
    if (kind === 'you') c.disabled = true;
    else if (c.tagName === 'BUTTON') {
      c.setAttribute('aria-label', `${label}${sub ? `, ${sub}` : ''}`);
      c.addEventListener('click', () => menuFor(node, c));
    }
    return c;
  }

  function branch(node, kind) {
    const li = el('li', 'tree-node');
    li.append(card(node, kind));
    if (node.children.length) {
      const ul = el('ul', 'tree-children');
      for (const child of node.children) ul.append(branch(child));
      li.append(ul);
    }
    return li;
  }

  function render(body) {
    body.replaceChildren();
    const { you, others } = layoutThreads(agents, threads, messaged, working);
    const ul = el('ul', 'tree-root');
    ul.append(branch({ id: 'you', agent: null, busy: false, children: you }, 'you'));
    body.append(ul);
    if (others.length) {
      body.append(el('h3', 'tree-heading', 'Not messaged yet'));
      const rest = el('ul', 'tree-root');
      for (const n of others) rest.append(branch(n));
      body.append(rest);
    }
    if (!agents.length) body.append(el('p', 'tree-note', 'No agents are loaded.'));
    body.append(el('p', 'tree-note', 'A line is a thread: the agent above wrote to the one below. Tap an agent at work to see what it is doing, and your other agents to chat with them; agents another agent started can be watched or stopped.'));
  }

  const sigOf = () => JSON.stringify([threads.map((t) => [t.key, t.busy, t.parent]), messaged, working, current]);

  async function load(body) {
    try {
      const [all, th] = await Promise.all([getJson('/api/agents'), getJson('/api/threads').catch(() => ({ threads: [], messaged: [] }))]);
      agents = all.agents ?? [];
      current = o.current ?? all.current ?? current;
      threads = th.threads ?? [];
      messaged = th.messaged ?? (current ? [current] : []);
      working = th.working ?? [];
      lastSig = sigOf();
      render(body);
    } catch (error) {
      showError(error.message, "Couldn't load the agents");
    }
  }

  async function poll() {
    try {
      const th = await getJson('/api/threads');
      threads = th.threads ?? [];
      messaged = th.messaged ?? messaged;
      working = th.working ?? [];
      if (sigOf() !== lastSig && root) {
        lastSig = sigOf();
        render(root);
      }
    } catch {
      // the next poll tries again
    }
  }

  const ctx = openSheet({
    title: 'Agent Tree',
    detents: ['large'],
    className: 'tree-sheet',
    build(sheet) {
      root = el('div', 'tree');
      sheet.body.append(root);
      load(root);
      timer = setInterval(poll, 2000);
    },
    onClose: () => clearInterval(timer),
  });
  return ctx;
}

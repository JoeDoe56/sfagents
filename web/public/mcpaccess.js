/**
 * Agent sheet → MCP Servers: which servers the agent may use, and for each of
 * a server's tools whether it is Off, asks first or is On. Changes are saved
 * to the agent's file at once, one after the other.
 */

import { getJson, postJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { showError } from './dialogs.js';
import { createRow, createSection, createTabs } from './vendor/sfgl/src/ui/index.js';

const MODES = [{ id: 'off', label: 'Off' }, { id: 'ask', label: 'Ask First' }, { id: 'on', label: 'On' }];
const LABEL = { ask: 'Ask first', on: 'On', mixed: 'Set per tool' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The agent's access to one server: every tool alike ('off', 'ask', 'on') or 'mixed', and the mode of a tool. */
function accessTo(access, server) {
  const entry = access.mcpServers.find((g) => (typeof g === 'string' ? g : g.server) === server);
  const listed = entry && typeof entry !== 'string' ? entry.tools : undefined;
  const prefix = `mcp__${server}__`;
  const every = access.autoApprove.includes(`${prefix}*`);
  const own = access.autoApprove.filter((a) => a.startsWith(prefix) && a !== `${prefix}*`).map((a) => a.slice(prefix.length));
  const all = !entry ? 'off' : listed ? 'mixed' : every ? 'on' : own.length ? 'mixed' : 'ask';
  return {
    all,
    named: [...new Set([...(listed ?? []), ...own])],
    mode: (tool) => (!entry || (listed && !listed.includes(tool)) ? 'off' : every || own.includes(tool) ? 'on' : 'ask'),
  };
}

/** The three-position control. 'mixed' shows no selection. */
function modeControl(label, value, onChange) {
  const holder = el('div', 'mcp-modes');
  let tabs = null;
  const set = (next) => {
    if (tabs && next !== 'mixed') {
      holder.classList.remove('mixed');
      tabs.select(next, { notify: false });
      return;
    }
    // The control cannot go back to no selection, so it is made again.
    tabs?.destroy();
    tabs = createTabs({
      variant: 'segment',
      items: MODES.map((m) => ({ ...m, aria: `${label}: ${m.label}` })),
      selected: next,
      onChange: (mode) => {
        holder.classList.remove('mixed');
        onChange(mode);
      },
    });
    tabs.el.setAttribute('aria-label', label);
    holder.classList.toggle('mixed', next === 'mixed');
    holder.replaceChildren(tabs.el);
  };
  set(value);
  return { el: holder, set, destroy: () => tabs?.destroy() };
}

/** @param {{agent: string, onChanged: () => void}} options */
export function openMcpAccess({ agent, onChanged }) {
  let data = null;
  let access = { mcpServers: [], autoApprove: [] };
  let queue = Promise.resolve();
  let waiting = 0;
  let toolSheet = null; // the open tool sheet's {render}

  async function load() {
    data = await getJson(`/api/mcp?agent=${encodeURIComponent(agent)}`);
    access = data.access;
    render();
  }

  /** Saves one change after those before it; a refused one shows what is really set. */
  function save(server, change) {
    waiting++;
    queue = queue.then(async () => {
      try {
        const { tools } = await postJson('/api/mcp', { action: 'grant', agent, server, ...change });
        waiting--;
        if (waiting) return; // a later change is on its way
        access = { mcpServers: tools.mcpServers ?? [], autoApprove: tools.autoApprove ?? [] };
        render();
        onChanged();
      } catch (error) {
        waiting--;
        showError(error.message, "Couldn't change the access");
        await load().catch(() => {});
        toolSheet?.render();
        onChanged();
      }
    });
  }

  const ctx = openSheet({
    title: 'MCP Servers',
    detents: ['large'],
    className: 'st-sheet',
    build(sheet) {
      sheet.body.append(createSection({ rows: [createRow({ title: 'Connecting…' })] }).el);
    },
  });

  function render() {
    const rows = data.servers.map((s) => {
      const { all } = accessTo(access, s.name);
      const attached = all !== 'off';
      const count = `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`;
      const state = s.status === 'connected' ? count : `Failed: ${s.error ?? s.status}`;
      const subtitle = [s.blocked ?? state, attached ? LABEL[all] : null].filter(Boolean).join(' · ');
      // Out of reach: the reason instead of a switch, unless it is attached and can be detached.
      if (s.blocked && !attached) return createRow({ icon: 'wrench.fill', iconTint: '#8e8e93', title: s.name, subtitle, wrap: true });
      const row = createRow({
        icon: 'wrench.fill',
        iconTint: '#30b0c7',
        title: s.name,
        subtitle,
        wrap: true,
        accessory: attached ? 'chevron' : 'none',
        toggle: { checked: attached, onChange: (on) => save(s.name, { all: on ? 'ask' : 'off' }) },
        onTap: () => (attached ? openTools(s) : row.setChecked(!row.checked, true)),
      });
      return row;
    });
    if (!rows.length) rows.push(createRow({ title: 'No MCP servers', subtitle: 'Add one in Settings → MCP Servers.', wrap: true }));
    ctx.body.replaceChildren(createSection({ rows, note: 'Servers from Settings. Attaching one lets the agent use it, asking you before each call. Tap an attached server to choose tool by tool.' }).el);
    ctx.refresh();
  }

  function openTools(s) {
    let controls = [];
    const view = { render: () => {} };
    const sheet = openSheet({
      title: s.name,
      detents: ['large'],
      className: 'st-sheet',
      build() {},
      onClose: () => {
        for (const c of controls) c.destroy();
        if (toolSheet === view) toolSheet = null;
      },
    });
    toolSheet = view;

    view.render = () => {
      for (const c of controls) c.destroy();
      const now = accessTo(access, s.name);
      const known = new Set(s.tools.map((t) => t.name));
      // Tools the file names but the server does not list now keep their setting.
      const tools = [...s.tools, ...now.named.filter((n) => !known.has(n)).map((name) => ({ name, description: 'The server does not list this tool now.' }))];
      const modes = new Map(tools.map((t) => [t.name, now.mode(t.name)]));
      const each = new Map();
      const all = modeControl('All tools', now.all, (mode) => {
        for (const [name, control] of each) {
          modes.set(name, mode);
          control.set(mode);
        }
        save(s.name, { all: mode });
      });
      const line = (title, text, control, icon) => {
        const row = el('div', 'sf-row mcp-tool');
        const name = el('span', 'mcp-tool-name', title);
        if (icon) {
          const image = el('img', 'mcp-tool-icon');
          image.alt = '';
          image.src = icon;
          name.prepend(image);
        }
        row.append(name);
        if (text) row.append(el('span', 'mcp-tool-text', text));
        row.append(control.el);
        return row;
      };
      const rows = tools.map((t) => {
        const control = modeControl(t.name, modes.get(t.name), (mode) => {
          modes.set(t.name, mode);
          const used = new Set(modes.values());
          // All off detaches the server; all asking is the same as All tools at Ask First.
          all.set(used.size === 1 && !used.has('on') ? mode : 'mixed');
          save(s.name, { tools: Object.fromEntries(modes) });
        });
        each.set(t.name, control);
        const hint = t.annotations?.readOnlyHint === true ? 'Only reads' : t.annotations?.destructiveHint === true ? 'Can delete or overwrite' : null;
        return line(t.title || t.annotations?.title || t.name, [hint, t.description].filter(Boolean).join(' · '), control, t.icon);
      });
      controls = [all, ...each.values()];
      const trusted = s.definition?.trust === true ? ' mcp.json trusts this server, so its tools never ask, even at Ask First.' : '';
      sheet.body.replaceChildren(
        createSection({ rows: [line('All Tools', '', all)], note: `Also covers tools the server adds later. Off for every tool detaches the server.${trusted}` }).el,
        ...(rows.length ? [createSection({ title: 'Tools', rows, note: 'What a tool does is the server’s own description.' }).el] : []),
      );
      sheet.refresh();
    };
    view.render();
  }

  load().catch((error) => {
    ctx.body.replaceChildren(createSection({ rows: [createRow({ title: error.message, wrap: true })] }).el);
  });
}

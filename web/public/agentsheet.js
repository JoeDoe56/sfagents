import { openFullControlJournal } from './full-control.js';
/**
 * The send button's sheet: the agent, its reasoning effort and how full its
 * working context is. The medium detent shows the agent (a pop-up button
 * that opens a menu of the project's agents, as Calendar's do), the
 * reasoning slider and the context bar; the large one adds the context
 * breakdown, in the spirit of Qwen Code's /context, laid out the Apple way.
 * Changes are staged: the check button saves them, the close button, a swipe
 * down or Escape drop them.
 */

import { getJson, postJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { createRow, createSection, createGroup, createButton, icon as sfIcon } from './vendor/sfgl/src/ui/index.js';
import { applySymbol } from './vendor/sfgl/src/symbols.js';
import { showError, confirmDialog, toast, alertDialog } from './dialogs.js';
import { showMenu } from './menu.js';
import { openAgentTree } from './agenttree.js';
import { openAgentEditor } from './agenteditor.js';
import { openWorkspaces } from './workspaces.js';

const LEVEL_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function sym(name, size) {
  const i = el('i');
  applySymbol(i, name, { size });
  return i;
}

export function tokensText(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}K`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, '')}M`;
}

const pct = (x) => `${Math.round(Math.max(0, Math.min(1, x)) * 100)}%`;

// ------------------------------------------------------------------ the slider

/**
 * ChatGPT's effort slider, the Apple way: a glass capsule with a dot per
 * level; the chosen range fills blue up to a white knob. The knob follows
 * the finger, the track stretches a little past either end, and on release
 * the knob springs to the nearest level. Arrow keys step; a tap jumps.
 */
export function effortSlider({ levels, value, onInput, onChange, label, onMove }) {
  const root = el('div', 'ag-slider');
  root.setAttribute('role', 'slider');
  root.tabIndex = 0;
  root.setAttribute('aria-label', label);
  root.setAttribute('aria-valuemin', '0');
  root.setAttribute('aria-valuemax', String(levels.length - 1));
  const track = el('div', 'ag-track');
  const fill = el('div', 'ag-fill');
  const dots = levels.map(() => el('span', 'ag-dot'));
  const knob = el('div', 'ag-knob');
  track.append(...dots, fill, knob);
  root.append(track);

  const KNOB = 32;
  const FILL_PAD = 4; // fill inset inside the track
  const RING = 4; // blue around the knob
  let index = Math.max(0, levels.indexOf(value));
  let pos = index; // continuous position in levels
  let dragging = null;
  let anim = 0;

  function geometry() {
    const w = track.clientWidth;
    const first = FILL_PAD + RING + KNOB / 2;
    const last = w - first;
    return { w, first, step: (last - first) / Math.max(1, levels.length - 1) };
  }

  function draw(p, stretch = 0) {
    track.style.left = stretch < 0 ? `${stretch}px` : '0px';
    track.style.right = stretch > 0 ? `${-stretch}px` : '0px';
    const { first, step } = geometry();
    const cx = first + p * step;
    knob.style.translate = `${cx - KNOB / 2}px 0`;
    fill.style.width = `${cx + KNOB / 2 + RING - FILL_PAD}px`;
    dots.forEach((d, i) => {
      d.style.left = `${first + i * step}px`;
      d.classList.toggle('under', first + i * step <= cx + 1);
    });
    if (stretch || track.dataset.moved) onMove?.();
    track.dataset.moved = stretch ? '1' : '';
    const nearest = Math.round(Math.max(0, Math.min(levels.length - 1, p)));
    if (nearest !== shown) {
      shown = nearest;
      onInput?.(levels[nearest]);
      if (dragging) navigator.vibrate?.(4);
    }
    root.setAttribute('aria-valuenow', String(nearest));
    root.setAttribute('aria-valuetext', LEVEL_NAMES[levels[nearest]] ?? levels[nearest]);
  }
  let shown = index;

  function animateTo(target, from = pos) {
    cancelAnimationFrame(anim);
    const start = performance.now();
    const ms = reduced.matches ? 0 : 380;
    const fromStretch = parseFloat(track.dataset.stretch || '0');
    const step = (now) => {
      const t = ms ? Math.min(1, (now - start) / ms) : 1;
      // A spring with a small overshoot.
      const e = 1 - Math.exp(-7 * t) * Math.cos(5.2 * t);
      pos = from + (target - from) * (t >= 1 ? 1 : e);
      draw(pos, fromStretch * (1 - Math.min(1, t * 2)));
      if (t < 1) anim = requestAnimationFrame(step);
      else track.dataset.stretch = '0';
    };
    anim = requestAnimationFrame(step);
  }

  // Every pick is reported, also one on the level already shown: the shown
  // level can be a placeholder (the reasoning bar sits on Medium when no effort
  // is saved, the context bar on the stop nearest an unlisted size), and
  // picking it must save it.
  function commit(next) {
    index = next;
    animateTo(next);
    onChange?.(levels[next]);
  }

  function posAt(clientX) {
    const r = track.getBoundingClientRect();
    const { first, step } = geometry();
    return (clientX - r.left - first) / step;
  }

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    cancelAnimationFrame(anim);
    const p = posAt(e.clientX);
    const onKnob = Math.abs(p - pos) < 0.6;
    dragging = { id: e.pointerId, startX: e.clientX, offset: onKnob ? pos - p : 0, moved: false, tapTo: Math.round(Math.max(0, Math.min(levels.length - 1, p))) };
    root.setPointerCapture(e.pointerId);
    root.classList.add('active');
    e.preventDefault();
  });
  root.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    if (!dragging.moved && Math.abs(e.clientX - dragging.startX) < 4) return;
    dragging.moved = true;
    let p = posAt(e.clientX) + dragging.offset;
    const max = levels.length - 1;
    let stretch = 0;
    const { step } = geometry();
    if (p < 0) {
      stretch = Math.max(-24, p * step * 0.3);
      p = 0;
    } else if (p > max) {
      stretch = Math.min(24, (p - max) * step * 0.3);
      p = max;
    }
    pos = p;
    track.dataset.stretch = String(stretch);
    draw(pos, stretch);
  });
  const release = (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    const d = dragging;
    dragging = null;
    root.classList.remove('active');
    commit(d.moved ? Math.round(pos) : d.tapTo);
  };
  root.addEventListener('pointerup', release);
  root.addEventListener('pointercancel', release);
  root.addEventListener('keydown', (e) => {
    const map = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
    if (e.key in map) {
      e.preventDefault();
      commit(Math.max(0, Math.min(levels.length - 1, index + map[e.key])));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      commit(e.key === 'Home' ? 0 : levels.length - 1);
    }
  });
  new ResizeObserver(() => {
    if (!dragging && !track.dataset.moved) draw(pos);
  }).observe(root);
  requestAnimationFrame(() => draw(pos));

  return {
    element: root,
    set(v) {
      const i = levels.indexOf(v);
      if (i < 0 || i === index || dragging) return;
      index = i;
      animateTo(i);
    },
  };
}

// ------------------------------------------------------------------ the context bar

/** A bar like the drives': label, used/total and percentage on one line inside it. */
export function usageBar(label) {
  const root = el('div', 'usage-bar ag-unit');
  const fill = el('span', 'usage-fill');
  const text = el('span', 'usage-text');
  const name = el('span', 'usage-name', label);
  const amount = el('span', 'usage-amount', '');
  const percent = el('span', 'usage-pct', '');
  text.append(name, amount, percent);
  root.append(fill, text);
  return {
    element: root,
    set(used, total, amountText) {
      const f = total > 0 ? used / total : 0;
      fill.style.width = `${(Math.max(0, Math.min(1, f)) * 100).toFixed(2)}%`;
      root.classList.toggle('warn', f >= 0.8 && f < 0.9);
      root.classList.toggle('full', f >= 0.9);
      amount.textContent = amountText;
      percent.textContent = pct(f);
      root.setAttribute('aria-label', `${label}: ${amountText}, ${pct(f)}`);
    },
  };
}

// ------------------------------------------------------------------ the plan's usage

function resetText(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const left = ms - Date.now();
  if (left <= 0) return 'now';
  if (left < 24 * 3600_000) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/**
 * One bar for the plan's two limits, split in two like a drive's: the
 * 5-hour window on the left, the week on the right, each filled to its
 * share used. The reset times are on the line below.
 */
export function planBar() {
  const root = el('div', 'plan-bar ag-unit');
  const bar = el('div', 'plan-track');
  const caption = el('p', 'plan-caption');
  const parts = {};
  for (const [key, label] of [['fiveHour', '5 Hours'], ['weekly', 'Week']]) {
    const seg = el('div', 'plan-seg');
    const fill = el('span', 'usage-fill');
    const text = el('span', 'usage-text');
    const pctNode = el('span', 'usage-pct', '—');
    text.append(el('span', 'usage-name', label), pctNode);
    seg.append(fill, text);
    bar.append(seg);
    parts[key] = { seg, fill, pct: pctNode, label };
  }
  root.append(bar, caption);
  return {
    element: root,
    /** `info` is /api/agent/usage's answer. */
    set(info) {
      root.hidden = !info?.supported;
      if (!info?.supported) return;
      const u = info.usage;
      const resets = [];
      for (const key of ['fiveHour', 'weekly']) {
        const p = parts[key];
        const w = u?.[key];
        const f = w ? w.usedPercent / 100 : 0;
        p.fill.style.width = `${(Math.max(0, Math.min(1, f)) * 100).toFixed(2)}%`;
        p.seg.classList.toggle('warn', !!w && f >= 0.8 && f < 0.9);
        p.seg.classList.toggle('full', !!w && f >= 0.9);
        p.pct.textContent = w ? pct(f) : '—';
        p.seg.setAttribute('aria-label', w ? `${p.label}: ${pct(f)} used${w.resetsAt ? `, resets ${resetText(w.resetsAt)}` : ''}` : `${p.label}: not reported yet`);
        if (w?.resetsAt) resets.push(`${key === 'fiveHour' ? '5-hour' : 'Weekly'} limit resets ${resetText(w.resetsAt)}`);
      }
      if (u?.limitReached) resets.unshift('Limit reached');
      // OpenRouter: credits instead of plan windows.
      const credits = u?.credits;
      root.classList.toggle('credits', !!credits);
      if (credits) {
        const money = (n) => `$${n.toFixed(2)}`;
        const f = credits.limit ? credits.used / credits.limit : 0;
        const p = parts.fiveHour;
        p.fill.style.width = `${(Math.max(0, Math.min(1, f)) * 100).toFixed(2)}%`;
        p.seg.classList.toggle('warn', f >= 0.8 && f < 0.9);
        p.seg.classList.toggle('full', f >= 0.9);
        p.seg.querySelector('.usage-name').textContent = 'Credits';
        p.pct.textContent = credits.limit ? pct(f) : money(credits.used);
        parts.weekly.seg.hidden = true;
        caption.textContent = [credits.limit ? `${money(credits.used)} of ${money(credits.limit)} used, ${money(credits.remaining ?? credits.limit - credits.used)} left` : `${money(credits.used)} spent`, credits.today !== undefined ? `${money(credits.today)} today` : ''].filter(Boolean).join(' · ');
        caption.hidden = false;
        return;
      }
      parts.weekly.seg.hidden = false;
      parts.fiveHour.seg.querySelector('.usage-name').textContent = parts.fiveHour.label;
      caption.textContent = resets.length
        ? resets.join(' · ')
        : info.error
          ? `Usage unavailable: ${info.error}`
          : u
            ? ''
            : info.kind === 'anthropic'
              ? 'Claude reports usage during a reply; it shows here after the next one.'
              : 'Usage shows here once the account reports it.';
      caption.hidden = !caption.textContent;
    },
  };
}

// ------------------------------------------------------------------ the sheet

const CATEGORY_COLORS = {
  system: '#bf5af2',
  builtin: '#0a84ff',
  mcp: '#64d2ff',
  agents: '#ff9f0a',
  conversation: '#30d158',
  index: '#ffd60a',
  messages: '#ff375f',
};

let current = null;

/** Opens the sheet (or brings the open one forward). Returns a handle the app refreshes after each reply. */
export function openAgentSheet({ agent, onSaved, onEditFile } = {}) {
  if (current) return current;
  let info = agent ?? null;
  let context = null;
  let network = null;
  let slider = null;
  let bar = null;
  let plan = null;
  const parts = {};
  // The project's agents (for the menu), what is saved, and what is staged.
  let agents = [];
  let saved = { agent: info?.id ?? null, reasoning: info?.reasoning ?? null, account: info?.account ?? null, model: info?.modelChoice ?? null };
  const staged = { ...saved };
  const levelsOf = () => info?.levels ?? ['low', 'medium', 'high', 'xhigh', 'max'];
  const agentById = (id) => agents.find((a) => a.id === id);
  // A model choice as a key ('' for the default), and the entry a choice means (the default when null).
  const modelKey = (m) => (m ? `${m.provider}\0${m.model}` : '');
  const modelOf = (models, choice) => models.find((m) => (choice ? m.provider === choice.provider && m.model === choice.model : m.default)) ?? models.find((m) => m.default) ?? models[0];

  function stagedAgent() {
    return agentById(staged.agent) ?? info;
  }

  /** Shows the staged agent and effort, and marks the sheet changed when they differ from what is saved. */
  const changed = () => staged.agent !== saved.agent || (staged.reasoning ?? null) !== (saved.reasoning ?? null) || (staged.account ?? null) !== (saved.account ?? null) || modelKey(staged.model) !== modelKey(saved.model);

  function showStaged(animate = true) {
    const a = stagedAgent();
    parts.agentRow.setValue(a?.name ?? a?.id ?? 'Agent');
    // Accounts are the saved agent's (another agent's show once it is saved).
    const sameAgent = staged.agent === saved.agent;
    const accounts = sameAgent ? (info?.accounts ?? []) : [];
    const account = accounts.find((x) => x.name === staged.account) ?? accounts[0];
    parts.accountRow.el.hidden = !sameAgent || accounts.length === 0;
    parts.accountRow.setValue(account?.name ?? '');
    parts.accountRow.update({ accessory: accounts.length < 2 ? 'none' : 'menu', disabled: accounts.length < 2 });
    // The account row changes the medium height.
    requestAnimationFrame(() => ctx.refresh());
    // The model row: the saved agent's models, shown from two up.
    const models = sameAgent ? (info?.models ?? []) : [];
    const picked = models.length ? modelOf(models, staged.model) : null;
    parts.modelRow.el.hidden = models.length < 2;
    parts.modelRow.setValue(picked?.model ?? '');
    parts.modelRow.update({ accessory: models.length < 2 ? 'none' : 'menu', disabled: models.length < 2 });
    parts.agentSection.setNote(picked?.model ?? (sameAgent ? account?.model : null) ?? a?.model ?? '');
    parts.agentRow.setSubtitle(a?.description ?? '');
    const levels = levelsOf();
    const value = staged.reasoning && levels.includes(staged.reasoning) ? staged.reasoning : 'medium';
    parts.level.textContent = staged.reasoning ? (LEVEL_NAMES[value] ?? value) : 'Default';
    if (animate) slider.set(value);
    parts.agentRow.update({ accessory: agents.length < 2 && !!agents.length ? 'none' : 'menu', disabled: agents.length < 2 && !!agents.length });
    ctx.setDirty(changed());
  }

  function pickModel() {
    const models = staged.agent === saved.agent ? (info?.models ?? []) : [];
    if (models.length < 2) return;
    const current = modelOf(models, staged.model);
    const item = (m) => ({
      label: m.model,
      detail: [m.default ? 'Default' : null, (m.providers?.length ? m.providers.join(', ') : m.provider) || null].filter(Boolean).join(' · '),
      checked: m === current,
      action: () => {
        staged.model = m.default ? null : { provider: m.provider, model: m.model };
        showStaged(false);
      },
    });
    showMenu({ anchor: parts.modelRow.anchor, align: 'end', placement: 'cover', groups: [models.map(item)] });
  }

  function pickAccount() {
    const accounts = info?.accounts ?? [];
    if (accounts.length < 2) return;
    const listed = accounts.filter((a) => a.listed);
    const others = accounts.filter((a) => !a.listed);
    const item = (a) => ({
      label: a.name,
      detail: [a.model, a.available ? null : 'not set up'].filter(Boolean).join(' · '),
      checked: a.name === (staged.account ?? accounts[0].name),
      disabled: !a.available,
      action: () => {
        staged.account = a.name;
        showStaged(false);
      },
    });
    showMenu({ anchor: parts.accountRow.anchor, align: 'end', placement: 'cover', title: listed.length > 1 ? 'In order: the next takes over at a limit' : undefined, groups: [listed.map(item), others.map(item)] });
  }

  /** The agent editor; the sheet shows what it saved. */
  function editAgent(name) {
    openAgentEditor({
      ...(name ? { agent: name } : {}),
      onEditFile,
      onSaved: () => (loadAgent(), loadContext()),
      onDeleted: () => loadAgent(),
    });
  }

  function pickAgent() {
    showMenu({
      anchor: parts.agentRow.anchor,
      align: 'end',
      placement: 'cover',
      groups: [
        [{ label: 'New Agent…', symbol: 'plus', action: () => editAgent() }],
        agents.map((a) => ({
          label: a.name ?? a.id,
          detail: a.model,
          checked: a.id === staged.agent,
          action: () => {
            if (a.id === staged.agent) return;
            staged.agent = a.id;
            staged.account = a.id === saved.agent ? saved.account : null;
            staged.model = a.id === saved.agent ? saved.model : null;
            // Each agent keeps its own effort.
            staged.reasoning = a.id === saved.agent ? saved.reasoning : (a.reasoning ?? null);
            showStaged();
          },
        })),
      ],
    });
  }

  function showMcp() {
    openSheet({
      title: 'MCP Servers',
      detents: ['large'],
      className: 'st-sheet',
      build(sheet) {
        const attached = new Set((info?.mcpServers ?? []).map((s) => (typeof s === 'string' ? s : s.server)));
        sheet.body.append(el('p', 'sf-section-note', 'Servers from Settings → MCP Servers that this agent may use.'));
        getJson('/api/mcp')
          .then(({ servers = [] }) => {
            const rows = servers.map((s) =>
              createRow({ title: s.name, subtitle: `${s.status} · ${s.tools.length} tools`, value: attached.has(s.name) ? 'On' : 'Off', wrap: true }),
            );
            sheet.body.append(createSection({ rows }).el);
          })
          .catch((error) => showError(error.message, "Couldn't load MCP servers"));
      },
    });
  }

  // The agent's long-term memory file: plain text, saved with the revision last read.
  function showMemory() {
    const q = info?.id ? `?agent=${encodeURIComponent(info.id)}` : '';
    let memory = null;
    // Same card field as the agent editor's Instructions: full width, monospace, character count in the header.
    const area = el('textarea', 'ae-instructions');
    area.setAttribute('aria-label', 'Memory');
    area.rows = 16;
    area.spellcheck = true;
    area.placeholder = 'Lasting facts, preferences and lessons…';
    const count = el('span', 'ae-count', '');
    const countLine = () => (count.textContent = `${area.value.length.toLocaleString()} characters`);
    area.addEventListener('input', countLine);
    const box = el('div', 'sf-row ae-area');
    box.append(area);
    const section = createSection({
      title: 'Memory',
      rows: [box],
      note: 'Kept for every copy of this agent, in every conversation. Lasting facts, your preferences, project conventions and lessons only: not the current task (that goes in the plan) and no secrets. About 8 KB.',
    });
    section.el.querySelector('.sf-section-title')?.append(count);
    // A revision conflict is shown as an sfgl alert.
    const showConflict = (message) => alertDialog({ title: 'Memory changed', message, actions: [{ label: 'OK', role: 'default' }] });
    openSheet({
      title: 'Memory',
      detents: ['large'],
      className: 'ag-memory-sheet',
      onConfirm: async () => {
        const res = await fetch(`/api/agent-memory${q}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: area.value, revision: memory?.revision ?? 0 }) });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          if (res.status === 409) showConflict('Memory changed since you opened it. Reopen it to see the latest, then add your change again.');
          else showError(body.error || 'Memory could not be saved.');
          return false;
        }
        memory = await res.json();
        toast('Memory saved');
      },
      build(sheet) {
        sheet.body.append(section.el);
        countLine();
        getJson(`/api/agent-memory${q}`).then((m) => {
          memory = m;
          area.value = m.text;
          countLine();
        }).catch((e) => showError(e?.message || 'Memory could not be read.'));
      },
    });
  }

  function showTree() {
    const tree = openAgentTree({
      current: staged.agent ?? info?.id,
      onEditFile,
      onEditAgent: (id) => editAgent(id),
      // Picking an agent in the tree stages it here, as the menu does.
      onUseAgent: (id) => {
        const a = agentById(id);
        if (!a) return;
        staged.agent = a.id;
        staged.account = a.id === saved.agent ? saved.account : null;
        staged.reasoning = a.id === saved.agent ? saved.reasoning : (a.reasoning ?? null);
        staged.model = a.id === saved.agent ? saved.model : null;
        showStaged();
        tree.close();
      },
    });
  }

  // The gear opens the agent editor.
  const gear = createButton({
    symbol: 'gear',
    aria: 'Edit the agent',
    size: 'large',
    onClick: () => {
      const a = stagedAgent();
      if (a?.id) editAgent(a.id);
    },
  });
  const ctx = openSheet({
    title: 'Agent',
    detents: ['medium', 'large'],
    className: 'ag-sheet',
    trailing: gear.el,
    build(sheet) {
      const body = sheet.body;
      // The agent and its account: rows with a pop-up value, as Calendar's are.
      parts.agentRow = createRow({ title: 'Agent', value: info?.name ?? info?.id ?? 'Agent', accessory: 'menu', wrap: true, onTap: pickAgent });
      parts.accountRow = createRow({ title: 'Account', value: info?.account ?? '', accessory: 'menu', onTap: pickAccount });
      parts.accountRow.el.hidden = true;
      parts.modelRow = createRow({ title: 'Model', value: '', accessory: 'menu', onTap: pickModel });
      parts.modelRow.el.hidden = true;
      // Who can message whom: a sheet of its own.
      parts.treeRow = createRow({ icon: 'person.2', iconTint: '#5e5ce6', title: 'Agent Tree', accessory: 'chevron', onTap: showTree });
      parts.mcpRow = createRow({ icon: 'server.rack', iconTint: '#30b0c7', title: 'MCP Servers', value: String((info?.mcpServers ?? []).length), accessory: 'chevron', onTap: showMcp });
      parts.agentSection = createSection({ rows: [parts.agentRow, parts.accountRow, parts.modelRow, parts.mcpRow], note: info?.model ?? '' });
      const line = parts.agentSection.el;
      const workspacesRow = createRow({ icon: 'folder', iconTint: '#ff9f0a', title: 'Workspaces', accessory: 'chevron', onTap: () => openWorkspaces() });
      const fullControlRow = createRow({ icon: 'clock', iconTint: '#ff9f0a', title: 'Full Control Files', accessory: 'chevron', onTap: () => openFullControlJournal() });
      const memoryRow = createRow({ icon: 'doc.text', iconTint: '#30b0c7', title: 'Memory', accessory: 'chevron', onTap: () => showMemory() });
      const treeSection = createSection({ rows: [parts.treeRow, workspacesRow, fullControlRow, memoryRow] }).el;

      const effort = el('div', 'ag-effort');
      const label = el('p', 'ag-label ag-unit');
      label.append(el('strong', '', 'Reasoning'), (parts.level = el('span', '', '')));
      const levels = info?.levels ?? ['low', 'medium', 'high', 'xhigh', 'max'];
      const value = info?.reasoning && levels.includes(info.reasoning) ? info.reasoning : 'medium';
      parts.level.textContent = info?.reasoning ? LEVEL_NAMES[value] : 'Default';
      slider = effortSlider({
        levels,
        value,
        label: 'Reasoning effort',
        onMove: () => sheet.invalidateGlass(),
        onInput: (v) => (parts.level.textContent = LEVEL_NAMES[v] ?? v),
        onChange: (v) => {
          staged.reasoning = v;
          showStaged(false);
        },
      });
      effort.append(label, slider.element);

      plan = planBar();
      plan.set(null);
      bar = usageBar('Context');
      bar.set(0, 1, '');
      const marker = el('div', 'ag-medium-end');
      marker.dataset.mediumEnd = '';

      parts.details = el('div', 'ag-details');
      body.append(line, treeSection, effort, plan.element, bar.element, marker, parts.details);
      // The slider's capsule is Liquid Glass, as ChatGPT's is.
      sheet.addGlass(slider.element.querySelector('.ag-track'), 'control');
    },
    onConfirm: async () => {
      const body = {};
      if (staged.agent && staged.agent !== saved.agent) body.agent = staged.agent;
      else if ((staged.account ?? null) !== (saved.account ?? null) && staged.account) body.account = staged.account;
      if (!body.agent && modelKey(staged.model) !== modelKey(saved.model)) body.model = staged.model;
      if ((staged.reasoning ?? null) !== (saved.reasoning ?? null) || body.agent) body.reasoning = staged.reasoning;
      if (!Object.keys(body).length) return true;
      try {
        info = await postJson('/api/agent', body);
        saved = { agent: info.id, reasoning: info.reasoning, account: info.account ?? null, model: info.modelChoice ?? null };
        onSaved?.(info);
        loadUsage();
        return true;
      } catch (error) {
        showError(error.message, "Couldn't change the agent");
        return false;
      }
    },
    onClose: () => {
      clearInterval(timer);
      current = null;
    },
  });

  async function loadContext() {
    loadUsage();
    try {
      [context, network] = await Promise.all([getJson('/api/agent/context'), getJson('/api/agent/network').catch(() => null)]);
      render();
    } catch (error) {
      parts.details.replaceChildren(el('p', 'sf-section-note', error.message));
    }
  }

  async function loadUsage() {
    try {
      showUsage(await getJson('/api/agent/usage'));
    } catch {
      // the bar keeps what it showed
    }
  }

  function showUsage(info) {
    // The server sends the account the agent replies with now.
    const was = plan.element.hidden;
    plan.set(info);
    if (was !== plan.element.hidden) requestAnimationFrame(() => ctx.refresh());
  }

  async function loadAgent() {
    try {
      const [one, all] = await Promise.all([getJson('/api/agent'), getJson('/api/agents')]);
      const untouched = !changed();
      info = one;
      agents = all.agents;
      saved = { agent: info.id, reasoning: info.reasoning, account: info.account ?? null, model: info.modelChoice ?? null };
      if (untouched) Object.assign(staged, saved);
      showStaged();
    } catch {
      // the row keeps what the page knew
    }
  }

  // Tool families the person opened stay open when the numbers refresh.
  const openFamilies = new Set();

  /** A tool's definition exactly as the model receives it. */
  function showTool(item) {
    const schema = item.schema ?? {};
    openSheet({
      title: item.name,
      detents: ['large'],
      className: 'ag-tool-sheet',
      build(sheet) {
        const meta = el('p', 'ag-tool-meta', item.partOf ? `Counted in ${item.partOf} · ${item.detail}` : `${tokensText(item.tokens)} tokens${item.detail ? ` · ${item.detail}` : ''}`);
        const desc = el('p', 'ag-tool-desc', schema.description || 'No description.');
        if (item.partOf) {
          // A command run through another tool (sfa-artifact in the shell).
          sheet.body.append(meta, desc, el('h3', 'ag-tool-label', 'Usage'), el('pre', 'ag-tool-json', schema.usage ?? ''));
          return;
        }
        const label = el('h3', 'ag-tool-label', 'Parameters');
        const pre = el('pre', 'ag-tool-json', JSON.stringify(schema.parameters ?? {}, null, 2));
        const rawLabel = el('h3', 'ag-tool-label', 'As sent');
        const raw = el('pre', 'ag-tool-json', JSON.stringify(schema));
        sheet.body.append(meta, desc, label, pre, rawLabel, raw);
      },
    });
  }

  function render() {
    const c = context;
    if (!c) return;
    bar.set(c.used, c.budget, `${tokensText(c.used)}/${tokensText(c.budget)}`);
    const d = parts.details;
    d.replaceChildren();

    // The whole budget, part by part.
    const total = c.budget;
    const strip = el('div', 'ag-strip ag-unit');
    for (const cat of c.categories) {
      if (cat.tokens <= 0) continue;
      const seg = el('span');
      seg.style.flexGrow = String(cat.tokens);
      seg.style.background = CATEGORY_COLORS[cat.id];
      seg.title = `${cat.label}: ${tokensText(cat.tokens)}`;
      strip.append(seg);
    }
    const reserve = el('span', 'reserve');
    reserve.style.flexGrow = String(c.reserve);
    reserve.title = `Reserved for the turn: ${tokensText(c.reserve)}`;
    const free = el('span', 'free');
    free.style.flexGrow = String(Math.max(0, c.free));
    strip.append(reserve, free);

    const head = el('div', 'ag-summary ag-unit');
    head.append(el('strong', '', `${tokensText(c.used)} of ${tokensText(total)} tokens`), el('span', '', `${pct(c.used / total)} used · ${tokensText(c.free)} free`));

    const key = (color) => {
      const dot = el('span', 'ag-dot-key');
      dot.style.background = color;
      return dot;
    };
    const legendRow = (color, label, tokens, extra) =>
      createRow({ leadingNode: key(color), title: label, value: `${tokensText(tokens)}${extra ? ` · ${extra}` : ''}` });
    const legend = [];
    for (const cat of c.categories) {
      if (cat.tokens <= 0 && cat.id !== 'messages') continue;
      legend.push(legendRow(CATEGORY_COLORS[cat.id], cat.label, cat.tokens, pct(cat.tokens / total)));
    }
    legend.push(legendRow('repeating-linear-gradient(135deg, rgba(235,235,245,0.5) 0 2px, transparent 2px 4px)', 'Reserved for the turn', c.reserve, pct(c.reserve / total)));
    legend.push(legendRow('rgba(120,120,128,0.35)', 'Free', c.free, pct(c.free / total)));

    const usage = createSection({ title: 'Usage', rows: [], note: '' });
    usage.el.querySelector('.sf-group').before(strip, head);
    usage.group.add(...legend);
    const sections = [usage.el];

    if (c.problem) sections.push(createSection({ rows: [createRow({ title: c.problem, wrap: true, destructive: true })] }).el);

    // Tools, per family, expandable like Qwen Code's per-tool lists.
    const families = c.categories.filter((cat) => cat.items?.length);
    if (families.length) {
      const group = createGroup();
      for (const cat of families) {
        const kids = cat.items.map((it) =>
          createRow({ title: it.name, value: it.partOf ? it.detail : `${it.detail ? `${it.detail} · ` : ''}${tokensText(it.tokens)}`, accessory: 'chevron', onTap: () => showTool(it) }),
        );
        for (const k of kids) k.el.classList.add('nested');
        const chevron = sfIcon('chevron.right', 12);
        chevron.classList.add('sf-row-chevron');
        let openFamily = openFamilies.has(cat.id);
        const head = createRow({
          leadingNode: key(CATEGORY_COLORS[cat.id]),
          title: `${cat.label} (${cat.items.length})`,
          value: tokensText(cat.tokens),
          accessoryNode: chevron,
          onTap: () => {
            openFamily = !openFamily;
            if (openFamily) openFamilies.add(cat.id);
            else openFamilies.delete(cat.id);
            chevron.classList.toggle('open', openFamily);
            if (openFamily) {
              let after = head.el;
              for (const k of kids) {
                after.after(k.el);
                after = k.el;
              }
            } else for (const k of kids) k.el.remove();
            ctx.refresh();
          },
        });
        group.add(head);
        if (openFamily) {
          chevron.classList.add('open');
          for (const k of kids) group.add(k);
        }
      }
      sections.push(createSection({ title: 'Tools', group }).el);
    }

    // What the agents' containers connected to, allowed or refused (the Network log).
    if (network) {
      const entries = network.entries.slice(0, 30);
      const rows = entries.map((e) => createRow({
        icon: e.allowed ? 'checkmark.circle' : 'xmark.octagon',
        iconTint: e.allowed ? '#34c759' : '#ff3b30',
        title: e.host + (e.port && e.port !== 443 ? `:${e.port}` : ''),
        subtitle: [new Date(e.time).toLocaleTimeString(), e.agent, e.command ? (e.command.length > 60 ? `${e.command.slice(0, 59)}…` : e.command) : '', e.reason ?? ''].filter(Boolean).join(' · '),
        value: e.allowed ? 'Allowed' : 'Blocked',
        wrap: true,
      }));
      if (!rows.length) rows.push(createRow({ title: 'No requests yet', disabled: true }));
      sections.push(createSection({
        title: 'Network',
        rows,
        note: `This agent's network level is "${network.level}": ${{ off: 'no network', pkg: 'package registries only', git: 'package registries and Git hosts', on: 'the internet' }[network.level] ?? network.level}. This computer and the local network are never reachable. Every agent's connections, newest first.`,
      }).el);
    }

    // The window itself.
    const fact = (label, value) => createRow({ title: label, value, wrap: true });
    const facts = [
      fact('Model', c.model),
      fact("Model's context window", c.modelWindow ? `${tokensText(c.modelWindow)} tokens` : 'Not reported'),
      fact('Working budget', `${tokensText(c.budget)} tokens`),
      fact('Kept free for each turn', `${tokensText(c.reserve)} tokens`),
      fact('Recent exchanges kept', `${c.exchanges.included} of ${c.exchanges.sinceReset} (up to ${c.exchanges.recentLimit})`),
      fact('Sections in the index', `${c.sections.shown} of ${c.sections.total}`),
    ];
    const usageText = (u) => {
      const split = [];
      if (u.cacheReadTokens) split.push(`${tokensText(u.cacheReadTokens)} cached`);
      if (u.cacheWriteTokens) split.push(`${tokensText(u.cacheWriteTokens)} written to cache`);
      if (Number.isFinite(u.inputTokens) && (u.cacheReadTokens || u.cacheWriteTokens)) split.push(`${tokensText(u.inputTokens)} fresh`);
      return `${tokensText(u.promptTokens ?? 0)} in${split.length ? ` (${split.join(', ')})` : ''} · ${tokensText(u.completionTokens ?? 0)} out${u.reasoningTokens ? ` (${tokensText(u.reasoningTokens)} reasoning)` : ''}`;
    };
    if (c.lastRequest) {
      const u = c.lastRequest.usage;
      facts.push(fact('Last request', usageText(u)));
      if (Number.isFinite(u.cost)) facts.push(fact('Last request cost', `$${u.cost.toFixed(u.cost < 0.01 ? 4 : 3)}`));
    }
    if (c.run?.requests) {
      facts.push(fact(c.run.running ? 'This reply so far' : 'Last reply', `${usageText(c.run.usage)} · ${c.run.requests} request${c.run.requests === 1 ? '' : 's'}`));
      if (Number.isFinite(c.run.usage.cost)) facts.push(fact(c.run.running ? 'This reply’s cost' : 'Last reply cost', `$${c.run.usage.cost.toFixed(3)}`));
    }
    sections.push(createSection({ title: 'Window', rows: facts }).el);

    const reset = createRow({
      title: 'Start a Fresh Context',
      destructive: true,
      center: true,
      disabled: !!c.running,
      onTap: async () => {
        const ok = await confirmDialog('Start a fresh context?', 'Later replies will not see the earlier messages. They stay stored, and the agent can still search and fetch them.', 'Start Fresh', true);
        if (!ok) return;
        try {
          context = await postJson('/api/agent', { action: 'reset-context' });
          render();
          toast('The next reply starts from a fresh context', { symbol: 'sparkles', timeout: 2200 });
        } catch (error) {
          showError(error.message, "Couldn't start a fresh context");
        }
      },
    });
    sections.push(createSection({ rows: [reset], note: c.calibration ? `Token counts are scaled to what the provider counted for recent requests (×${c.calibration.toFixed(2)} the four-characters-per-token estimate). The last request and reply show the provider's own figures.` : 'Token counts are estimates (about four characters per token) until the provider reports a request; the last request shows what the provider reported.' }).el);
    d.append(...sections);
    ctx.refresh();
  }

  loadAgent();
  loadContext();
  // While open, follow the conversation (a reply changes the messages part).
  const timer = setInterval(() => {
    if (!document.hidden) loadContext();
  }, 15_000);

  current = {
    refresh: () => loadContext(),
    setUsage: (info) => showUsage(info),
    setAgent: (a) => {
      // Another window changed it: follow, unless this sheet has its own changes.
      const untouched = !changed();
      const account = saved.account;
      info = { ...info, ...a };
      saved = { agent: info.id, reasoning: info.reasoning ?? null, account: info.account ?? null, model: info.modelChoice ?? null };
      if (saved.account !== account) loadUsage();
      if (untouched) {
        Object.assign(staged, saved);
        showStaged();
      }
    },
    close: () => ctx.close(),
  };
  return current;
}

export function agentSheetOpen() {
  return current !== null;
}

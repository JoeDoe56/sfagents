import { setFullControl } from './full-control.js';
/**
 * SF Agents web client: iMessage-style conversation, an Apple Maps-style
 * bottom bar that pulls up into a sheet of artifacts, up2k uploads and
 * sfgl glass.
 */

import { applySymbol } from './vendor/sfgl/src/symbols.js';
import { createContentTransitions } from './vendor/sfgl/src/transitions/content.js';
import { initialTier } from './vendor/sfgl/src/core/quality.js';
import { renderMarkdown, looksLikeMarkdown, escapeHtml } from './markdown.js';
import { chatGlass } from './glass.js';
import { createComposer } from './composer.js';
import { SEND_TINT } from './glassvalues.js';
import { renderTiles, createViewer, chatCard } from './artifacts.js';
import { mountView, refreshViews } from './genui.js';
import { openTranscript, refreshTranscript } from './transcript.js';
import { UploadJob } from './up2k.js';
import { createRail } from './rail.js';
import { createMonitor } from './monitor.js';
import { openMonitorWindow } from './windows.js';
import { peekOpen } from './peek.js';
import { createFileManager } from './files.js';
import { sheetOpen, openSheet } from './modalsheet.js';
import { openAgentSheet, agentSheetOpen } from './agentsheet.js';
import { openMcpApp } from './mcpapp.js';
import { openRemoteStatus, stepLine } from './runstatus.js';
import { openAgentTree } from './agenttree.js';
import { openAgentEditor } from './agenteditor.js';
import { openSettingsSheet, settingsEvent } from './settingssheet.js';
import { openTerminal, terminalsChanged } from './terminal.js';
import { openTasks } from './tasks.js';
import { openSearch } from './searchsheet.js';
import { openApp } from './appview.js';
import { openRemoteDesktop, remoteEvent } from './remotesheet.js';
import { goToSignIn, getJson } from './api.js';
import { toast } from './dialogs.js';
import { setupDictation, dictationEvent } from './dictation.js';
import { createGradientUnderlay } from './vendor/sfgl/src/underlay/gradient.js';
import { onHold } from './menu.js';
import { installBubbleMenus } from './bubblemenu.js';
import { springAnimate, springyScroll } from './springs.js';
import { createChatDock } from './chatdock.js';
import { createGitEdge } from './gitedge.js';
import { createModes } from './modes.js';
import { planBox } from './planbox.js';
import { buildServerQuestion } from './serverquestion.js';
import { planProgress } from './plansteps.js';
import { openGitWindow } from './gitwindow.js';
import { configure as configureUi, createSheet, createButton, installPress, lensFor } from './vendor/sfgl/src/ui/index.js';

configureUi({ scheme: 'dark' });

const $ = (id) => document.getElementById(id);
const stage = $('stage');
// The conversation scrolls the page itself, not a box inside it: Safari
// (iOS, and browsers built on it) only shrinks its toolbar and draws the
// page underneath it when the document scrolls. `chat` stands in for the
// scroller with the same few properties the page code used on the old
// scrolling element; the controls stay fixed above the bar.
const chatEl = $('chat');
const page = document.scrollingElement || document.documentElement;
const chat = {
  el: chatEl,
  get scrollTop() { return page.scrollTop; },
  set scrollTop(v) { page.scrollTop = v; },
  get scrollHeight() { return page.scrollHeight; },
  get clientHeight() { return innerHeight; },
  get clientWidth() { return page.clientWidth; },
  getBoundingClientRect() {
    const w = page.clientWidth;
    const h = innerHeight;
    return { top: 0, left: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 };
  },
  scrollTo(...args) { window.scrollTo(...args); },
  addEventListener(type, fn, opts) { window.addEventListener(type, fn, opts); },
  removeEventListener(type, fn, opts) { window.removeEventListener(type, fn, opts); },
};
const thread = $('thread');
// The composer is the main bar's header (see composer.js): sfgl's bar, field and buttons.
const composer = createComposer();
const input = composer.input;
const send = composer.send.el;
const attachBtn = composer.attach.el;
const mic = composer.mic.el;
const attachmentsEl = composer.attachments;
const picker = $('picker');
const sheetScroll = $('sheetScroll');

for (const el of document.querySelectorAll('i[data-symbol]')) applySymbol(el, el.dataset.symbol, el.dataset.size ? { size: Number(el.dataset.size) } : {});

const coarse = matchMedia('(pointer: coarse)').matches;
const params = new URLSearchParams(location.search);

// ------------------------------------------------------------------ state

const state = {
  agent: null,
  speechAgents: [],
  items: [],
  more: false,
  artifacts: [],
  live: null, // { id, segments: [{kind, id, text, status}] }
  approvals: [],
  notices: [],
  reactions: {}, // message id → emoji
  outbox: [], // sent, not yet confirmed by the server: shown at once
  pending: [], // delivered, waiting for the agent to take them (the same on every page)
  agentReactions: {}, // message id → the agent's 👍 or 👎
  reply: null, // the reply view: { root, to } (the thread's first message, the message replied to)
  read: null, // { id, time }: when the agent picked up the last message
  mode: null, // { id, mode }: the temporary mode that is on

  limits: { maxUploadBytes: Infinity, maxAttachments: 20, maxMessageChars: 400000 },
  connected: false,
};
const answered = new Map(); // approval id → decision (kept briefly so the card shows the answer)

// ------------------------------------------------------------------ scrolling

function nearBottom() {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
}

// Follow new content (streaming text, images finishing loading) while the reader is at the bottom.
let stick = true;
let programmaticScroll = false;
function scrollToBottom() {
  programmaticScroll = true;
  chat.scrollTop = chat.scrollHeight;
  stick = true;
}
chat.addEventListener('scroll', () => {
  if (programmaticScroll) {
    programmaticScroll = false;
    return;
  }
  stick = nearBottom();
}, { passive: true });
// The visible area changes with the browser's toolbar and on-screen keyboards.
const followResize = new ResizeObserver(() => {
  if (stick) scrollToBottom();
});
followResize.observe(thread);
addEventListener('resize', () => {
  if (stick) scrollToBottom();
});

// ------------------------------------------------------------------ glass

// App settings (this device only), kept in localStorage.
const QUALITIES = ['auto', 'superfluid', 'glass', 'lite', 'frost', 'static'];
function readSetting(key, fallback) {
  try {
    const raw = localStorage.getItem(`sfagents.${key}`);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}
function writeSetting(key, value) {
  try {
    localStorage.setItem(`sfagents.${key}`, JSON.stringify(value));
  } catch {
    // private mode or storage blocked: the setting lasts for this page only
  }
}
const settings = {
  quality: QUALITIES.includes(params.get('quality')) ? params.get('quality') : QUALITIES.includes(readSetting('quality', 'auto')) ? readSetting('quality', 'auto') : 'auto',
  enterSends: readSetting('enterSends', !coarse) === true,
  reverseSheetScroll: readSetting('reverseSheetScroll', false) === true,
};

configureUi({ quality: settings.quality, reverseSheetScroll: settings.reverseSheetScroll });
// Every button in the app presses like iOS's (the rows and tiles keep their own highlight).
installPress({
  exclude: '.fm-row, .fm-tile, .fm-place, .ui-row, .menu-item, .menu-quick-item, .fm-crumb, .proc-row, .user-row, .tile, .stat, .drive, .ag-slider, .dialog-button, .toast-cancel, .fm-back, .fm-textbtn, .peek-back, summary',
});
const SEND_FADE = { duration: 260 };

// ------------------------------------------------------------------ sheet

let clearance = 100;
let rail = null; // created below
let dock = null; // the diff pills and the scroll-down circle (created below)
// What the dock adds above the bar: all of it lifts the rail; the pills also pad the conversation.
const dockSpace = { height: 0, pills: 0 };
let sheetT = 0;
let aboveBarLayout = '';
/** Places what floats above the bar (the rail, the dock) and pads the conversation's end. */
function layoutAboveBar(next = clearance) {
  const covered = sheetT > 0.03;
  const key = `${Math.round(next)}|${covered}|${dockSpace.height}|${dockSpace.pills}`;
  if (key === aboveBarLayout) return;
  aboveBarLayout = key;
  // Toasts sit above the bar and the dock, from the same clearance the dock uses.
  document.documentElement.style.setProperty('--toast-bottom', `${Math.round(next + 10 + (covered ? 0 : dockSpace.height) + 8)}px`);
  railEl.style.bottom = `${Math.round(next + 12 + (covered ? 0 : dockSpace.height))}px`;
  railEl.classList.toggle('covered', covered);
  gitRailEl.style.bottom = railEl.style.bottom;
  gitRailEl.classList.toggle('covered', covered);
  modeRailEl.classList.toggle('covered', covered);
  const pad = Math.round(next + 18 + (covered ? 0 : dockSpace.pills));
  if (thread.style.getPropertyValue('--chat-bottom') !== `${pad}px`) {
    const atBottom = nearBottom();
    thread.style.setProperty('--chat-bottom', `${pad}px`);
    if (atBottom) scrollToBottom();
  }
}
const railEl = $('rail');
const gitRailEl = $('gitRail');
const modeRailEl = $('modeRail');
sheetScroll.hidden = false;

// The buttons beside the monitor: the same circles as everywhere.
function sideButton(id, label, symbol, size, host = $('sideButtons')) {
  const button = createButton({ symbol, aria: label, glass: 'control' });
  button.el.id = id;
  button.el.classList.add('side');
  button.el.setAttribute('aria-haspopup', 'dialog');
  if (!symbol) button.el.insertAdjacentHTML('afterbegin', host === $('sideButtons') ? TERMINAL_GLYPH : TERMINAL_GLYPH.replace(/width="22" height="22"/, 'width="14" height="14"'));
  else if (size) button.setSymbol(symbol, size);
  host.append(button.el);
  return button;
}
const TERMINAL_GLYPH = '<svg class="term-glyph" viewBox="0 0 24 24" width="22" height="22"><mask id="termGlyphCut"><rect x="0" y="0" width="24" height="24" fill="#fff"/><path d="M7 9.5l3 2.5-3 2.5" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M12.5 15h4.5" stroke="#000" stroke-width="2" stroke-linecap="round"/></mask><rect x="2" y="3.5" width="20" height="17" rx="4.5" fill="currentColor" mask="url(#termGlyphCut)"/></svg>';
sideButton('settingsBtn', 'Settings', 'gear', 23);
// Tasks takes the column Terminal and Remote Desktop had.
sideButton('tasksBtn', 'Tasks', 'list.bullet', 22);
sideButton('searchBtn', 'Search messages and artifacts', 'magnifyingglass', 21);
// The monitor's top left: Files (a folder), Terminal and Remote Desktop in a row, small circles of glass on the monitor's glass, all one size.
const expandButton = createButton({ symbol: 'folder.fill', aria: 'Open Files', glass: 'control', className: 'mon-expand' });
expandButton.setSymbol('folder.fill', 13);
expandButton.el.id = 'monExpand';
$('monExpand').replaceWith(expandButton.el);
sideButton('terminalBtn', 'Terminal', null, undefined, $('monActions')).el.classList.add('mon-expand');
sideButton('remoteBtn', 'Remote Desktop', 'plus.rectangle.fill.on.rectangle.fill', 13, $('monActions')).el.classList.add('mon-expand');

const sheet = createSheet({
  kind: 'bar',
  detents: ['collapsed', 'medium', 'large'],
  label: 'Message and artifacts',
  // The glass behind the bar bends the conversation (see glass.js).
  layerGlass: chatGlass({ chat, thread }),
  header: composer.bar,
  content: sheetScroll,
  onMove: ({ t, clearance: next }) => {
    // The topic rail and the dock sit above the collapsed bar and hide while the sheet is up.
    sheetT = t;
    if (Math.abs(next - clearance) > 0.5) clearance = next;
    layoutAboveBar(next);
    dock?.setBar({ clearance: next, covered: t > 0.03 });
  },
  onDetent: () => {
    if (monitor) updateMonitor();
  },
});
/** The chat-refracting glass behind the bar (glass.js), once the sheet is up. */
const barApi = () => sheet.layer.host?.glass ?? null;
window.sfagents = { sheet, composer };

// ------------------------------------------------------------------ resource monitor

let monitor = null;
monitor = createMonitor({
  root: $('monitor'),
  expandButton: $('monExpand'),
  // Drives arriving or leaving change the monitor's height.
  onDrivesChange: () => sheet.invalidate(),
  // A stat opens its window straight from the sheet.
  onOpen: (key, cell) => openMonitorWindow(key, { from: cell, openInFiles: (path, opts) => openFiles(path, opts) }),
});
/** Read the machine only while the sheet (and so the monitor) is open. */
function updateMonitor() {
  // Paused under a window: the window reads the same things in more detail.
  // Also paused under a modal sheet: its numbers changing would animate over the sheet.
  monitor.setActive(sheet.detent !== 'collapsed' && !document.hidden && !peekOpen() && !sheetOpen() && !document.body.classList.contains('files-open'));
}
document.addEventListener('visibilitychange', updateMonitor);
window.addEventListener('sheetchange', () => updateMonitor());
window.addEventListener('peekchange', updateMonitor);
window.sfagents.monitor = monitor;
sheet.present('collapsed');

// ------------------------------------------------------------------ the dock: diff pills and scroll to the end

dock = createChatDock({
  layer: () => sheet.layer ?? null,
  bar: composer.bar.el,
  chat,
  thread,
  // The repositories moved to the left edge (gitedge.js): the dock keeps only the scroll-down circle.
  onOpenDiff: () => {},
  onLayout: (space) => {
    Object.assign(dockSpace, space);
    layoutAboveBar();
  },
});
dock.setBar({ clearance, covered: false });

// The left edge: every repository any agent can reach, from /api/git.
const gitEdge = createGitEdge({ root: gitRailEl, dots: $('gitRailDots'), list: $('gitRailList'), onOpen: (repo, from) => openGitWindow(repo, from) });
let gitEdgeTimer = 0;
function refreshGitEdge() {
  clearTimeout(gitEdgeTimer);
  gitEdgeTimer = setTimeout(() => getJson('/api/git').then((d) => gitEdge.set(d.repos)).catch(() => {}), 150);
}
refreshGitEdge();
setInterval(refreshGitEdge, 30000);
addEventListener('git-repos-changed', refreshGitEdge);

// Temporary modes (Aside, Fresh): the two dots above the repositories.
const modes = createModes({ root: modeRailEl, dots: $('modeRailDots'), list: $('modeRailList'), pill: $('modePill'), onResult: (d) => applyMode(d) });
const modePlaceholder = () => (state.mode ? ({ aside: 'Aside', fresh: 'Fresh', incognito: 'Incognito' }[state.mode.mode] ?? 'Message') : 'Message');
function showModePlaceholder() {
  if (replyView) return;
  input.placeholder = modePlaceholder();
  input.setAttribute('aria-label', modePlaceholder());
}
/** A mode started or ended: the chat shows (or no longer shows) what was said in it. */
function applyMode(d) {
  state.mode = d.mode ?? null;
  if (d.items) {
    state.items = d.items;
    state.more = d.more;
  }
  if (d.sections) setSections(d.sections);
  modes.set(state.mode);
  showModePlaceholder();
  render();
  updateComposer();
}


/** Redraws the plan box of the open status sheet. */
let planChanged = null;
/** Redraws its steps. */
let stepsChanged = null;

/** A live run's steps for its status sheet: its tool steps, and the model's plain text as notes among them. */
function statusSegments(segments) {
  return segments.filter((seg) => seg.kind !== 'user' && (seg.kind !== 'text' || (seg.plain && seg.text.trim())));
}

/** A run's status sheet: the plan box, then the run's steps as they are shown. */
function openRunStatus(segments, from, run) {
  openSheet({
    title: 'Status',
    from,
    detents: ['medium', 'large'],
    onClose: () => (planChanged = stepsChanged = null),
    build: (ctx) => {
      // The plan box follows the plan while the sheet is open.
      const plan = document.createElement('div');
      const drawPlan = () => plan.replaceChildren(...[planBox(state.plan)].filter(Boolean));
      drawPlan();
      ctx.body.append(plan);
      planChanged = () => {
        drawPlan();
        ctx.refresh();
      };
      const steps = document.createElement('div');
      ctx.body.append(steps);
      let shown = segments;
      const drawSteps = () => {
        // After the run ends, its last steps stay.
        if (state.live && state.live.id === run) shown = statusSegments(state.live.segments);
        // The model's plain text is a note among the steps, with nothing more to open.
        // Every line opens: a step to its command and output, a note (plain text, a message from SF Agents) to its text.
        steps.replaceChildren(...shown.map((seg) => stepLine(seg, seg.note || seg.kind === 'text' ? (line) => openNote(seg.full ?? seg.text, line) : seg.id && !seg.hidden ? (line) => openStep(seg.id, line) : null)));
      };
      drawSteps();
      stepsChanged = () => {
        drawSteps();
        ctx.refresh();
      };
      ctx.refresh();
    },
  });
}

/** A note among a run's steps (the model's plain text, a message from SF Agents), in full. */
function openNote(text, from) {
  openSheet({
    title: 'Note',
    from,
    className: 'step-sheet',
    detents: ['medium', 'large'],
    build: (ctx) => {
      const body = document.createElement('div');
      body.className = 'step-detail';
      const pre = document.createElement('pre');
      pre.className = 'step-note-text';
      pre.textContent = text;
      body.append(pre);
      ctx.body.append(body);
      ctx.refresh();
    },
  });
}

/** One step of the agent's: the command (or call) in full and its output, in a window over the chat. */
function openStep(id, from, query = '') {
  openSheet({
    title: 'Step',
    from,
    className: 'step-sheet',
    detents: ['medium', 'large'],
    build: (ctx) => {
      const body = document.createElement('div');
      body.className = 'step-detail';
      body.textContent = 'Loading…';
      ctx.body.append(body);
      const show = (d) => {
        body.textContent = '';
        const part = (label, text, cls) => {
          const h = document.createElement('h3');
          h.textContent = label;
          const pre = document.createElement('pre');
          pre.className = cls;
          pre.textContent = text;
          body.append(h, pre);
        };
        const status = { ok: '', error: ' · failed', denied: ' · not allowed', cancelled: ' · cancelled', running: ' · running', not_started: ' · not run' }[d.status] ?? ` · ${d.status}`;
        const sub = document.createElement('p');
        sub.className = 'step-tool';
        sub.textContent = `${d.tool}${status}`;
        body.append(sub);
        if (d.command !== undefined) {
          part('Command', d.command, 'step-command');
          const rest = Object.fromEntries(Object.entries(d.args).filter(([k]) => k !== 'command'));
          if (Object.keys(rest).length) part('Options', JSON.stringify(rest, null, 2), 'step-args');
        } else part('Arguments', JSON.stringify(d.args, null, 2), 'step-args');
        part('Output', d.output || '(no output)', 'step-output');
        ctx.refresh();
      };
      const load = () =>
        getJson(`/api/activity/${encodeURIComponent(id)}${query ? `?${query}` : ''}`)
          .then((d) => {
            show(d);
            // A step still running: look again until it ends.
            if (d.status === 'running' && body.isConnected) setTimeout(load, 1500);
          })
          .catch((error) => {
            body.textContent = error.message;
          });
      load();
    },
  });
}

// ------------------------------------------------------------------ time stamps

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function stampHtml(iso) {
  const d = new Date(iso);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  let day;
  if (sameDay(d, now)) day = 'Today';
  else if (sameDay(d, yesterday)) day = 'Yesterday';
  else if (now - d < 6 * 864e5) day = d.toLocaleDateString(undefined, { weekday: 'long' });
  else day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  return `<b>${escapeHtml(day)}</b> ${escapeHtml(time)}`;
}

// ------------------------------------------------------------------ thread rendering

function hashText(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return `${text.length}:${h}`;
}

/** The first message of an item's reply thread (itself when it starts one, or is in none). */
function rootOf(id) {
  return state.items.find((i) => i.id === id)?.replyTo ?? id;
}

/** The live run's finished text: a reply arrives whole, never as it streams. */
function liveTexts() {
  if (!state.live) return [];
  const segs = state.live.segments;
  // The model's own text (plain) is for SF Agents; a failed send (hidden) never reached the person.
  return segs.filter((seg, i) => seg.kind === 'text' && !seg.plain && !seg.hidden && i < segs.length - 1 && seg.text.trim());
}

/** A live message bubble's history id (the server sends it), so its menu and reactions work before the run ends. */
const liveMsgId = (seg) => (seg.msgId ? { id: seg.msgId, agent: state.live?.agent, reaction: state.reactions[seg.msgId] ?? state.agentReactions[seg.msgId] } : {});

const msgEntry = (it, side) => ({
  key: it.id,
  id: it.id,
  type: 'msg',
  side,
  text: it.text,
  agent: it.agent,
  attachments: it.attachments,
  rich: side === 'in',
  root: it.replyTo,
  view: it.view,
  replyable: it.replyable,
  reaction: state.reactions[it.id] ?? state.agentReactions[it.id],
});

/** Flattens items, the live run and approvals into keyed render entries. */
function entries() {
  const out = [];
  let lastTime = 0;
  // A run's steps fold into one status line at its first step; the steps stay in the status sheet.
  const runSteps = new Map();
  const seenRuns = new Set();
  for (const it of state.items) if (it.kind === 'activity' && it.run) runSteps.set(it.run, [...(runSteps.get(it.run) ?? []), it]);
  const push = (e) => out.push(e);
  if (state.more) push({ key: 'more', type: 'more' });
  for (const it of state.items) {
    const t = new Date(it.time).getTime();
    if (Number.isFinite(t) && (it.kind === 'user' || it.kind === 'assistant') && (!lastTime || t - lastTime > 60 * 60 * 1000)) {
      push({ key: `stamp:${it.id}`, type: 'stamp', time: it.time });
    }
    if (Number.isFinite(t) && (it.kind === 'user' || it.kind === 'assistant')) lastTime = t;
    if (it.kind === 'user') pushUser(push, msgEntry(it, 'out'));
    else if (it.kind === 'assistant') push(msgEntry(it, 'in'));
    else if (it.kind === 'activity' && it.run) {
      if (!seenRuns.has(it.run)) {
        seenRuns.add(it.run);
        push({ key: `run:${it.run}`, type: 'runstatus', run: it.run, since: Date.parse(it.runStart ?? it.time), end: it.runEnd ? Date.parse(it.runEnd) : null, segments: runSteps.get(it.run) ?? [] });
      }
    } else if (it.kind === 'activity') pushActivity(push, it.id, it);
    else if (it.kind === 'questions') push({ key: it.id, type: 'questions', questions: it.questions, answered: it.answered });
    else if (it.kind === 'mode') push({ key: it.id, type: 'modeline', op: it.op, mode: it.modeKind, resolution: it.resolution, text: modeLineText(it) });
    else push({ key: it.id, type: 'notice', text: it.text, level: /^Error/.test(it.text) ? 'error' : '', ...(it.limit ? { limit: true } : {}) });
  }
  // Only the newest usage-limit message carries the auto-resume checkbox.
  const limits = out.filter((e) => e.type === 'notice' && e.limit);
  for (const e of limits.slice(0, -1)) delete e.limit;
  // Sent but not yet taken by the agent (Delivered): at the very end, under the
  // live run's steps so far, where they stay once the agent reads them.
  const pushWaiting = () => {
    for (const p of state.pending) pushUser(push, { ...msgEntry(p, 'out'), key: p.id });
    // A message already waiting (pending) is not shown again from the outbox.
    const waiting = new Set(state.pending.map((p) => p.text));
    for (const o of state.outbox) if (!waiting.has(o.text)) pushUser(push, { key: o.key, type: 'msg', side: 'out', text: o.text, root: o.root, view: o.view, pending: true });
  };
  if (state.live) {
    const root = state.live.replyTo;
    // The run's steps live in the status sheet; the thread shows one status line.
    push({ key: `run:${state.live.id}`, type: 'runstatus', run: state.live.id, since: state.live.since, step: planProgress(state.plan?.plan), segments: statusSegments(state.live.segments) });
    const shown = new Set(liveTexts());
    for (const seg of state.live.segments) {
      if (seg.kind === 'user') pushUser(push, msgEntry(seg.item, 'out'));
      else if (seg.kind === 'text') {
        if (shown.has(seg)) push({ key: `live:${state.live.id}:${seg.id}`, ...liveMsgId(seg), type: 'msg', side: 'in', text: seg.text, rich: true, root: seg.replyTo ?? root });
      }
    }
    pushWaiting();
    if (!state.approvals.length) push({ key: `typing:${state.live.id}`, type: 'typing', root });
  } else {
    pushWaiting();
    // Not working, but a wait is registered: one line says what wakes the agent.
    const w = (state.waits ?? [])[0];
    if (w) push({ key: `sleep:${w.id}`, type: 'sleeping', text: (state.waits.length > 1 ? `${w.label} (+${state.waits.length - 1} more)` : w.label) });
  }
  for (const a of state.approvals) push({ key: `approval:${a.id}`, type: 'approval', approval: a, decision: answered.get(a.id) });
  for (const n of state.notices) push({ key: `notice:${n.id}`, type: 'notice', text: n.text, level: n.level });
  const done = decorate(threaded(withReceipt(liveViews(out))));
  // Everything between a mode's dividers (and after one that is still on) is drawn as part of it; a merged one is part of the thread.
  let inMode = null;
  for (const e of done) {
    if (e.type === 'modeline') {
      inMode = e.op === 'start' && e.resolution !== 'merge' ? e.mode : null;
      continue;
    }
    if (inMode) e.mode = inMode;
  }
  return done;
}

/** A message sent from a view: it hangs off a small copy of the view's title, like an inline reply. */
function pushUser(push, e) {
  if (e.view) {
    const a = state.artifacts.find((x) => x.id === e.view);
    push({ key: `viewquote:${e.key}`, type: 'viewquote', view: e.view, text: a?.title ?? 'View' });
    e.threaded = true;
    e.threadEnd = true;
  }
  push(e);
}

/** A view shows live where it last appears in the chat; earlier appearances are cards that point to it. */
function liveViews(out) {
  const seen = new Set();
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i];
    if (e.type !== 'artifact' || e.artifact.type !== 'genui') continue;
    e.live = !seen.has(e.artifact.id);
    seen.add(e.artifact.id);
  }
  return out;
}

/** The entries of one reply thread, for the reply view. */
function threadEntries(root) {
  const out = [];
  for (const it of state.items) {
    if (it.id !== root && it.replyTo !== root) continue;
    if (it.kind === 'user') out.push(msgEntry(it, 'out'));
    else if (it.kind === 'assistant') out.push(msgEntry(it, 'in'));
  }
  for (const p of state.pending) if (p.replyTo === root) out.push({ ...msgEntry(p, 'out'), key: p.id });
  for (const o of state.outbox) if (o.root === root) out.push({ key: o.key, type: 'msg', side: 'out', text: o.text, root, pending: true });
  for (const seg of state.live?.segments ?? []) if (seg.kind === 'user' && seg.item.replyTo === root) out.push(msgEntry(seg.item, 'out'));
  // The live run's texts in this thread: all of them when the run answers it, and inline replies to it from any run.
  for (const seg of liveTexts()) if ((seg.replyTo ?? state.live.replyTo) === root) out.push({ key: `live:${state.live.id}:${seg.id}`, ...liveMsgId(seg), type: 'msg', side: 'in', text: seg.text, rich: true, root });
  if (state.live?.replyTo === root && !state.approvals.length) out.push({ key: `typing:${state.live.id}`, type: 'typing', root });
  for (const e of out) e.root = undefined; // no thread lines inside the thread itself
  return decorate(withReceipt(out));
}

/** "Delivered", then "Read" and when, under the last message sent. */
function withReceipt(out) {
  let last = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].type === 'msg' && out[i].side === 'out') {
      last = i;
      break;
    }
  }
  const e = out[last];
  if (!e || e.pending) return out;
  let text = 'Delivered';
  const answer = out.slice(last + 1).find((x) => x.type === 'msg' && x.side === 'in' && x.id);
  const answerItem = answer && state.items.find((i) => i.id === answer.id);
  const readAt = answerItem?.time ?? (state.read?.id === e.id ? state.read.time : null);
  if (readAt) text = `<b>Read</b> ${escapeHtml(new Date(readAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))}`;
  out.splice(last + 1, 0, { key: `receipt:${e.key}`, type: 'receipt', html: text, root: e.root });
  return out;
}

/**
 * Inline replies in the conversation: the message replied to says how many
 * replies it has; a run of replies hangs off a line from it, and a run that
 * comes later starts with a small copy of that message.
 */
function threaded(out) {
  const counts = new Map();
  for (const it of state.items) if (it.replyTo && (it.kind === 'user' || it.kind === 'assistant')) counts.set(it.replyTo, (counts.get(it.replyTo) ?? 0) + 1);
  for (const o of state.outbox) if (o.root) counts.set(o.root, (counts.get(o.root) ?? 0) + 1);
  for (const seg of liveTexts()) if (seg.replyTo) counts.set(seg.replyTo, (counts.get(seg.replyTo) ?? 0) + 1);
  const result = [];
  let open = null; // the thread whose line is running
  const label = (n) => `${n} ${n === 1 ? 'Reply' : 'Replies'}`;
  for (const e of out) {
    const inThread = e.root && (e.type === 'msg' || e.type === 'typing' || e.type === 'receipt');
    if (inThread && open !== e.root) {
      const root = state.items.find((i) => i.id === e.root);
      result.push({ key: `quote:${e.key}`, type: 'quote', root: e.root, text: root?.text ?? '' });
      result.push({ key: `count:${e.key}`, type: 'replycount', root: e.root, text: label(counts.get(e.root) ?? 0), line: true });
    }
    if (inThread) e.threaded = true;
    open = inThread ? e.root : e.type === 'stamp' ? open : null;
    result.push(e);
    if (e.type === 'msg' && e.id && counts.get(e.id)) {
      result.push({ key: `count:${e.id}`, type: 'replycount', root: e.id, text: label(counts.get(e.id)), line: false });
      open = e.id; // replies right after it continue its line
    }
  }
  // Where each run of replies ends, the line ends; a reply count with replies right below it starts the line.
  for (let i = 0; i < result.length; i++) {
    const e = result[i];
    if (e.type === 'replycount') e.line = !!result[i + 1]?.threaded && result[i + 1].root === e.root;
    if (!e.threaded) continue;
    const next = result.slice(i + 1).find((x) => x.type !== 'receipt');
    e.threadEnd = !next || !next.threaded || next.root !== e.root;
  }
  // A thread that follows its own message straight away needs no copy of it.
  return result.filter((e, i) => !(e.type === 'quote' && result[i - 1]?.type === 'replycount' && result[i - 1].root === e.root) && !(e.type === 'replycount' && e.line && result[i - 1]?.type === 'quote' && result[i - 2]?.type === 'replycount' && result[i - 2].root === e.root));
}

/** Group bubbles: first of a run gets spacing, last gets the tail. */
function decorate(out) {
  const sideOf = (x) => (x && x.type === 'msg' ? x.side : x && x.type === 'typing' ? 'in' : null);
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    if (e.type !== 'msg' && e.type !== 'typing') continue;
    const side = e.type === 'typing' ? 'in' : e.side;
    let next = out[i + 1];
    if (next?.type === 'receipt') next = out[i + 2];
    e.first = sideOf(out[i - 1]) !== side || !!e.reaction;
    e.tail = sideOf(next) !== side || !!next?.reaction;
  }
  return out;
}

/** A tool call: a line, a link to a thread between agents, and an artifact's card after the call that made it. */
function pushActivity(push, key, it) {
  if (it.questions) push({ key: `${key}:q`, type: 'questions', questions: it.questions, answered: it.answered });
  if (it.hidden) return; // a step that shows as something else (a message to the person)
  if (it.thread) push({ key, type: 'threadlink', text: it.text, status: it.status, thread: it.thread, agent: it.agent });
  else push({ key, type: 'activity', text: it.text, status: it.status, ...(it.note ? { note: it.full ?? it.text } : { call: it.id }) });
  if (it.artifact && it.status !== 'error' && it.status !== 'denied') {
    const a = state.artifacts.find((x) => x.id === it.artifact);
    if (a) push({ key: `${key}:art`, type: 'artifact', artifact: a });
  }
}

function bubbleHtml(e) {
  if (e.rich && looksLikeMarkdown(e.text)) return { html: renderMarkdown(e.text), rich: true };
  return { html: escapeHtml(e.text), rich: false };
}

function buildEntry(e) {
  let el;
  switch (e.type) {
    case 'more': {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'load-more';
      el.textContent = 'Show earlier messages';
      el.addEventListener('click', loadEarlier);
      break;
    }
    case 'stamp':
      el = document.createElement('div');
      el.className = 'stamp';
      el.innerHTML = stampHtml(e.time);
      break;
    case 'msg': {
      el = document.createElement('div');
      el.className = `msg ${e.side}${e.first ? ' first' : ''}${e.tail ? ' tail-room' : ''}${e.reaction ? ' reacted' : ''}${e.threaded ? ' threaded' : ''}${e.threadEnd ? ' thread-end' : ''}`;
      if (e.attachments?.length) {
        const media = document.createElement('div');
        media.className = 'media';
        for (const a of e.attachments) {
          if (/^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/.test(a.mime)) {
            const img = document.createElement('img');
            img.src = a.url;
            img.alt = a.name;
            img.loading = 'lazy';
            img.decoding = 'async';
            const link = document.createElement('a');
            link.href = a.url;
            link.target = '_blank';
            link.rel = 'noopener';
            link.append(img);
            media.append(link);
          } else {
            const chip = document.createElement('a');
            chip.className = 'file-chip';
            chip.href = a.url;
            chip.target = '_blank';
            chip.rel = 'noopener';
            const icon = document.createElement('i');
            applySymbol(icon, 'doc', { size: 16 });
            const name = document.createElement('span');
            name.textContent = a.name;
            chip.append(icon, name);
            media.append(chip);
          }
        }
        el.append(media);
      }
      if (e.text && e.text.trim()) {
        const b = document.createElement('div');
        const { html, rich } = bubbleHtml(e);
        b.className = `bubble${rich ? ' rich' : ''}${e.tail ? ' tail' : ''}`;
        b.innerHTML = html;
        if (e.id) b.tabIndex = -1;
        if (e.reaction) {
          const badge = document.createElement('span');
          badge.className = 'reaction';
          badge.textContent = e.reaction;
          badge.setAttribute('aria-label', `Your reaction: ${e.reaction}`);
          b.append(badge);
        }
        el.append(b);
      }
      break;
    }
    case 'receipt':
      el = document.createElement('div');
      el.className = `receipt${e.threaded ? ' threaded' : ''}`;
      el.innerHTML = e.html;
      break;
    case 'quote': {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'reply-quote';
      el.textContent = e.text.replace(/\s+/g, ' ').trim();
      el.setAttribute('aria-label', `Replies to “${el.textContent}”. Open the thread`);
      el.addEventListener('click', () => openReplies(e.root));
      break;
    }
    case 'replycount':
      el = document.createElement('button');
      el.type = 'button';
      el.className = `reply-count${e.line ? ' line' : ''}`;
      el.textContent = e.text;
      el.addEventListener('click', () => openReplies(e.root));
      break;
    case 'runstatus': {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'activity link run-status';
      const label = document.createElement('span');
      const span = (ms) => {
        const s = Math.max(0, Math.floor(ms / 1000));
        return `${s >= 60 ? `${Math.floor(s / 60)}m ` : ''}${s % 60}s`;
      };
      const tick = () => {
        label.textContent = e.end ? `Worked for ${span(e.end - e.since)}` : `Working for ${span(Date.now() - e.since)}${e.step ? ` · ${e.step}` : ''}`;
      };
      tick();
      const timer = e.end ? null : setInterval(() => {
        if (!el.isConnected) return clearInterval(timer);
        tick();
      }, 1000);
      el.append(label);
      el.addEventListener('click', () => openRunStatus(e.segments, el, e.run));
      break;
    }
    case 'sleeping':
      el = document.createElement('div');
      el.className = 'activity run-status sleeping';
      el.textContent = e.text;
      break;
    case 'typing': {
      el = document.createElement('div');
      el.className = `msg in${e.first ? ' first' : ''} tail-room${e.threaded ? ' threaded' : ''}${e.threadEnd ? ' thread-end' : ''}`;
      const t = document.createElement('div');
      t.className = 'typing';
      t.setAttribute('aria-label', 'The agent is working');
      t.innerHTML = '<span></span><span></span><span></span>';
      el.append(t);
      break;
    }
    case 'activity':
      // A step opens a window with the whole command and what it gave back.
      el = document.createElement(e.call || e.note ? 'button' : 'div');
      el.className = `activity ${e.status || ''}${e.call || e.note ? ' step' : ''}`;
      el.textContent = e.text;
      if (e.note) {
        el.type = 'button';
        const note = e.note;
        el.addEventListener('click', () => openNote(note, el));
      } else if (e.call) {
        el.type = 'button';
        el.setAttribute('aria-label', `${e.text}. Show the whole command and its output`);
        const call = e.call;
        el.addEventListener('click', () => openStep(call, el));
      }
      break;
    case 'threadlink': {
      el = document.createElement('button');
      el.type = 'button';
      el.className = `activity link ${e.status || ''}`;
      el.setAttribute('aria-label', `${e.text}. Open the thread`);
      const text = document.createElement('span');
      text.textContent = e.text;
      const chevron = document.createElement('i');
      applySymbol(chevron, 'chevron.right', { size: 10 });
      el.append(text, chevron);
      const writer = e.thread.split('--').find((n) => n !== e.agent) ?? state.agent?.id;
      el.addEventListener('click', () => openTranscript(e.thread, { me: writer }));
      break;
    }
    case 'artifact': {
      el = document.createElement('div');
      el.className = 'msg in first tail-room';
      if (e.artifact.type === 'genui' && e.live && !e.artifact.missing) {
        el.classList.add('genui-msg');
        el.append(mountView(e.artifact, viewHooks).root);
      } else el.append(chatCard(e.artifact, e.artifact.type === 'genui' ? (a) => showView(a.id) : openArtifact));
      break;
    }
    case 'viewquote': {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'reply-quote view-quote';
      const icon = document.createElement('i');
      applySymbol(icon, 'square.grid.2x2', { size: 11 });
      el.append(icon, document.createTextNode(` ${e.text.replace(/\s+/g, ' ').trim()}`));
      el.setAttribute('aria-label', `Sent from the view “${e.text}”. Show the view`);
      el.addEventListener('click', () => showView(e.view));
      break;
    }
    case 'modeline':
      el = document.createElement('div');
      el.className = `mode-line ${e.mode}`;
      el.textContent = e.text;
      break;
    case 'notice':
      el = document.createElement('div');
      el.className = `notice ${e.level || ''}`;
      el.textContent = e.text;
      if (e.limit && state.agent?.autoResume?.enabled) el.append(autoResumeBox());
      break;
    case 'approval':
      el = buildApproval(e.approval, e.decision);
      break;
    case 'questions':
      el = document.createElement('div');
      el.className = 'msg in first tail-room';
      el.append(buildQuestions(e));
      break;
  }
  return el;
}

const RESOLVED = { keep: 'kept out of context', merge: 'merged into the thread', summary: 'summarized into the thread', discard: 'discarded' };
function modeLineText(it) {
  const name = it.modeKind === 'fresh' ? 'Fresh' : 'Aside';
  return it.op === 'start' ? `${name} · ${it.modeKind === 'fresh' ? 'blank slate' : 'not kept in the thread'}` : `${name} ended · ${RESOLVED[it.resolution] ?? ''}`;
}

/** The checkbox by a usage-limit message: this agent carries on by itself when the limit resets. */
function autoResumeBox() {
  const r = state.agent.autoResume;
  const label = document.createElement('label');
  label.className = 'auto-resume';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = r.on;
  box.addEventListener('change', () => {
    postJson('/api/agent', { autoResume: box.checked })
      .then((info) => {
        state.agent = { ...(state.agent ?? {}), ...info };
        render();
      })
      .catch((error) => {
        box.checked = !box.checked;
        notice(error.message, 'error');
      });
  });
  const when = r.on && r.at ? ` at ${new Date(r.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
  label.append(box, document.createTextNode(` Resume when the limit resets${when}`));
  return label;
}

function signature(e) {
  return `${baseSignature(e)}${e.mode ? `|${e.mode}` : ''}`;
}

function baseSignature(e) {
  switch (e.type) {
    case 'msg':
      return `msg|${e.side}|${e.view || ''}|${e.first}|${e.tail}|${hashText(e.text || '')}|${(e.attachments || []).length}|${e.reaction || ''}|${e.threaded ? 't' : ''}${e.threadEnd ? 'e' : ''}`;
    case 'receipt':
      return `receipt|${e.html}|${e.threaded}`;
    case 'quote':
    case 'replycount':
      return `${e.type}|${e.text}|${e.line}`;
    case 'activity':
      return `act|${e.status}|${e.text}`;
    case 'threadlink':
      return `thr|${e.status}|${e.text}|${e.thread}`;
    case 'artifact':
      // A live view redraws itself when its file changes.
      if (e.artifact.type === 'genui') return `view|${e.artifact.id}|${e.live ? 'live' : e.artifact.version}|${e.artifact.missing ? 1 : 0}`;
      return `art|${e.artifact.id}|${e.artifact.version ?? e.artifact.rev}|${e.artifact.title}`;
    case 'viewquote':
      return `vq|${e.view}|${e.text}`;
    case 'runstatus':
      return `run|${e.run}|${e.segments.length}|${e.end || ''}|${e.step || ''}`;
    case 'sleeping':
      return `sleeping|${e.text}`;
    case 'typing':
      return `typing|${e.first}|${e.threaded}|${e.threadEnd}`;
    case 'approval':
      return `approval|${e.decision || ''}`;
    case 'questions':
      return `ask|${e.answered || answeredAsks.has(e.key) ? 1 : 0}|${askKey(e.questions)}`;
    case 'stamp':
      return `stamp|${e.time}`;
    case 'notice': {
      const r = e.limit ? state.agent?.autoResume : null;
      return `notice|${e.text || ''}|${r ? `${r.enabled ? 1 : 0}${r.on ? 1 : 0}${r.at || ''}` : ''}`;
    }
    default:
      return `${e.type}|${e.text || ''}`;
  }
}

// Every message bubble ever shown (by side and text), so a bubble rebuilt
// (a live reply becoming a stored one, a reaction) does not arrive again.
const shownTexts = new Set();
let animateArrivals = false;
let sendFrom = null; // { rect, at }: where the text was when it was sent
const entryByKey = new Map();
const sentAs = new Map(); // stored message id → the key its bubble had while it was being sent
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Brings `list` in line with `wanted`, rebuilding only what changed; returns the new message rows. */
function renderList(list, wanted) {
  const existing = new Map([...list.children].map((el) => [el.dataset.key, el]));
  const arrivals = [];
  const nodes = wanted.map((e) => {
    entryByKey.set(e.key, e);
    const sig = signature(e);
    let el = existing.get(e.key);
    // A sent message keeps its bubble (and the motion it is in) when the server's copy replaces it.
    if (!el && sentAs.has(e.key)) {
      el = existing.get(sentAs.get(e.key));
      if (el) {
        existing.delete(el.dataset.key);
        el.dataset.key = e.key;
        sentAs.delete(e.key);
      }
    }
    if (!el || el.dataset.sig !== sig) {
      const reactionBefore = el?.querySelector('.reaction')?.textContent;
      el?.remove();
      el = buildEntry(e);
      if (e.mode) el.classList.add('in-mode', `mode-${e.mode}`);
      el.dataset.key = e.key;
      el.dataset.sig = sig;
      if (e.reaction && reactionBefore !== e.reaction && animateArrivals) el.querySelector('.reaction')?.classList.add('pop');
      if (e.type === 'receipt' && animateArrivals) el.classList.add('enter');
      if (e.type === 'msg') {
        const mark = `${e.side}|${hashText(e.text || '')}`;
        if (!shownTexts.has(mark)) {
          shownTexts.add(mark);
          if (animateArrivals) arrivals.push({ el, e });
        }
      }
    }
    existing.delete(e.key);
    return el;
  });
  for (const stale of existing.values()) stale.remove();
  nodes.forEach((el, i) => {
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] ?? null);
  });
  return arrivals;
}

/**
 * A new message's entrance: a sent one rises out of the text field into its
 * bubble; a reply pops out of the typing bubble. Whatever was above slides
 * up to make room instead of jumping.
 */
function animateArrivals_(list, arrivals, shift) {
  if (reducedMotion()) return;
  if (shift > 0 && shift < 600) springAnimate(list, [{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { response: 0.45, bounce: 0.12 });
  for (const { el, e } of arrivals) {
    const bubble = el.querySelector('.bubble') ?? el.firstElementChild;
    if (!bubble) continue;
    if (e.side === 'out' && sendFrom && performance.now() - sendFrom.at < 4000) {
      const from = sendFrom.rect;
      sendFrom = null;
      const to = bubble.getBoundingClientRect();
      const dx = from.left + 2 - to.left;
      const dy = from.bottom - to.bottom + (shift > 0 && shift < 600 ? -shift : 0);
      const color = getComputedStyle(bubble).backgroundColor;
      bubble.style.transformOrigin = 'left bottom';
      springAnimate(bubble, [
        { transform: `translate(${dx}px, ${dy}px) scale(${Math.min(1.2, from.width / Math.max(1, to.width)).toFixed(3)}, 1)`, backgroundColor: 'rgba(66, 143, 247, 0)' },
        { backgroundColor: color, offset: 0.35 },
        { transform: 'none', backgroundColor: color },
      ], { response: 0.5, bounce: 0.16 });
    } else {
      bubble.style.transformOrigin = e.side === 'out' ? 'right bottom' : 'left bottom';
      springAnimate(bubble, [{ transform: 'scale(0.55)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], { response: 0.42, bounce: 0.3 });
    }
  }
}

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    // The reply view first: a message sent there rises into it, not into the conversation behind.
    if (state.reply) renderReplies();
    const follow = stick || nearBottom();
    const before = chat.scrollTop;
    const arrivals = renderList(thread, entries());
    if (follow) scrollToBottom();
    if (!state.reply) animateArrivals_(thread, arrivals, follow ? chat.scrollTop - before : 0);
  });
}

// ------------------------------------------------------------------ reply view

let replyView = null; // { root, el, chat, list }

/** Opens one reply thread over the blurred conversation; with `to`, the next message replies to it. */
function openReplies(root, { to = null, focus = false } = {}) {
  root = rootOf(root);
  state.reply = { root, to: to ?? root };
  if (!replyView) {
    const el = document.createElement('div');
    el.className = 'reply-view entering';
    const scroller = document.createElement('div');
    scroller.className = 'chat';
    const list = document.createElement('div');
    list.className = 'thread';
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'Replies');
    scroller.append(list);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'reply-close sf-press';
    close.setAttribute('aria-label', 'Close replies');
    const x = document.createElement('i');
    applySymbol(x, 'xmark', { size: 15 });
    close.append(x);
    close.addEventListener('click', () => closeReplies());
    el.append(scroller, close);
    stage.prepend(el);
    el.addEventListener('animationend', () => el.classList.remove('entering'), { once: true });
    installBubbleMenus(list, bubbleHooks);
    springyScroll(scroller, list);
    replyView = { el, chat: scroller, list, stopSpring: null };
    chatEl.inert = true;
  }
  replyView.el.dataset.root = root;
  input.placeholder = 'Reply';
  input.setAttribute('aria-label', 'Reply');
  renderReplies(true);
  if (focus) input.focus({ preventScroll: true });
}

function renderReplies(jump = false) {
  if (!replyView || !state.reply) return;
  const { chat: scroller, list } = replyView;
  const follow = jump || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const before = scroller.scrollTop;
  list.style.setProperty('--chat-bottom', thread.style.getPropertyValue('--chat-bottom'));
  const arrivals = renderList(list, threadEntries(state.reply.root));
  if (follow) scroller.scrollTop = scroller.scrollHeight;
  if (!jump) animateArrivals_(list, arrivals, follow ? scroller.scrollTop - before : 0);
}

function closeReplies() {
  if (!replyView) return;
  const view = replyView;
  replyView = null;
  state.reply = null;
  chatEl.inert = false;
  input.placeholder = modePlaceholder();
  input.setAttribute('aria-label', modePlaceholder());
  view.el.classList.add('leaving');
  setTimeout(() => view.el.remove(), 240);
}

// ------------------------------------------------------------------ touching bubbles

/** What a bubble's menu needs: only stored messages can be replied to or reacted to. */
const bubbleHooks = {
  message(row) {
    const e = entryByKey.get(row.dataset.key);
    if (!e || e.type !== 'msg' || !e.id || !e.text?.trim()) return null;
    return { id: e.id, text: e.text, side: e.side, agent: e.agent, speak: state.speechAgents.includes(e.agent), replyable: e.replyable };
  },
  reaction: (id) => state.reactions[id],
  onReply: (msg) => openReplies(msg.id, { to: msg.id, focus: true }),
  onReact(msg, emoji) {
    const before = state.reactions[msg.id];
    if (emoji) state.reactions[msg.id] = emoji;
    else delete state.reactions[msg.id];
    render();
    postJson('/api/reactions', { id: msg.id, emoji }).catch((error) => {
      if (before) state.reactions[msg.id] = before;
      else delete state.reactions[msg.id];
      render();
      notice(`Could not react: ${error.message}`, 'error');
    });
  },
};
installBubbleMenus(thread, bubbleHooks);
springyScroll(chat, thread);

async function loadEarlier() {
  const first = state.items[0];
  if (!first) return;
  stick = false;
  const res = await fetch(`/api/messages?before=${first.seq}`);
  if (!res.ok) return;
  const data = await res.json();
  const known = new Set(state.items.map((i) => i.id));
  const prevHeight = chat.scrollHeight;
  state.items = [...data.items.filter((i) => !known.has(i.id)), ...state.items];
  state.more = data.more;
  render();
  requestAnimationFrame(() => {
    chat.scrollTop += chat.scrollHeight - prevHeight;
  });
}

// ------------------------------------------------------------------ topic rail

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

function anchorFor(section) {
  return thread.querySelector(`[data-key="${CSS.escape(section.first.id)}"]`);
}

/** Scrolls the conversation to a message (a search result), loading older messages if needed. */
async function jumpToMessage(id) {
  const find = () => thread.querySelector(`[data-key="${CSS.escape(id)}"]`);
  let el = find();
  for (let i = 0; !el && state.more && i < 200; i++) {
    await loadEarlier();
    await nextFrame();
    await nextFrame();
    el = find();
  }
  if (!el) return notice('That message is not in the conversation any more.');
  if (sheet.detent !== 'collapsed') sheet.setDetent('collapsed');
  const safeTop = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-top')) || 0;
  stick = false;
  chat.scrollTo({ top: Math.max(0, el.offsetTop - chat.clientHeight * 0.3 - safeTop), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  el.classList.remove('found');
  void el.offsetWidth;
  el.classList.add('found');
  setTimeout(() => el.classList.remove('found'), 1800);
}

/** Scrolls the conversation to a section's first message, loading older messages if needed. */
async function jumpToSection(section) {
  let el = anchorFor(section);
  for (let i = 0; !el && state.more && i < 100; i++) {
    await loadEarlier();
    await nextFrame();
    await nextFrame();
    el = anchorFor(section);
  }
  if (!el) {
    notice(`“${section.title}” starts in a message that is not shown yet.`);
    return;
  }
  // Include the time stamp right above, if there is one.
  const prev = el.previousElementSibling;
  const target = prev?.classList.contains('stamp') ? prev : el;
  const safeTop = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-top')) || 0;
  stick = false;
  chat.scrollTo({ top: Math.max(0, target.offsetTop - 12 - safeTop), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  rail.setActive(section.id);
}

rail = createRail({
  root: railEl,
  dots: $('railDots'),
  list: $('railList'),
  onJump: (s) => jumpToSection(s),
});

/** The section whose first message is the last one above a line a third of the way down. */
let activeQueued = false;
function updateActiveSection() {
  if (activeQueued) return;
  activeQueued = true;
  requestAnimationFrame(() => {
    activeQueued = false;
    const line = chat.getBoundingClientRect().top + chat.clientHeight * 0.35;
    let current = null;
    for (const s of rail.sections) {
      const el = anchorFor(s);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= line) current = s.id;
      else break;
    }
    rail.setActive(current);
  });
}
chat.addEventListener('scroll', updateActiveSection, { passive: true });

function setSections(list) {
  rail.setSections(list || []);
  updateActiveSection();
}

// ------------------------------------------------------------------ approvals

function buildApproval(a, decision) {
  if (a.question) {
    return buildServerQuestion(a, decision, {
      submit: (content) => postJson(`/api/approvals/${encodeURIComponent(a.id)}`, { content }),
      decline: () => answerApproval(a.id, 'deny'),
    });
  }
  const card = document.createElement('div');
  card.className = `approval${decision ? ' done' : ''}`;
  const h = document.createElement('h3');
  h.textContent = decision ? `${a.title} — ${decision === 'deny' ? 'not allowed' : 'allowed'}` : a.title;
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = `${a.agent} wants to use ${a.tool}`;
  card.append(h, who);
  if (a.detail) {
    const pre = document.createElement('pre');
    pre.textContent = a.detail;
    card.append(pre);
  }
  const actions = document.createElement('div');
  actions.className = 'actions';
  for (const [label, value, primary] of [
    ["Don't Allow", 'deny', false],
    ...(['full_control', 'host_action'].includes(a.tool) ? [] : [['Always Allow', 'allow_always', false]]),
    ['Allow Once', 'allow_once', true],
  ]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (primary) b.className = 'primary';
    b.addEventListener('click', () => answerApproval(a.id, value));
    actions.append(b);
  }
  card.append(actions);
  return card;
}

// Questions an agent asked (message with "questions"): a card to tap the
// answers on. Picks are kept by the questions themselves, so they survive the
// card being rebuilt (the run ending); sending answers them all at once as
// the person's next message.
const askDrafts = new Map(); // askKey → [{ picked: Set<string>, other: string | null }]
const answeredAsks = new Set(); // cards (entry keys) answered from this page
const askKey = (questions) => String(hashText(JSON.stringify(questions)));

function buildQuestions(e) {
  const key = askKey(e.questions);
  const done = e.answered || answeredAsks.has(e.key);
  // A question without options is answered by typing.
  if (!askDrafts.has(key)) askDrafts.set(key, e.questions.map((q) => ({ picked: new Set(), other: q.options.length ? null : '' })));
  const draft = askDrafts.get(key);
  const card = document.createElement('div');
  card.className = `ask${done ? ' done' : ''}`;
  const send = document.createElement('button');
  send.type = 'button';
  send.className = 'primary';
  send.textContent = 'Send';
  const update = () => (send.disabled = !draft.some((d) => d.picked.size || d.other?.trim()));
  e.questions.forEach((q, i) => {
    const d = draft[i];
    const group = document.createElement('fieldset');
    group.className = 'ask-q';
    const legend = document.createElement('legend');
    legend.textContent = q.question;
    group.append(legend);
    if (q.multiple) {
      const hint = document.createElement('div');
      hint.className = 'ask-hint';
      hint.textContent = 'Choose any';
      group.append(hint);
    }
    const choices = document.createElement('div');
    choices.className = 'ask-options';
    const other = document.createElement('textarea');
    other.className = 'ask-other';
    other.rows = 1;
    other.placeholder = 'Type your answer';
    other.hidden = d.other === null;
    other.value = d.other ?? '';
    other.disabled = done;
    other.addEventListener('input', () => {
      d.other = other.value;
      other.style.height = 'auto';
      other.style.height = `${other.scrollHeight}px`;
      update();
    });
    const buttons = [];
    const option = (label, isOther) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.disabled = done;
      b.setAttribute('role', q.multiple ? 'checkbox' : 'radio');
      const sync = () => b.setAttribute('aria-checked', String(isOther ? d.other !== null : d.picked.has(label)));
      sync();
      b.addEventListener('click', () => {
        if (isOther) {
          if (d.other === null) {
            d.other = '';
            if (!q.multiple) d.picked.clear();
          } else d.other = null;
        } else if (d.picked.has(label)) d.picked.delete(label);
        else {
          if (!q.multiple) {
            d.picked.clear();
            d.other = null;
          }
          d.picked.add(label);
        }
        other.hidden = d.other === null;
        if (!other.hidden) other.focus();
        for (const s of buttons) s();
        update();
      });
      buttons.push(sync);
      choices.append(b);
    };
    for (const o of q.options) option(o, false);
    if (q.options.length) {
      option('Other…', true);
      group.append(choices);
    }
    group.append(other);
    card.append(group);
  });
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(send);
  card.append(actions);
  update();
  send.addEventListener('click', () => {
    const text = e.questions
      .map((q, i) => {
        const d = draft[i];
        const answer = [...d.picked, ...(d.other?.trim() ? [d.other.trim()] : [])].join(', ') || '(no answer)';
        return e.questions.length === 1 ? answer : `${q.question}\n${answer}`;
      })
      .join('\n\n');
    answeredAsks.add(e.key);
    render();
    submit({ text, jobs: [] });
  });
  return card;
}

async function answerApproval(id, decision) {
  answered.set(id, decision);
  render();
  await postJson(`/api/approvals/${encodeURIComponent(id)}`, { decision }).catch((error) => notice(error.message, 'error'));
}

// ------------------------------------------------------------------ server

async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let noticeSeq = 0;
const recentNotices = new Map(); // text → time shown, to avoid repeating the same warning every turn
function notice(text, level = '') {
  const now = Date.now();
  if (now - (recentNotices.get(text) ?? 0) < 10 * 60 * 1000) return;
  recentNotices.set(text, now);
  const n = { id: ++noticeSeq, text: text.length > 240 ? `${text.slice(0, 239)}…` : text, level };
  state.notices.push(n);
  render();
  setTimeout(() => {
    state.notices = state.notices.filter((x) => x !== n);
    render();
  }, 8000);
}

/** The agent has the last message: its receipt turns from Delivered to Read. */
function markRead() {
  const last = [...state.items].reverse().find((i) => i.kind === 'user');
  if (!last || state.read?.id === last.id) return;
  state.read = { id: last.id, time: new Date().toISOString() };
  render();
}

let pageBuild = null;
function applySnapshot(s) {
  // SF Agents was updated and restarted while this page stayed open: its scripts are old, so load the new ones.
  if (s.build && pageBuild && s.build !== pageBuild) {
    if (!input.value.trim()) return location.reload();
    notice('SF Agents was updated. Reload the page to use the new version.', 'error');
  }
  pageBuild ??= s.build ?? null;
  state.agent = s.agent;
  state.speechAgents = s.speechAgents ?? [];
  state.reactions = s.reactions ?? {};
  state.outbox = [];
  state.pending = s.pending ?? [];
  state.agentReactions = s.agentReactions ?? {};
  setGradientSeed(s.agent?.model);
  state.items = s.items;
  state.more = s.more;
  state.mode = s.mode ?? null;
  modes.set(state.mode);
  showModePlaceholder();
  state.live = s.live;
  state.plan = s.plan ?? null;
  state.waits = s.waits ?? [];
  state.approvals = s.approvals;
  if (s.read !== undefined) state.read = s.read;
  if (s.view) fileManager.applyView(s.view.files);
  state.limits = s.limits || state.limits;
  setArtifacts(s.artifacts);
  setSections(s.sections);
  if (s.agent) document.title = `SF Agents · ${s.agent.id}`;
  for (const n of s.notices || []) typeof n === 'string' ? notice(n) : notice(n.text, n.level);
  render();
  updateComposer();
  requestAnimationFrame(() => {
    scrollToBottom();
    // From now on, new messages arrive with motion (the history just appears).
    requestAnimationFrame(() => (animateArrivals = true));
  });
}

// The live stream. A browser opens at most six connections to one server, and
// each open page used to hold one stream: with six pages open, the next one
// never heard anything. So the pages of a browser share one stream: one page
// (the holder of a Web Lock) opens it and passes each event on to the others
// over a BroadcastChannel. When that page closes, another takes over; a page
// that comes back to a silent stream takes the lock from a page the browser
// has frozen. Without those APIs (an insecure origin) each page has its own.
//
// A browser also gives up on an EventSource for good when the server answers
// with an error (SF Agents restarting behind a proxy), and a sleeping device
// can keep a dead one open: so the stream reopens itself when it closes, when
// the server's ping (every 20 seconds) stops, and when the page comes back.
const stream = new EventTarget();
const streamNames = new Set();
{
  const add = stream.addEventListener.bind(stream);
  stream.addEventListener = (name, fn, options) => {
    streamNames.add(name);
    events?.addEventListener(name, forward);
    add(name, fn, options);
  };
}
const shared = 'locks' in navigator && 'BroadcastChannel' in window;
const channel = shared ? new BroadcastChannel('sfagents-stream') : null;
let events = null;
let leading = !shared;
let lastEvent = 0;
let reopenTimer = null;
function emit(name, data) {
  lastEvent = Date.now();
  stream.dispatchEvent(new MessageEvent(name, { data }));
}
function forward(e) {
  emit(e.type, e.data);
  channel?.postMessage({ name: e.type, data: e.data });
}
channel?.addEventListener('message', ({ data: m }) => {
  // A page that just opened needs the whole state: the stream sends it on
  // opening, so the holder reopens it, and every page gets the fresh state.
  if (m.hello) return leading && reconnect();
  if (!leading) emit(m.name, m.data);
});
function reconnect(delay = 0) {
  if (!leading) return;
  clearTimeout(reopenTimer);
  reopenTimer = setTimeout(() => {
    events?.close();
    open();
  }, delay);
}
function open() {
  const es = new EventSource('/api/events');
  events = es;
  lastEvent = Date.now();
  for (const name of streamNames) es.addEventListener(name, forward);
  es.onerror = () => {
    forward(new MessageEvent('down'));
    if (es.readyState === EventSource.CLOSED && events === es) reconnect(2000);
  };
}
function lead(steal = false) {
  navigator.locks
    .request('sfagents-stream', { steal }, () => {
      leading = true;
      open();
      return new Promise(() => {}); // held while the page is open
    })
    .catch(() => {
      // Another page took the stream (this one was frozen): follow it.
      leading = false;
      clearTimeout(reopenTimer);
      events?.close();
      events = null;
      lead();
    });
}
function connect() {
  if (!shared) return open();
  lead();
  channel.postMessage({ hello: true });
  lastEvent = Date.now();
}
setInterval(() => {
  if (Date.now() - lastEvent < 50_000) return;
  if (leading) reconnect();
  else if (!document.hidden) lead(true);
}, 10_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  const stale = Date.now() - lastEvent > 30_000;
  if (leading && (stale || !events || events.readyState === EventSource.CLOSED)) reconnect();
  else if (!leading && stale) lead(true);
});
addEventListener('online', () => reconnect());
addEventListener('pageshow', (e) => e.persisted && reconnect());

// Someone is here: the agent's latest message counts as read (the agent is told).
let lastPresence = 0;
function presence() {
  if (document.hidden || Date.now() - lastPresence < 10_000) return;
  lastPresence = Date.now();
  postJson('/api/presence').catch(() => {});
}
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'focus']) addEventListener(type, presence, { passive: true, capture: true });
document.addEventListener('visibilitychange', presence);

function listen() {
  stream.addEventListener('state', (e) => {
    setFullControl(JSON.parse(e.data).fullControl);
    state.connected = true;
    applySnapshot(JSON.parse(e.data));
  });
  stream.addEventListener('user', (e) => {
    const { run, item, segment, pending: waited } = JSON.parse(e.data);
    // The bubble shown when it was sent becomes the stored message, in place.
    const was = waited && state.pending.findIndex((p) => p.id === waited);
    if (waited && was >= 0) {
      state.pending.splice(was, 1);
      sentAs.set(item.id, sentAs.get(waited) ?? waited);
    } else {
      const sent = state.outbox.findIndex((o) => o.text === item.text);
      if (sent >= 0) sentAs.set(item.id, state.outbox.splice(sent, 1)[0].key);
    }
    // Taken while the agent works: it shows after the steps so far, and later steps come after it.
    if (segment && state.live?.id === run) {
      if (!state.live.segments.some((s) => s.id === segment.id)) state.live.segments.push(segment);
    } else if (!state.items.some((i) => i.id === item.id)) state.items.push(item);
    render();
    requestAnimationFrame(scrollToBottom);
  });
  stream.addEventListener('agent_reactions', (e) => {
    state.agentReactions = JSON.parse(e.data).reactions ?? {};
    render();
  });
  stream.addEventListener('pending', (e) => {
    state.pending = JSON.parse(e.data).pending ?? [];
    // A message this page sent that now waits for the agent: its bubble stays where it is.
    for (const p of state.pending) {
      const sent = state.outbox.findIndex((o) => o.text === p.text);
      if (sent >= 0) sentAs.set(p.id, state.outbox.splice(sent, 1)[0].key);
    }
    render();
  });
  stream.addEventListener('run_start', (e) => {
    const { run, replyTo } = JSON.parse(e.data);
    state.live = { id: run, segments: [], since: Date.now(), ...(replyTo ? { replyTo } : {}) };
    render();
    updateComposer();
  });
  stream.addEventListener('delta', (e) => {
    const { run, text, plain } = JSON.parse(e.data);
    if (!state.live || state.live.id !== run) return;
    const segs = state.live.segments;
    const last = segs[segs.length - 1];
    if (last && last.kind === 'text' && !!last.plain === !!plain) last.text += text;
    else segs.push({ kind: 'text', id: `t${segs.length}`, text, ...(plain ? { plain: true } : {}) });
    // Nothing to draw: a reply is shown once it is finished, not as it streams.
    markRead();
  });
  stream.addEventListener('activity', (e) => {
    const { run, segment } = JSON.parse(e.data);
    if (!state.live || state.live.id !== run) return;
    state.live.segments.push(segment);
    markRead();
    render();
    stepsChanged?.();
  });
  stream.addEventListener('activity_progress', (e) => {
    const { run, id, progress } = JSON.parse(e.data);
    const seg = state.live?.id === run ? state.live.segments.find((s) => s.id === id) : null;
    if (!seg) return;
    seg.progress = progress;
    stepsChanged?.();
  });
  stream.addEventListener('activity_end', (e) => {
    const { run, id, status, artifact } = JSON.parse(e.data);
    const seg = state.live?.id === run ? state.live.segments.find((s) => s.id === id) : null;
    if (seg) seg.status = status;
    if (seg && artifact) seg.artifact = artifact;
    render();
    stepsChanged?.();
  });
  stream.addEventListener('full-control', (e) => setFullControl(JSON.parse(e.data).status));
  stream.addEventListener('approval', (e) => {
    const { approval } = JSON.parse(e.data);
    if (!state.approvals.some((a) => a.id === approval.id)) state.approvals.push(approval);
    render();
  });
  stream.addEventListener('approval_done', (e) => {
    const { id, decision } = JSON.parse(e.data);
    answered.set(id, decision);
    render();
    setTimeout(() => {
      state.approvals = state.approvals.filter((a) => a.id !== id);
      answered.delete(id);
      render();
    }, 1200);
  });
  stream.addEventListener('agent', (e) => {
    const info = JSON.parse(e.data);
    state.agent = { ...(state.agent ?? {}), ...info };
    setGradientSeed(info.model);
    agentSheet?.setAgent?.(info);
    render();
  });
  stream.addEventListener('agents', (e) => {
    state.speechAgents = (JSON.parse(e.data).agents ?? []).filter((a) => a.speak).map((a) => a.id);
  });
  // The receipt and the context are the same on every page.
  stream.addEventListener('read', (e) => {
    state.read = JSON.parse(e.data);
    render();
  });
  stream.addEventListener('context', () => {
    if (agentSheetOpen()) agentSheet?.refresh();
  });
  stream.addEventListener('files', () => fileManager.filesChanged());
  stream.addEventListener('view', (e) => fileManager.applyView(JSON.parse(e.data).files));
  stream.addEventListener('plan', (e) => {
    state.plan = JSON.parse(e.data).plan ?? null;
    planChanged?.();
    render();
  });
  stream.addEventListener('waits', (e) => {
    state.waits = JSON.parse(e.data).waits ?? [];
    render();
  });
  stream.addEventListener('usage', (e) => agentSheet?.setUsage?.(JSON.parse(e.data)));
  stream.addEventListener('usage-warning', (e) => {
    const w = JSON.parse(e.data);
    toast(`Plan usage: ${w.window} window at ${w.percent}%`);
  });
  stream.addEventListener('dictation', (e) => dictationEvent(JSON.parse(e.data)));
  stream.addEventListener('screen', (e) => remoteEvent(JSON.parse(e.data)));
  stream.addEventListener('notice', (e) => {
    const { text, level } = JSON.parse(e.data);
    notice(text, level === 'error' ? 'error' : '');
  });
  stream.addEventListener('artifacts', (e) => setArtifacts(JSON.parse(e.data).artifacts));
  stream.addEventListener('diffs', (e) => {
    refreshGitEdge();
  });
  stream.addEventListener('workspaces', (e) => {
    refreshGitEdge();
  });
  stream.addEventListener('reactions', (e) => {
    state.reactions = JSON.parse(e.data).reactions ?? {};
    render();
  });
  stream.addEventListener('threads', () => refreshTranscript());
  for (const name of ['signin', 'providers', 'settings', 'mcp']) stream.addEventListener(name, (e) => settingsEvent(name, JSON.parse(e.data)));
  stream.addEventListener('terminals', () => terminalsChanged());
  // An agent's voice clip was transcribed (the agent editor shows the transcript).
  stream.addEventListener('agent-voice', (e) => window.dispatchEvent(new CustomEvent('sfa-agent-voice', { detail: JSON.parse(e.data) })));
  stream.addEventListener('sections', (e) => setSections(JSON.parse(e.data).sections));
  stream.addEventListener('mode', (e) => applyMode(JSON.parse(e.data)));
  stream.addEventListener('run_end', (e) => {
    const data = JSON.parse(e.data);
    state.live = null;
    state.items = data.items;
    state.more = data.more;
    state.approvals = [];
    if (data.sections) setSections(data.sections);
    if (data.agentReactions) state.agentReactions = data.agentReactions;
    if (data.error && data.status !== 'ERROR') notice(data.error);
    render();
    updateComposer();
    if (agentSheetOpen()) agentSheet?.refresh();
  });
  stream.addEventListener('ping', () => {});
  stream.addEventListener('down', () => {
    state.connected = false;
    // A dropped stream may mean this device was signed out.
    fetch('/api/auth/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => {
        if (s && s.signedIn === false) goToSignIn();
      })
      .catch(() => {});
  });
}

// ------------------------------------------------------------------ artifacts

const viewer = createViewer({
  root: $('viewer'),
  title: $('viewerTitle'),
  meta: $('viewerMeta'),
  body: $('viewerBody'),
  close: $('viewerClose'),
  pin: $('viewerPin'),
  open: $('viewerOpen'),
  download: $('viewerDownload'),
  onPin: (a, pinned) => pinArtifact(a, pinned),
  renderView: (a) => {
    viewerView?.dispose();
    viewerView = mountView(a, viewHooks);
    return viewerView.root;
  },
});
let viewerView = null;

/** What a view can do in the page: send a message from itself, save itself, open itself. */
const viewHooks = {
  send: (text, a) => submit({ text, jobs: [], view: a.id }),
  onSave: (a, saved) => saveView(a, saved),
  onOpen: (a) => viewer.show(a),
};

async function saveView(a, saved) {
  try {
    await postJson(`/api/artifacts/${encodeURIComponent(a.id)}/save`, { saved });
  } catch (error) {
    notice(`Could not ${saved ? 'save' : 'remove'} “${a.title}”: ${error.message}`, 'error');
  }
}

/** Scrolls to a view where it is live in the chat (or opens it, when it is not in the loaded part). */
function showView(id) {
  if (state.reply) closeReplies();
  const el = thread.querySelector(`.genui[data-view="${CSS.escape(id)}"]`);
  if (!el) {
    const a = state.artifacts.find((x) => x.id === id);
    if (a) viewer.show(a);
    return;
  }
  el.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
  el.classList.remove('found');
  void el.offsetWidth;
  el.classList.add('found');
}

async function pinArtifact(a, pinned) {
  try {
    await postJson(`/api/artifacts/${encodeURIComponent(a.id)}/pin`, { pinned });
  } catch (error) {
    notice(`Could not ${pinned ? 'pin' : 'unpin'} “${a.title}”: ${error.message}`, 'error');
  }
}

function setArtifacts(list) {
  state.artifacts = list || [];
  const handlers = { onOpen: openArtifact, onPin: pinArtifact };
  // A view is in the artifacts once the person saves it with its bookmark.
  const kept = state.artifacts.filter((a) => a.type !== 'genui' || a.saved);
  renderTiles($('pinned'), kept.filter((a) => a.pinned), handlers);
  renderTiles($('allArtifacts'), kept, handlers);
  viewer.refresh(state.artifacts);
  refreshViews(state.artifacts);
  render(); // the chat's artifact cards
}

/** A file artifact opens in the file manager's Quick Look, a folder in the file manager itself; without a file on disk, in the artifact viewer. */
function openArtifact(a) {
  if (a.type === 'app') return openApp(a);
  if (a.type === 'mcp_app') return openMcpApp(a, { send: (text) => submit({ text, jobs: [] }) });
  if (a.type === 'genui') return viewer.show(a);
  if (a.type === 'folder' && a.file && !a.missing) return openFiles(a.file);
  if (!a.file || a.missing) return viewer.show(a);
  fileManager.quickLookFile(a.file).catch(() => viewer.show(a));
}

// ------------------------------------------------------------------ composer

const pending = []; // { job, el, url }

/** Fits the field to its text after the text was changed by code. */
function autosize() {
  composer.field.fit();
}

function canSend() {
  return input.value.trim().length > 0 || pending.some((p) => p.job.state !== 'failed' && p.job.state !== 'cancelled');
}

// The send arrow comes and goes with sfgl's content transition (the same
// blur-and-scale used for changing text and symbols).
const sendIcon = send.querySelector('.send-icon');
const agentIcon = send.querySelector('.agent-icon');
const contentTransitions = createContentTransitions({ root: send, include: '.send-icon, .agent-icon' });
contentTransitions.start();
let shownSendable = false;
let shownIcon = 'agent';
/** The send circle's lens and the sfgl glass it lives in (the sheet's own glass host, a moment after the bar starts). */
const sendGlass = () => lensFor(send);
const renderSend = () => sendGlass()?.glass.requestRender();

// The model's own gradient, refracted by the circle while it is the agent
// button (sfgl's gradient underlay: drawn as if under the glass, over the
// real backdrop). As a send button it is plain blue.
const modelGradient = createGradientUnderlay({ seed: 'sfagents', strength: 0.62, margin: 12 });
let gradientSeed = null;
let stopGradient = null;
let gradientFade = 0;
function setGradientSeed(model) {
  if (!model || model === gradientSeed) return;
  gradientSeed = model;
  modelGradient.setSeed(model);
  renderSend();
}
function gradientWanted() {
  return !shownSendable && !document.hidden && !document.body.classList.contains('files-open') && !sheetOpen();
}
function updateGradient() {
  const want = gradientWanted();
  cancelAnimationFrame(gradientFade);
  const target = shownSendable ? 0 : 0.62;
  const from = modelGradient.strength;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) modelGradient.freeze(true);
  // Fade with the tint, so the blue and the gradient cross.
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 260);
    modelGradient.setStrength(from + (target - from) * t);
    renderSend();
    if (t < 1) gradientFade = requestAnimationFrame(step);
  };
  gradientFade = requestAnimationFrame(step);
  const found = sendGlass();
  if (want && !stopGradient && found) stopGradient = modelGradient.animate(found.glass, 24);
  else if (!want && stopGradient) {
    stopGradient();
    stopGradient = null;
  }
}
document.addEventListener('visibilitychange', updateGradient);
// The underlay stays attached: at strength 0 it draws nothing. (Changing lens
// options with setOptions would cancel the tint's running transition, which
// left the circle blue after a send.)
function whenSendLens(tries = 0) {
  const found = sendGlass();
  if (found) {
    found.lens.setOptions({ underlay: modelGradient });
    updateGradient();
  } else if (tries < 240) requestAnimationFrame(() => whenSendLens(tries + 1));
}
whenSendLens();
updateGradient();
window.addEventListener('sheetchange', updateGradient);

function updateComposer() {
  const running = !!state.live;
  const sendable = canSend();
  if (sendable !== shownSendable) {
    shownSendable = sendable;
    composer.send.setTint(sendable ? SEND_TINT.color : null, { duration: SEND_FADE.duration });
    updateGradient();
  }
  // One icon at a time: the arrow to send, the agent mascot otherwise (the stop disc covers it while running).
  const icon = sendable ? 'send' : running ? 'none' : 'agent';
  if (icon !== shownIcon) {
    const leaving = shownIcon === 'send' ? sendIcon : shownIcon === 'agent' ? agentIcon : null;
    if (leaving && !leaving.hidden) contentTransitions.exit(contentTransitions.capture(leaving));
    sendIcon.hidden = icon !== 'send';
    agentIcon.hidden = icon !== 'agent';
    shownIcon = icon;
  }
  send.classList.toggle('can-send', sendable);
  send.classList.toggle('can-stop', running && !sendable);
  send.disabled = false;
  send.setAttribute('aria-label', sendable ? 'Send' : running ? 'Stop' : 'Agent and context');
  composer.showAttachments(pending.length > 0);
}

let agentSheet = null;
function showAgentSheet() {
  agentSheet = openAgentSheet({
    agent: state.agent ? { ...state.agent } : null,
    onSaved: (info) => {
      state.agent = { ...(state.agent ?? {}), ...info };
      setGradientSeed(info.model);
    },
    onEditFile: (file) => fileManager.quickLookFile(file, { edit: true }).catch((error) => notice(error.message, 'error')),
  });
}

input.addEventListener('input', () => updateComposer());
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing && settings.enterSends) {
    e.preventDefault();
    if (canSend()) submitFromComposer();
  }
});
send.addEventListener('click', () => {
  if (canSend()) submitFromComposer();
  else if (state.live) postJson('/api/cancel').catch((error) => notice(error.message, 'error'));
  else showAgentSheet();
});
// Holding the circle (or right-clicking it) opens the agent sheet even when it would send or stop.
onHold(send, () => showAgentSheet());

// The tree button opens the agent tree directly.
let agentTree = null;
function showAgentTree() {
  agentTree = openAgentTree({
    current: state.agent?.id,
    onEditFile: (file) => fileManager.quickLookFile(file, { edit: true }).catch((error) => notice(error.message, 'error')),
    onEditAgent: (id) => openAgentEditor({ agent: id, onEditFile: (file) => fileManager.quickLookFile(file, { edit: true }).catch((error) => notice(error.message, 'error')) }),
    onOpenStatus: (node, actions) => openRemoteStatus({ title: node.agent?.name ?? node.id, query: node.thread ? `thread=${encodeURIComponent(node.thread)}` : `agent=${encodeURIComponent(node.id)}`, actions, openStep }),
    // A thread another agent started: read-only, as a transcript.
    onOpenThread: (key) => openTranscript(key),
    onStopThread: (key) => postJson(`/api/threads/${encodeURIComponent(key)}/stop`, {}).catch((error) => notice(error.message, 'error')),
    onUseAgent: async (id) => {
      try {
        const info = await postJson('/api/agent', { agent: id });
        state.agent = { ...(state.agent ?? {}), ...info };
        setGradientSeed(info.model);
        agentTree?.close();
      } catch (error) {
        notice(error.message, 'error');
      }
    },
  });
}
composer.tree.el.addEventListener('click', () => showAgentTree());

function submitFromComposer() {
  const text = input.value;
  const jobs = pending.filter((p) => p.job.state !== 'failed' && p.job.state !== 'cancelled').map((p) => p.job);
  if (text.length > state.limits.maxMessageChars) {
    notice(`Messages are limited to ${state.limits.maxMessageChars.toLocaleString()} characters.`, 'error');
    return;
  }
  const field = composer.field.el.getBoundingClientRect();
  sendFrom = { rect: { left: field.left + 14, bottom: field.bottom - 4, width: Math.max(40, field.width - 90) }, at: performance.now() };
  input.value = '';
  for (const p of pending.splice(0)) {
    p.el.remove();
    if (p.job.state === 'failed') URL.revokeObjectURL(p.url);
  }
  autosize();
  updateComposer();
  // While the agent works the message waits, Delivered, and the agent reads it at its next step.
  submit({ text, jobs, replyTo: state.reply?.to ?? null });
}

let outboxSeq = 0;
async function submit({ text, jobs, replyTo = null, view = null }) {
  // A message of text alone is shown at once, rising out of the field; the server's copy replaces it in place.
  let sent = null;
  if (!jobs.length && text.trim()) {
    sent = { key: `outbox:${++outboxSeq}`, text, root: replyTo ? rootOf(replyTo) : undefined, ...(view ? { view } : {}) };
    state.outbox.push(sent);
    render();
  }
  try {
    if (jobs.length) {
      if (jobs.some((j) => j.state !== 'done')) notice(`Uploading ${jobs.length === 1 ? 'the attachment' : `${jobs.length} attachments`}…`);
      await Promise.all(jobs.map((j) => j.promise));
    }
    await postJson('/api/messages', { text, attachments: jobs.map((j) => j.attachment.id), ...(replyTo ? { replyTo } : {}), ...(view ? { view } : {}) });
  } catch (error) {
    if (sent) {
      state.outbox = state.outbox.filter((o) => o !== sent);
      render();
    }
    notice(`Not sent: ${error.message}`, 'error');
    if (!input.value && !view) {
      input.value = text;
      autosize();
      updateComposer();
    }
  }
}

// Attachments ----------------------------------------------------------

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function addFiles(files) {
  for (const file of files) {
    if (pending.length >= state.limits.maxAttachments) {
      notice(`At most ${state.limits.maxAttachments} attachments per message.`, 'error');
      break;
    }
    if (file.size > state.limits.maxUploadBytes) {
      notice(`“${file.name}” is larger than the upload limit (${formatBytes(state.limits.maxUploadBytes)}).`, 'error');
      continue;
    }
    const el = document.createElement('div');
    el.className = 'pending';
    const url = /^image\//.test(file.type) ? URL.createObjectURL(file) : '';
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = file.name;
      el.append(img);
    } else {
      const f = document.createElement('div');
      f.className = 'file';
      const icon = document.createElement('i');
      applySymbol(icon, /^video\//.test(file.type) ? 'film' : /^audio\//.test(file.type) ? 'music.note' : 'doc', { size: 22 });
      const name = document.createElement('span');
      name.textContent = file.name;
      f.append(icon, name);
      el.append(f);
    }
    const progress = document.createElement('div');
    progress.className = 'progress';
    progress.innerHTML = '<svg viewBox="0 0 36 36"><circle class="track" cx="18" cy="18" r="15"/><circle class="value" cx="18" cy="18" r="15" stroke-dasharray="94.25" stroke-dashoffset="94.25"/></svg>';
    const label = document.createElement('div');
    label.className = 'label';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    const x = document.createElement('i');
    applySymbol(x, 'xmark', { size: 10 });
    remove.append(x);
    el.append(progress, label, remove);
    const entry = { el, url, job: null };
    const ring = progress.querySelector('.value');
    entry.job = new UploadJob(file, (job) => {
      ring.setAttribute('stroke-dashoffset', String(94.25 * (1 - job.progress)));
      if (job.state === 'done') {
        progress.remove();
        label.textContent = url ? '' : formatBytes(job.size);
      } else if (job.state === 'failed') {
        el.classList.add('failed');
        label.textContent = 'Failed';
        el.title = job.error;
      } else if (job.state === 'hashing') {
        label.textContent = 'Preparing';
      } else if (job.state === 'uploading') {
        label.textContent = job.speed ? `${formatBytes(job.speed)}/s` : '';
      }
      updateComposer();
    });
    remove.addEventListener('click', () => {
      entry.job.cancel();
      const i = pending.indexOf(entry);
      if (i >= 0) pending.splice(i, 1);
      el.remove();
      if (url) URL.revokeObjectURL(url);
      updateComposer();
    });
    pending.push(entry);
    attachmentsEl.append(el);
  }
  updateComposer();
  input.focus();
}

/** Adds a file that is already on the server (the file manager's "Ask SF Agents") to the message. */
function addAttachmentRef(ref) {
  if (pending.length >= state.limits.maxAttachments) {
    notice(`At most ${state.limits.maxAttachments} attachments per message.`, 'error');
    return;
  }
  const el = document.createElement('div');
  el.className = 'pending';
  if (/^image\//.test(ref.mime ?? '')) {
    const img = document.createElement('img');
    img.src = `/api/uploads/${encodeURIComponent(ref.id)}`;
    img.alt = ref.name;
    el.append(img);
  } else {
    const f = document.createElement('div');
    f.className = 'file';
    const icon = document.createElement('i');
    applySymbol(icon, /^video\//.test(ref.mime ?? '') ? 'film' : /^audio\//.test(ref.mime ?? '') ? 'music.note' : 'doc', { size: 22 });
    const name = document.createElement('span');
    name.textContent = ref.name;
    f.append(icon, name);
    el.append(f);
  }
  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = /^image\//.test(ref.mime ?? '') ? '' : formatBytes(ref.size ?? 0);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove';
  remove.setAttribute('aria-label', `Remove ${ref.name}`);
  const x = document.createElement('i');
  applySymbol(x, 'xmark', { size: 10 });
  remove.append(x);
  el.append(label, remove);
  // Already uploaded: a finished job.
  const job = { state: 'done', attachment: ref, size: ref.size ?? 0, progress: 1, promise: Promise.resolve(ref), cancel() {} };
  const entry = { el, url: '', job };
  remove.addEventListener('click', () => {
    const i = pending.indexOf(entry);
    if (i >= 0) pending.splice(i, 1);
    el.remove();
    updateComposer();
  });
  pending.push(entry);
  attachmentsEl.append(el);
  updateComposer();
}

attachBtn.addEventListener('click', () => picker.click());
picker.addEventListener('change', () => {
  addFiles([...picker.files]);
  picker.value = '';
});
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});
let dragDepth = 0;
addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  dragDepth++;
  $('dropHint').hidden = false;
});
addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('dropHint').hidden = true;
});
addEventListener('dragover', (e) => {
  if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault();
});
addEventListener('drop', (e) => {
  dragDepth = 0;
  $('dropHint').hidden = true;
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});

// Dictation -------------------------------------------------------------

setupDictation({
  mic,
  input,
  notice,
  changed: () => {
    autosize();
    updateComposer();
  },
});

// Settings ----------------------------------------------------------------

function setQuality(q, persist = true) {
  settings.quality = q;
  configureUi({ quality: q });
  if (persist) writeSetting('quality', q);
  const glass = barApi()?.glass;
  if (!glass) return;
  glass.options.quality = q;
  if (q === 'auto') {
    glass.setTier(
      initialTier(glass.caps, {
        deviceMemory: navigator.deviceMemory,
        hardwareConcurrency: navigator.hardwareConcurrency,
        reducedTransparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
      }),
    );
  }
  glass.invalidate(true);
}

let settingsSheet = null;
/** Settings: this device's look, the providers, and the app settings kept on the computer (see settingssheet.js). */
function openSettings() {
  if (settingsSheet) return;
  settingsSheet = openSettingsSheet({
    qualities: QUALITIES,
    quality: () => settings.quality,
    previewQuality: (q) => setQuality(q, false),
    qualityHint: () => {
      const tier = barApi()?.tier() ?? 'glass';
      return settings.quality === 'auto' ? `Chosen for this device: ${tier}. Lowers itself if frames get slow.` : `Drawing with: ${tier}.`;
    },
    enterSends: () => settings.enterSends,
    reverseSheetScroll: () => settings.reverseSheetScroll,
    save: (local) => {
      setQuality(local.quality, true);
      settings.enterSends = local.enterSends;
      writeSetting('enterSends', local.enterSends);
      settings.reverseSheetScroll = local.reverseSheetScroll;
      writeSetting('reverseSheetScroll', local.reverseSheetScroll);
      configureUi({ reverseSheetScroll: local.reverseSheetScroll });
    },
    onClose: () => (settingsSheet = null),
  });
}

$('settingsBtn').addEventListener('click', openSettings);
$('terminalBtn').addEventListener('click', () => openTerminal().catch((error) => notice(error.message, 'error')));
$('tasksBtn').addEventListener('click', () => Promise.resolve().then(openTasks).catch((error) => notice(error.message, 'error')));
$('remoteBtn').addEventListener('click', () => openRemoteDesktop().catch((error) => notice(error.message, 'error')));
$('searchBtn').addEventListener('click', () =>
  openSearch({
    onStep: (id) => openStep(id),
    onThread: (key) => openTranscript(key),
    sections: () => rail.sections ?? [],
    onMessage: (id) => jumpToMessage(id),
    onArtifact: (id) => {
      const a = state.artifacts.find((x) => x.id === id);
      if (a) openArtifact(a);
    },
    agentName: (id) => id ?? 'Agent',
  }),
);

// Keys --------------------------------------------------------------------

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.defaultPrevented && replyView && !viewer.open && !sheetOpen()) {
    closeReplies();
    return;
  }
  if (e.key === 'Escape' && !e.defaultPrevented && !viewer.open && !sheetOpen() && sheet.detent !== 'collapsed') sheet.setDetent('collapsed');
});

// Keep the bar above on-screen keyboards that overlay the page (iOS Safari):
// size the stage to the visual viewport.
const vv = window.visualViewport;
if (vv) {
  // The stage covers exactly the visible part of the page. iOS pans the
  // visual viewport to reveal a focused field, so the stage follows its
  // offset as well as its height (the glass canvas measures where it really
  // is, so the glass stays on the bar). Pinch zoom is left alone.
  const fit = () => {
    const zoomed = Math.abs(vv.scale - 1) > 0.01;
    // Only an on-screen keyboard: the visual viewport is then much shorter
    // than the layout viewport. Safari's toolbar growing and shrinking also
    // makes the two differ for a frame or two (and offsetTop flicker while
    // the page scrolls); following those moved the stage and the bar's layer
    // back and forth, which jolted the composer and the glass.
    const keyboard = !zoomed && innerHeight - vv.height > 120;
    const follow = keyboard;
    stage.style.top = follow ? `${vv.offsetTop}px` : '';
    stage.style.height = follow ? `${vv.height}px` : '';
    stage.style.bottom = follow ? 'auto' : '';
    // A keyboard (not a toolbar or a small resize) takes the bottom inset's place.
    // The bar's layer follows the visible part of the page the same way. Its
    // panel is position: fixed, so moving the layer's top would not move it:
    // a transform makes the layer the panel's containing block, so the bar's
    // detents (worked out from the visual viewport's height) land in the
    // visible part even when iOS pans it to reveal the focused field.
    const layer = sheet.layer.el;
    layer.style.top = follow ? '0px' : '';
    layer.style.height = follow ? `${vv.height}px` : '';
    layer.style.bottom = follow ? 'auto' : '';
    layer.style.transform = follow ? `translateY(${vv.offsetTop}px)` : '';
    sheet.setKeyboard(keyboard);
    barApi()?.invalidate();
    barApi()?.repaint();
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
}
autosize();
updateComposer();
listen();
connect();

// ------------------------------------------------------------------ file manager

const fileManager = createFileManager({
  quality: () => settings.quality,
  openWindow: (key, from, openInFiles) => openMonitorWindow(key, { from, openInFiles }),
  attach: (ref) => addAttachmentRef(ref),
  openThread: (key) => openTranscript(key, { me: state.agent?.id }),
  onOpenChange: (open) => {
    document.body.classList.toggle('files-open', open);
    updateMonitor();
  },
});
window.sfagents.files = fileManager;

/** Opens the file manager at `path` (from a window's "Show in Files", a drive), growing out of the monitor. */
function openFiles(path, opts = {}) {
  if (fileManager.isOpen) fileManager.navigate(path, opts);
  else fileManager.open({ path, select: opts.select ?? null, from: $('monitor') });
}

const expand = $('monExpand');
expand.addEventListener('click', () => fileManager.open({ from: $('monitor') }));
// A drive bar opens that drive.
const drivesEl = $('monitor').querySelector('.mon-drives');
const openDrive = (e) => {
  const drive = e.target.closest('.drive');
  if (!drive?.dataset.mount) return;
  if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  openFiles(drive.dataset.mount);
};
drivesEl.addEventListener('click', openDrive);
drivesEl.addEventListener('keydown', openDrive);

// The monitor and its buttons sit as far below the field as four buttons
// spread down the monitor's height would be from each other: the gap main had
// with four side buttons, kept now that the column has three.
{
  const toolsRow = document.querySelector('.tools-row');
  const align = () => {
    const buttons = [...document.querySelectorAll('.side-buttons .sf-button')].map((b) => b.getBoundingClientRect());
    const field = $('send').getBoundingClientRect();
    if (buttons.length < 2 || !buttons[0].height || !field.height) return;
    const size = buttons[0].height;
    const between = (buttons[buttons.length - 1].bottom - buttons[0].top - 4 * size) / 3;
    const current = parseFloat(toolsRow.style.marginTop) || 0;
    const above = buttons[0].top - field.bottom - current;
    const want = Math.max(0, Math.round(between - above));
    if (want !== current) toolsRow.style.marginTop = `${want}px`;
  };
  // The gap only depends on heights. While the sheet animates, the monitor's
  // width changes every frame; re-aligning then read layout right after the
  // sheet's style writes and forced a layout per frame.
  const heights = new Map();
  let queued = false;
  const obs = new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      const h = Math.round(e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height);
      if (heights.get(e.target) !== h) {
        heights.set(e.target, h);
        changed = true;
      }
    }
    if (!changed || queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      align();
    });
  });
  obs.observe($('monitor'));
  obs.observe(toolsRow);
}

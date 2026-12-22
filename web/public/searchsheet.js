/**
 * Search: the whole conversation (every message, also ones not loaded yet)
 * and the artifacts (titles and the text of their files). Tapping a message
 * jumps to it in the chat; tapping an artifact opens it.
 */

import { getJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { createField, createRow, createSection, icon as sfIcon } from './vendor/sfgl/src/ui/index.js';
import { relativeTime } from './artifacts.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Wraps the query's words in <mark> (text only; no HTML from the result is used). */
function highlighted(text, words) {
  const frag = document.createDocumentFragment();
  if (!words.length) {
    frag.append(text);
    return frag;
  }
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  let last = 0;
  for (const m of text.matchAll(re)) {
    frag.append(text.slice(last, m.index));
    frag.append(el('mark', '', m[0]));
    last = m.index + m[0].length;
  }
  frag.append(text.slice(last));
  return frag;
}

let current = null;

/**
 * @param {{onMessage: (id: string) => void, onArtifact: (id: string) => void, agentName: (id: string) => string,
 *   onStep: (id: string) => void, onThread: (key: string) => void, sections: () => {id: string, title: string}[]}} hooks
 */
export function openSearch(hooks) {
  if (current) return current;
  let input;
  let results;
  const pick = { where: '', kind: '', agent: '', days: 0, section: '' };
  let timer = 0;
  let seq = 0;

  const ctx = openSheet({
    title: 'Search',
    detents: ['large'],
    className: 'sr-sheet',
    build(sheet) {
      const field = createField({
        placeholder: 'Messages and artifacts',
        look: 'card',
        multiline: false,
        maxRows: 1,
        inputMode: 'search',
        autocapitalize: 'off',
        aria: 'Search',
        leading: [sfIcon('magnifyingglass', 15)],
        onInput: () => {
          clearTimeout(timer);
          timer = setTimeout(run, 220);
        },
        onSubmit: () => {
          clearTimeout(timer);
          run();
        },
      });
      input = field.input;
      input.setAttribute('enterkeyhint', 'search');
      input.autocomplete = 'off';
      const box = field.el;
      results = el('div', 'sr-results');
      const filters = el('div', 'sr-filters');
      sheet.body.append(box, filters, results);
      const choice = (title, key, choices) => createRow({ title, choices, selected: pick[key], onChange: (v) => { pick[key] = v; run(); } });
      getJson('/api/agents').then(({ agents }) => agents, () => []).then((agents) => {
        filters.replaceChildren(createSection({
          rows: [
            choice('Where', 'where', [{ value: '', label: 'This Conversation' }, { value: 'threads', label: 'Between Agents' }]),
            choice('Type', 'kind', [{ value: '', label: 'Messages and Artifacts' }, { value: 'message', label: 'Messages' }, { value: 'tool', label: 'Command Output' }, { value: 'artifact', label: 'Artifacts' }]),
            choice('From', 'agent', [{ value: '', label: 'Anyone' }, { value: 'user', label: 'You' }, ...agents.map((a) => ({ value: a.id, label: a.name ?? a.id }))]),
            choice('Time', 'days', [{ value: 0, label: 'Any Time' }, { value: 1, label: 'Last Day' }, { value: 7, label: 'Last 7 Days' }, { value: 30, label: 'Last 30 Days' }]),
            choice('Topic', 'section', [{ value: '', label: 'Any Topic' }, ...hooks.sections().map((s) => ({ value: s.id, label: s.title }))]),
          ],
        }).el);
        sheet.refresh();
      });
      results.append(el('p', 'sf-section-note sr-empty', 'Search every message in the conversation and the text of every artifact.'));
    },
    onClose: () => {
      clearTimeout(timer);
      current = null;
    },
  });
  setTimeout(() => input.focus(), 320);

  async function run() {
    const q = input.value.trim();
    const mine = ++seq;
    if (!q) {
      results.replaceChildren(el('p', 'sf-section-note sr-empty', 'Search every message in the conversation and the text of every artifact.'));
      return;
    }
    let data;
    try {
      data = await getJson('/api/search', {
        q,
        ...Object.fromEntries(['where', 'kind', 'agent', 'section'].filter((k) => pick[k]).map((k) => [k, pick[k]])),
        ...(pick.days ? { from: new Date(Date.now() - pick.days * 86_400_000).toISOString() } : {}),
      });
    } catch (error) {
      if (mine === seq) results.replaceChildren(el('p', 'sf-section-note sr-empty', error.message));
      return;
    }
    if (mine !== seq) return;
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const parts = [];
    if (data.artifacts.length) {
      const rows = data.artifacts.map((a) => {
        const title = el('span');
        title.append(highlighted(a.title, words));
        const sub = el('span');
        if (a.excerpt) sub.append(highlighted(a.excerpt, words));
        return createRow({ titleContent: title, subtitleContent: a.excerpt ? sub : undefined, wrap: true, onTap: () => { ctx.close(); hooks.onArtifact(a.id); } });
      });
      parts.push(createSection({ title: `Artifacts (${data.artifacts.length})`, rows }).el);
    }
    const rows = data.messages.map((m) => {
      const who = m.role === 'user' && !m.thread ? 'You' : `${hooks.agentName(m.agent)}${m.role.startsWith('tool:') ? ' · Output' : ''}`;
      const ex = el('span');
      ex.append(highlighted(m.excerpt, words));
      return createRow({
        titleContent: ex,
        subtitle: [who, m.section, relativeTime(m.time)].filter(Boolean).join(' · '),
        wrap: true,
        onTap: () => {
          ctx.close();
          if (m.thread) hooks.onThread(m.thread);
          else if (m.step) hooks.onStep(m.step);
          else hooks.onMessage(m.id);
        },
      });
    });
    parts.push(
      createSection({
        title: data.messages.length ? `Messages (${data.messages.length})` : 'Messages',
        rows,
        note: data.messages.length ? '' : 'No messages match.',
      }).el,
    );
    results.replaceChildren(...parts);
    ctx.refresh();
  }

  current = { ctx, close: () => ctx.close() };
  return current;
}

/**
 * The status sheet of an agent that works somewhere else than in the open
 * chat (from the agent tree): its plan, then the steps of its current run,
 * followed while the sheet is open, and what can be done with it.
 */

import { getJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { planBox } from './planbox.js';
import { createRow, createSection } from './vendor/sfgl/src/ui/index.js';

/** One step as a line; `onOpen` shows it in full. */
export function stepLine(seg, onOpen) {
  const line = document.createElement('div');
  line.className = `activity ${seg.status || ''}${seg.note || seg.kind === 'text' ? ' step-note' : ''}`;
  line.textContent = seg.progress && seg.status === 'running' ? `${seg.text} · ${seg.progress}` : seg.text;
  if (onOpen) {
    line.classList.add('step');
    line.addEventListener('click', () => onOpen(line));
  }
  return line;
}

/**
 * @param {{title: string, query: string, actions?: {label: string, destructive?: boolean, action: () => void}[],
 *   openStep: (id: string, from: Element, query: string) => void}} o   `query` names the agent or thread ("agent=a", "thread=a--b")
 */
export function openRemoteStatus({ title, query, actions = [], openStep }) {
  let timer = 0;
  let closed = false;
  let last = '';
  const plan = document.createElement('div');
  const state = document.createElement('p');
  state.className = 'sf-section-note';
  state.textContent = 'Loading…';
  const steps = document.createElement('div');
  const ctx = openSheet({
    title,
    detents: ['medium', 'large'],
    build(sheet) {
      sheet.body.append(plan, state, steps);
      if (actions.length) {
        const rows = actions.map((a) =>
          createRow({
            title: a.label,
            tintTitle: !a.destructive,
            destructive: !!a.destructive,
            onTap: () => {
              ctx.close();
              a.action();
            },
          }),
        );
        sheet.body.append(createSection({ rows }).el);
      }
    },
    onClose: () => {
      closed = true;
      clearTimeout(timer);
    },
  });

  async function load() {
    try {
      const d = await getJson(`/api/run-status?${query}`);
      if (closed) return;
      const now = JSON.stringify(d);
      if (now !== last) {
        last = now;
        plan.replaceChildren(...[planBox(d.plan)].filter(Boolean));
        state.textContent = d.running ? 'Working' : 'Not working now';
        steps.replaceChildren(...d.steps.map((s) => stepLine(s, s.open ? (line) => openStep(s.id, line, query) : null)));
        ctx.refresh();
      }
    } catch (error) {
      if (closed) return;
      last = '';
      state.textContent = error.message;
    }
    timer = setTimeout(load, 1500);
  }
  load();
  return ctx;
}

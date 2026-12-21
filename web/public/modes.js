/**
 * Temporary modes ("Aside", "Fresh" and "Incognito"): three small dots at the
 * top of the left edge. Hold them (the top fifth of the edge) to expand them into
 * titles and release on one to start it; the repositories sit below. The dots are
 * the only sign of a mode: gray when off, the active one in its colour, and while
 * one is on any of them opens the menu that ends it.
 */

import { createRail } from './rail.js';
import { showMenu } from './menu.js';
import { confirmDialog, promptDialog, showError } from './dialogs.js';
import { postJson } from './api.js';

export const MODE_NAMES = { aside: 'Aside', fresh: 'Fresh', incognito: 'Incognito' };
const NOTES = { aside: 'Sees the thread · not kept in it', fresh: 'Blank slate · no thread', incognito: 'Nothing kept at all' };

/** @param {{root: HTMLElement, dots: HTMLElement, list: HTMLElement, pill: HTMLElement, onResult: (result: object) => void}} o */
export function createModes({ root, dots, list, pill, onResult }) {
  let mode = null; // { id, mode } while one is on
  const fail = (error) => showError(error instanceof Error ? error.message : String(error), 'Temporary mode');

  async function call(body) {
    try {
      onResult(await postJson('/api/mode', body));
    } catch (error) {
      fail(error);
    }
  }

  async function discard() {
    if (await confirmDialog('Discard this?', 'Its messages are removed from the chat. Anything the agent did meanwhile (files, commands) stays done.', 'Discard', true)) call({ action: 'end', resolution: 'discard' });
  }

  async function summarize() {
    const text = await promptDialog('Summary for the agent', '', 'Merge', { message: 'The agent will see this note in place of the messages.' });
    if (text) call({ action: 'end', resolution: 'summary', summary: text });
  }

  function endMenu(anchor) {
    if (!mode) return;
    const later = (fn) => () => setTimeout(fn, 160);
    // Incognito keeps nothing: ending it only discards.
    if (mode.mode === 'incognito') {
      return showMenu({ anchor, align: 'start', title: 'End Incognito', groups: [[{ label: 'End and Forget', destructive: true, action: () => call({ action: 'end', resolution: 'discard' }) }]] });
    }
    showMenu({
      anchor,
      align: 'start',
      title: `End ${MODE_NAMES[mode.mode]}`,
      groups: [
        [
          { label: 'Keep in Chat', detail: 'Stays visible, out of context', action: () => call({ action: 'end', resolution: 'keep' }) },
          { label: 'Merge into Thread', detail: 'The agent sees all of it', action: () => call({ action: 'end', resolution: 'merge' }) },
          { label: 'Merge as Summary…', detail: 'You write a short note', action: later(summarize) },
        ],
        [{ label: 'Discard', destructive: true, action: later(discard) }],
      ],
    });
  }

  const rail = createRail({
    root,
    dots,
    list,
    idPrefix: 'moderail',
    // While a mode is on, every dot leads to the menu that ends it.
    onJump: (entry, row) => (mode ? endMenu(row ?? root) : call({ action: 'start', mode: entry.id })),
  });

  function set(next) {
    mode = next ?? null;
    // The dots are the only sign of a mode: gray, and the active one in its colour.
    rail.setSections(
      Object.keys(MODE_NAMES).map((id) =>
        mode?.mode === id
          ? { id, title: `End ${MODE_NAMES[id]}`, detail: id === 'incognito' ? 'Forget everything' : 'Keep, merge or discard', depth: 0, tone: id }
          : { id, title: MODE_NAMES[id], detail: mode ? `${MODE_NAMES[mode.mode]} is on` : NOTES[id], depth: 0 },
      ),
    );
    pill.hidden = true;
    document.body.dataset.mode = mode?.mode ?? '';
  }
  set(null);
  return { set, get mode() { return mode; } };
}

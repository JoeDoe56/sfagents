/**
 * Pure helpers for the Tasks sheet's row menu, kept out of the DOM module so
 * they can be tested in Node.
 */

/** The menu's first item: a paused task offers Resume, a running one Pause. */
export function taskToggleLabel(paused) {
  return paused ? 'Resume' : 'Pause';
}

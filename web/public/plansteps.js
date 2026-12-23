/** Plan steps without any page code: progress and edits, shared by the plan box, its editor and the status line. */

export const STEP_STATES = { todo: 'To Do', doing: 'In Progress', done: 'Complete', skipped: 'Skipped' };
export const STEP_MARKS = { todo: '○', doing: '◐', done: '●', skipped: '–' };

/** "step 3 of 5" for a plan under way (its top-level steps); '' without a plan or once every step is finished. */
export function planProgress(plan) {
  const steps = plan?.steps ?? [];
  let i = steps.findIndex((s) => s.state === 'doing');
  if (i < 0) i = steps.findIndex((s) => s.state === 'todo');
  return i < 0 ? '' : `step ${i + 1} of ${steps.length}`;
}

/** Every step with its depth and the list it is in. The check is the last top-level step. */
export function flatSteps(steps, depth = 0) {
  return steps.flatMap((step, index) => [
    { step, depth, list: steps, index, check: depth === 0 && index === steps.length - 1 },
    ...flatSteps(step.steps ?? [], depth + 1),
  ]);
}

/** Whether a step can move by `by` within its list; nothing passes the check. */
export function canMove({ list, index, depth, check }, by) {
  const to = index + by;
  return !check && to >= 0 && to < list.length - (depth === 0 ? 1 : 0);
}

export function moveStep(entry, by) {
  if (!canMove(entry, by)) return false;
  const [step] = entry.list.splice(entry.index, 1);
  entry.list.splice(entry.index + by, 0, step);
  return true;
}

/** The state a tap on a step's circle moves to: to do → in progress → complete → to do (skipped goes back to to do). */
export function nextStepState(state) {
  return { todo: 'doing', doing: 'done', done: 'todo' }[state] ?? 'todo';
}

/** Sets a step's state; a skipped step keeps why. */
export function setStepState(step, state, reason) {
  step.state = state;
  if (state === 'skipped') step.reason = reason;
  else delete step.reason;
}

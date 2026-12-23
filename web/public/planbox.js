/**
 * The plan of the open thread: the box at the top of the status sheet (the
 * goal, the steps with their states and notes, the check last) and the sheet
 * where the person edits it. Saving carries the revision that was opened, so
 * an agent's change made meanwhile is never overwritten.
 */

import { createField, createRow, createSection, el } from './vendor/sfgl/src/ui/index.js';
import { openSheet } from './modalsheet.js';
import { promptDialog, showError, toast } from './dialogs.js';
import { showMenu } from './menu.js';
import { STEP_STATES, canMove, flatSteps, moveStep, nextStepState, setStepState } from './plansteps.js';

/**
 * A step's circle: an empty ring (to do), a half-filled blue ring (in progress), a green circle with a check
 * (complete), a dashed ring with a dash (skipped). With `onCycle` it is a button that moves to the next state.
 */
function stepMark(step, onCycle) {
  const state = STEP_STATES[step.state] ? step.state : 'todo';
  const mark = el(onCycle ? 'button' : 'span', `plan-mark ${state}`);
  mark.title = STEP_STATES[state];
  if (onCycle) {
    mark.type = 'button';
    mark.setAttribute('aria-label', `${step.title}: ${STEP_STATES[state]}. Mark ${STEP_STATES[nextStepState(state)]}`);
    mark.addEventListener('click', (e) => {
      e.stopPropagation();
      onCycle();
    });
  } else {
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', STEP_STATES[state]);
  }
  return mark;
}

function stepRow({ step, depth, check }, onTap, onCycle) {
  const mark = stepMark(step, onCycle);
  mark.style.marginLeft = `${depth * 16}px`;
  const details = [step.state === 'skipped' && step.reason ? `Skipped: ${step.reason}` : '', step.notes ?? '', check && step.command ? `Runs ${step.command}` : ''];
  const row = createRow({
    leadingNode: mark,
    title: step.title,
    subtitle: details.filter(Boolean).join('\n') || undefined,
    wrap: true,
    ...(onTap ? { accessory: 'ellipsis', onTap: () => onTap(row) } : {}),
  });
  row.el.classList.add('plan-step');
  return row;
}

/** The plan box for a plan view ({ plan, revision }), or null when there is no plan. */
export function planBox(view) {
  if (!view?.plan) return null;
  return createSection({
    title: 'Plan',
    rows: [
      createRow({ title: view.plan.goal, wrap: true }),
      ...(view.plan.source ? [createRow({ icon: 'doc.text', title: view.plan.source.name, subtitle: `Plan file · ${view.plan.source.from}`, accessory: 'chevron', wrap: true, onTap: () => openPlanFile(view.plan.source) })] : []),
      ...flatSteps(view.plan.steps).map((entry) => stepRow(entry)),
      createRow({ title: 'Edit Plan', tintTitle: true, onTap: () => openPlanEditor(view) }),
    ],
  }).el;
}

/** SF Agents' copy of the plan file the plan follows, as text. */
export function openPlanFile(source) {
  openSheet({
    title: source.name,
    detents: ['large'],
    className: 'step-sheet',
    build(sheet) {
      const pre = el('pre', 'step-note-text', 'Loading…');
      sheet.body.append(pre);
      fetch('/api/plan-file')
        .then(async (res) => {
          const body = await res.json().catch(() => null);
          if (!res.ok) throw new Error(body?.error ?? 'SF Agents could not be reached.');
          pre.textContent = body.text;
          sheet.refresh();
        })
        .catch((error) => (pre.textContent = error.message));
    },
  });
}

export function openPlanEditor(view) {
  const plan = structuredClone(view.plan);
  const original = JSON.stringify(plan);
  openSheet({
    title: 'Edit Plan',
    detents: ['large'],
    className: 'st-sheet',
    confirmLabel: 'Save',
    onConfirm: async () => {
      const res = await fetch('/api/plan', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: plan.goal, steps: plan.steps, revision: view.revision }),
      }).catch(() => null);
      if (!res?.ok) {
        const body = await res?.json().catch(() => null);
        showError(body?.error ?? 'SF Agents could not be reached.', "Couldn't save the plan");
        return false;
      }
      toast('Plan saved', { symbol: 'checkmark', timeout: 2200 });
    },
    build(sheet) {
      // Unsaved changes: the sheet asks before a swipe discards them.
      const markDirty = () => sheet.setDirty(JSON.stringify(plan) !== original);
      const goal = createField({
        value: plan.goal,
        multiline: true,
        maxRows: 6,
        aria: 'Goal',
        onInput: (v) => {
          plan.goal = v;
          markDirty();
        },
      });
      const steps = el('div');
      sheet.body.append(createSection({ title: 'Goal', rows: [goal.el] }).el, steps);

      const ask = async (title, value, set) => {
        const text = await promptDialog(title, value ?? '', 'OK');
        if (text === null) return;
        set(text);
        draw();
      };
      const change = (fn) => () => {
        fn();
        draw();
      };

      function stepMenu(entry, row) {
        const { step, list, index, check } = entry;
        const setState = (state) => (state === 'skipped' ? ask('Why skip this step?', step.reason, (r) => setStepState(step, state, r)) : change(() => setStepState(step, state))());
        showMenu({
          // A rect, not the row: sfgl hides its source while the menu is open.
          anchor: row.el.getBoundingClientRect(),
          align: 'end',
          groups: [
            Object.entries(STEP_STATES)
              .filter(([state]) => state !== step.state)
              .map(([state, label]) => ({ label: `Mark ${label}`, action: () => setState(state) })),
            [
              { label: 'Edit Title', symbol: 'pencil', action: () => ask('Step', step.title, (t) => (step.title = t)) },
              check ? { label: 'Edit Check Command', action: () => ask('Check command', step.command, (c) => (step.command = c)) } : null,
              { label: step.notes ? 'Edit Notes' : 'Add Notes', action: () => ask('Notes', step.notes, (n) => (step.notes = n)) },
              step.notes ? { label: 'Remove Notes', action: change(() => delete step.notes) } : null,
              { label: 'Add Sub-step', action: () => ask('New sub-step', '', (title) => (step.steps ??= []).push({ title, state: 'todo' })) },
            ].filter(Boolean),
            [
              canMove(entry, -1) ? { label: 'Move Up', action: change(() => moveStep(entry, -1)) } : null,
              canMove(entry, 1) ? { label: 'Move Down', action: change(() => moveStep(entry, 1)) } : null,
              check ? null : { label: 'Delete', symbol: 'trash', destructive: true, action: change(() => list.splice(index, 1)) },
            ].filter(Boolean),
          ].filter((group) => group.length),
        });
      }

      function draw() {
        steps.replaceChildren(
          createSection({
            title: 'Steps',
            rows: [
              // A tap on the circle moves the step on: to do → in progress → complete → to do.
              ...flatSteps(plan.steps).map((entry) => stepRow(entry, (row) => stepMenu(entry, row), change(() => setStepState(entry.step, nextStepState(entry.step.state))))),
              createRow({ icon: 'plus.circle.fill', title: 'Add Step', tintTitle: true, onTap: () => ask('New step', '', (title) => plan.steps.splice(-1, 0, { title, state: 'todo' })) }),
            ],
            note: 'The last step is the check: the command that has to pass before the agent can call the work verified. The agent is told what you changed.',
          }).el,
        );
        markDirty();
        sheet.refresh();
      }
      draw();
    },
  });
}

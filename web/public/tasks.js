/**
 * The Tasks sheet: every agent's scheduled tasks, grouped by agent and most
 * frequent first within each, with the next run and the last result. A task's
 * menu (the ellipsis at its end) pauses or resumes it, or deletes it after a
 * confirmation. Paused tasks are dimmed.
 */

import { getJson, postJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { createRow, createSection } from './vendor/sfgl/src/ui/index.js';
import { confirmDialog, showError } from './dialogs.js';
import { showMenu } from './menu.js';
import { taskToggleLabel } from './taskmenu.js';

const when = (t) => (t == null ? 'never' : new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }));

export function openTasks() {
  return openSheet({
    title: 'Tasks',
    detents: ['medium', 'large'],
    className: 'st-sheet',
    build(sheet) {
      const status = document.createElement('p');
      status.className = 'sf-section-note';
      const list = document.createElement('div');
      sheet.body.append(status, list);

      async function act(s, action) {
        try {
          await postJson(`/api/schedules/${encodeURIComponent(s.id)}/${action}`);
          await load();
        } catch (error) {
          showError(error.message);
        }
      }

      async function remove(s) {
        if (!(await confirmDialog('Delete this task?', `${s.agent}: ${s.cron}`, 'Delete', true))) return;
        await act(s, 'delete');
      }

      async function load() {
        const { agents } = await getJson('/api/schedules');
        status.textContent = agents.length ? '' : 'No tasks yet. An agent adds one with sfa-msg schedule.';
        list.replaceChildren(
          ...agents.map((group) =>
            createSection({
              title: group.agent,
              rows: group.schedules.map((s) => {
                const row = createRow({
                  title: s.body,
                  wrap: true,
                  subtitle: `${s.kind === 'script' ? 'Script' : 'Note'} · ${s.cron} · next ${s.paused ? 'paused' : when(s.nextRun)} · last ${s.lastResult ?? when(s.lastRun)}`,
                  accessory: 'ellipsis',
                  onTap: () =>
                    showMenu({
                      // A rect, not the title: sfgl hides its source while the menu is open.
                      anchor: row.el.getBoundingClientRect(),
                      align: 'end',
                      groups: [
                        [
                          { label: taskToggleLabel(s.paused), action: () => act(s, s.paused ? 'resume' : 'pause') },
                          { label: 'Delete', action: () => remove(s) },
                        ],
                      ],
                    }),
                });
                if (s.paused) row.el.classList.add('task-paused');
                return row;
              }),
            }).el,
          ),
        );
        sheet.refresh();
      }

      load().catch((error) => (status.textContent = error.message));
    },
  });
}

/**
 * The Tasks sheet: every agent's scheduled tasks, grouped by agent and most
 * frequent first within each, with the next run and the last result. A tap
 * on a task pauses or resumes it; Delete removes it after a confirmation.
 */

import { getJson, postJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { createRow, createSection } from './vendor/sfgl/src/ui/index.js';
import { confirmDialog, showError } from './dialogs.js';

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

      async function load() {
        const { agents } = await getJson('/api/schedules');
        status.textContent = agents.length ? '' : 'No tasks yet. An agent adds one with sfa-msg schedule.';
        list.replaceChildren(
          ...agents.map((group) =>
            createSection({
              title: group.agent,
              rows: group.schedules.map((s) =>
                createRow({
                  title: s.body,
                  wrap: true,
                  subtitle: `${s.kind === 'script' ? 'Script' : 'Note'} · ${s.cron} · next ${s.paused ? 'paused' : when(s.nextRun)} · last ${s.lastResult ?? when(s.lastRun)}`,
                  onTap: async () => {
                    try {
                      await postJson(`/api/schedules/${encodeURIComponent(s.id)}/${s.paused ? 'resume' : 'pause'}`);
                      await load();
                    } catch (error) {
                      showError(error.message);
                    }
                  },
                  trailing: 'Delete',
                  onTrailing: async () => {
                    if (!(await confirmDialog('Delete this task?', `${s.agent}: ${s.cron}`, 'Delete', true))) return;
                    try {
                      await postJson(`/api/schedules/${encodeURIComponent(s.id)}/delete`);
                      await load();
                    } catch (error) {
                      showError(error.message);
                    }
                  },
                }),
              ),
            }).el,
          ),
        );
        sheet.refresh();
      }

      load().catch((error) => (status.textContent = error.message));
    },
  });
}

/**
 * The Logs sheet: what SF Agents logged, or what the agents' containers
 * connected to, narrowed by agent and time. Newest first.
 */

import { getJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { createRow, createSection, el } from './vendor/sfgl/src/ui/index.js';

const SPANS = [
  { value: 1, label: 'Last Hour' },
  { value: 24, label: 'Last Day' },
  { value: 24 * 7, label: 'Last 7 Days' },
  { value: 24 * 14, label: 'Last 14 Days' },
];
const MAX_ROWS = 200;
const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function openLogs() {
  const pick = { kind: 'app', agent: '', hours: 24 };
  return openSheet({
    title: 'Logs',
    detents: ['large'],
    className: 'st-sheet',
    build(sheet) {
      const filters = el('div');
      const list = el('div');
      sheet.body.append(filters, list);
      let request = 0;

      const choice = (title, key, choices) =>
        createRow({ title, choices, selected: pick[key], onChange: (v) => { pick[key] = v; load(); } });

      async function load() {
        const mine = ++request;
        const q = new URLSearchParams({ from: new Date(Date.now() - pick.hours * 3_600_000).toISOString() });
        if (pick.agent) q.set('agent', pick.agent);
        let rows;
        let total = 0;
        try {
          if (pick.kind === 'app') {
            const { lines } = await getJson(`/api/logs?${q}`);
            total = lines.length;
            rows = lines.slice(-MAX_ROWS).reverse().map((l) => createRow({ title: l.text, subtitle: when(l.time), wrap: true, destructive: l.level === 'error' }));
          } else {
            const { entries } = await getJson(`/api/agent/network?${q}`);
            total = entries.length;
            rows = entries.map((e) => createRow({
              title: e.host + (e.port && e.port !== 443 ? `:${e.port}` : ''),
              subtitle: [when(e.time), e.agent, e.reason].filter(Boolean).join(' · '),
              value: e.allowed ? 'Allowed' : 'Blocked',
              wrap: true,
            }));
          }
        } catch (error) {
          rows = [createRow({ title: error.message, wrap: true })];
        }
        if (mine !== request) return; // a newer choice is loading
        if (!rows.length) rows.push(createRow({ title: 'Nothing logged', disabled: true }));
        list.replaceChildren(createSection({ rows, note: total > MAX_ROWS ? `The newest ${MAX_ROWS} of ${total} lines.` : '' }).el);
        sheet.refresh();
      }

      getJson('/api/agents').then(({ agents }) => agents, () => []).then((agents) => {
        filters.replaceChildren(
          createSection({
            rows: [
              choice('Log', 'kind', [{ value: 'app', label: 'SF Agents' }, { value: 'network', label: 'Network' }]),
              choice('Agent', 'agent', [{ value: '', label: 'All Agents' }, ...agents.map((a) => ({ value: a.id, label: a.name ?? a.id }))]),
              choice('Time', 'hours', SPANS),
            ],
            note: 'Lines are kept for 14 days. Choosing an agent leaves out lines that name no agent.',
          }).el,
        );
        sheet.refresh();
      });
      load();
    },
  });
}

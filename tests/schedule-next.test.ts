import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase, ConversationService, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

// Cron reads this computer's local time; these expectations are written for UTC.
process.env.TZ = 'UTC';

describe('schedules: next run', () => {
  test('each cron shows its own next run from a fixed clock', async () => {
    const dir = makeTempDir('sfagents-sched-next-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const common = { agent: 'main', kind: 'note' as const, body: 'x', paused: false, created: 0, lastRun: null, lastResult: null, nextRun: null };
    db.putSchedule({ ...common, id: 's_fast', cron: '*/10 * * * *' });
    db.putSchedule({ ...common, id: 's_daily', cron: '0 9 * * *' });
    db.putSchedule({ ...common, id: 's_weekly', cron: '0 0 * * 1' });
    const now = Date.parse('2026-12-20T10:00:00Z');
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const server = new WebServer({ tree, conversation, port: 0, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, watchAgents: false, auth: false, scheduleNow: () => now });
    const url = (await server.start()).replace(/\/$/, '');
    try {
      const list = (await (await fetch(`${url}/api/schedules`)).json()) as { agents: Array<{ schedules: Array<{ id: string; nextRun: number | null }> }> };
      const next = Object.fromEntries(list.agents[0]!.schedules.map((s) => [s.id, s.nextRun]));
      assert.equal(next['s_fast'], Date.parse('2026-12-20T10:10:00Z'));
      assert.equal(next['s_daily'], Date.parse('2026-12-21T09:00:00Z'));
      assert.equal(next['s_weekly'], Date.parse('2026-12-21T00:00:00Z'));
    } finally {
      await server.close();
      conversation.close();
      db.close();
    }
  });
});

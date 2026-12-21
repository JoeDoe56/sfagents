import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase, ConversationService, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

const row = (id: string, agent: string, cron: string) => ({
  id,
  agent,
  cron,
  kind: 'note' as const,
  body: `note ${id}`,
  paused: false,
  created: Date.now(),
  lastRun: null,
  lastResult: null,
  nextRun: Date.now() + 86_400_000,
});

describe('schedules API', () => {
  test('lists by agent, most frequent first; pause, resume, delete; unknown ids are 404', async () => {
    const dir = makeTempDir('sfagents-sched-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    db.putSchedule(row('s_daily', 'main', '0 9 * * *'));
    db.putSchedule(row('s_fast', 'main', '*/10 * * * *'));
    db.putSchedule(row('s_alpha', 'alpha', '0 0 * * *'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const server = new WebServer({ tree, conversation, port: 0, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, watchAgents: false, auth: false });
    const base = (await server.start()).replace(/\/$/, '');
    try {
      const list = (await (await fetch(`${base}/api/schedules`)).json()) as { agents: Array<{ agent: string; schedules: Array<{ id: string; paused: boolean }> }> };
      assert.deepEqual(list.agents.map((a) => a.agent), ['alpha', 'main']);
      assert.deepEqual(list.agents[1]!.schedules.map((s) => s.id), ['s_fast', 's_daily']);

      const paused = await fetch(`${base}/api/schedules/s_fast/pause`, { method: 'POST' });
      assert.equal(paused.status, 200);
      assert.equal(db.schedules('main').find((r) => r.id === 's_fast')!.paused, true);
      assert.equal((await fetch(`${base}/api/schedules/s_fast/resume`, { method: 'POST' })).status, 200);
      assert.equal(db.schedules('main').find((r) => r.id === 's_fast')!.paused, false);

      assert.equal((await fetch(`${base}/api/schedules/s_alpha/delete`, { method: 'POST' })).status, 200);
      assert.equal(db.schedules().some((r) => r.id === 's_alpha'), false);

      assert.equal((await fetch(`${base}/api/schedules/nope/pause`, { method: 'POST' })).status, 404);
      assert.equal((await fetch(`${base}/api/schedules/s_daily/explode`, { method: 'POST' })).status, 404);
    } finally {
      await server.close();
      conversation.close();
      db.close();
    }
  });
});

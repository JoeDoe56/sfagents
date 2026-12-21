import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationDatabase, PlanStore, statusReport } from '@sfagents/core';
import { makeTempDir } from './helpers.js';

describe('status', () => {
  test('a working agent reports its plan and that sleeping and waiting are not available', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    const store = db.thread('main', { conversationKind: 'main', agent: 'A' } as never);
    const plan = plans.set('main', {
      goal: 'Ship it.',
      steps: [{ title: 'Do it', state: 'doing' }, { title: 'Check', state: 'todo', command: 'sfa-msg done --verify' }],
    });
    const working = statusReport({ agent: 'A', state: store.state, plan, running: { since: '2026-12-20T10:00:00.000Z' } });
    assert.equal(working.state, 'working');
    assert.equal(working.since, '2026-12-20T10:00:00.000Z');
    assert.equal(working.plan?.plan?.goal, 'Ship it.');
    assert.match(working.unavailable ?? '', /sleeping and waiting/);
    const idle = statusReport({ agent: 'A', state: store.state });
    assert.equal(idle.state, 'idle');
    assert.equal(idle.since, undefined);
    store.close();
    db.close();
    void makeTempDir;
  });
});

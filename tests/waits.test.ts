import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { AgentRuntime, ConversationDatabase, ConversationService, WaitWatcher, WaitError, parseUntil, loadAgentTree, runHostCommand, budgetDay, type MsgGrant, type WaitRow } from '@sfagents/core';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

describe('wait --until: parsing', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  test('relative, time of day, ISO, job, file, reply', () => {
    assert.equal(parseUntil('+30m', now).firesAt, now.getTime() + 30 * 60_000);
    const hm = parseUntil('09:00', now);
    assert.equal(hm.kind, 'time');
    assert.ok(hm.firesAt! > now.getTime(), 'a past time of day means tomorrow');
    assert.equal(parseUntil('2026-12-22T09:00:00Z', now).firesAt, Date.parse('2026-12-22T09:00:00Z'));
    assert.deepEqual(parseUntil('job:job-3', now), { kind: 'job', target: 'job-3' });
    assert.deepEqual(parseUntil('file:/workspaces/x.txt', now), { kind: 'file', target: '/workspaces/x.txt' });
    assert.deepEqual(parseUntil('reply:worker', now), { kind: 'reply', target: 'worker' });
  });
  test('readable errors', () => {
    assert.throws(() => parseUntil('soon', now), WaitError);
    assert.throws(() => parseUntil('+40d', now), /30 days/);
    assert.throws(() => parseUntil('2026-12-20T09:00:00Z', now), /past/);
    assert.throws(() => parseUntil('25:00', now), /time of day/);
  });
});

describe('wait watcher', () => {
  test('fires on time, job end, file change and reply; fired waits are removed; they survive a reopen', () => {
    const file = path.join(makeTempDir(), 'w.db');
    let now = Date.parse('2026-12-21T10:00:00Z');
    let jobDone = false;
    let stamp = 'a';
    let replies = 0;
    const fired: Array<[WaitRow, string]> = [];
    const make = (db: ConversationDatabase) => new WaitWatcher({
      database: db,
      now: () => now,
      checks: { jobEnded: () => (jobDone ? 'ended (exit 0)' : undefined), fileStamp: () => stamp, replyCount: () => replies },
      onFire: (w, why) => fired.push([w, why]),
    });
    let db = ConversationDatabase.open(file);
    let w = make(db);
    w.add('main', 'main', '+10m', 'check the build');
    w.add('main', 'main', 'job:job-1', '');
    w.add('main', 'main', 'file:/workspaces/out.txt', '');
    w.add('main', 'main', 'reply:worker', '', 60);
    db.close();
    db = ConversationDatabase.open(file);
    w = make(db);
    assert.equal(w.list('main').length, 4, 'stored in the database');
    w.tick();
    assert.equal(fired.length, 0);
    jobDone = true; stamp = 'b'; replies = 1;
    w.tick();
    assert.deepEqual(fired.map(([x]) => x.kind).sort(), ['file', 'job', 'reply']);
    now += 11 * 60_000;
    w.tick();
    assert.equal(fired.at(-1)![0].note, 'check the build');
    assert.equal(w.list().length, 0);
    db.close();
  });
  test('a job, file or reply wait with --timeout fires at the deadline', () => {
    let now = 0;
    const fired: string[] = [];
    const db = ConversationDatabase.open(':memory:');
    const w = new WaitWatcher({ database: db, now: () => now, checks: { jobEnded: () => undefined, fileStamp: () => 'x', replyCount: () => 0 }, onFire: (_w, why) => fired.push(why) });
    w.add('main', 'main', 'reply:worker', '', 30);
    now = 31_000;
    w.tick();
    assert.match(fired[0]!, /timed out/);
    db.close();
  });
});

describe('sfa-msg wait --until', () => {
  test('registers, lists and removes waits; counts self-wakes against selfWakesPerDay', async () => {
    const dir = makeTempDir('sfagents-wait-');
    writeAgent(dir, { ...baseAgent('main'), limits: { selfWakesPerDay: 2 } });
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    fs.mkdirSync(state, { recursive: true });
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const waits = new WaitWatcher({ database: db, checks: { jobEnded: () => undefined, fileStamp: () => 'x', replyCount: () => 0 }, onFire: () => {} });
    const runtime = new AgentRuntime({ tree, providerFactory: scriptedFactory(() => ({ text: 'x' })).factory, conversation, waits });
    try {
      const tools = await runtime.buildTools(tree.root, ['main'], () => {}, undefined, conversation);
      const grant = (tools.get('shell') as unknown as { ctx: { commands: { msg: MsgGrant } } }).ctx.commands.msg;
      const signal = new AbortController().signal;
      const run = (argv: string[], stdin?: string) => runHostCommand(['sfa-msg', ...argv], { msg: grant }, { signal, ...(stdin !== undefined ? { stdin } : {}) });
      const add = await run(['wait', '--until', '+1h', '--note', 'look again']);
      assert.ok(add.ok && /Registered w_/.test(add.text) && /End your turn/.test(add.text), JSON.stringify(add));
      const id = /(w_[0-9a-f]+)/.exec(add.ok ? add.text : '')![1]!;
      assert.match(((await run(['waits'])) as { text: string }).text, new RegExp(`${id}.*until.*look again`));
      assert.ok((await run(['unwait', id])).ok);
      assert.match(((await run(['waits'])) as { text: string }).text, /No waits/);
      assert.ok((await run(['wait', '--until', '+2h'])).ok);
      const third = await run(['wait', '--until', '+3h']);
      assert.ok(!third.ok && /selfWakesPerDay/.test(third.error), JSON.stringify(third));
      assert.equal(db.agentUsage('main', budgetDay()).selfWakes, 2);
      const bad = await run(['wait', '--until', 'later']);
      assert.ok(!bad.ok);
      // Plain wait (for messages) still goes to the message tool.
      assert.equal(((await import('@sfagents/core')).parseMsgCommand(['wait', '--timeout', '5']) as { ok: boolean }).ok, true);
    } finally {
      await runtime.dispose();
      conversation.close();
      db.close();
    }
  });
});

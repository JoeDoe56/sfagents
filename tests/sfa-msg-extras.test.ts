import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { AgentRuntime, ConversationDatabase, ConversationService, Scheduler, loadAgentTree, runHostCommand, type MsgGrant } from '@sfagents/core';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

async function setup(opts: { incognito?: boolean } = {}) {
  const dir = makeTempDir('sfagents-msgx-');
  writeAgent(dir, baseAgent('main'));
  const tree = loadAgentTree(dir);
  const state = path.join(dir, '.sfagents');
  fs.mkdirSync(state, { recursive: true });
  const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
  const conversation = opts.incognito ? ConversationService.memory(tree.configDir) : ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
  const scheduler = new Scheduler({ database: db, onTick: () => {} });
  const runtime = new AgentRuntime({ tree, providerFactory: scriptedFactory(() => ({ text: 'x' })).factory, conversation, scheduler, usageFor: () => ({ fiveHour: { usedPercent: 42 } }) as never });
  const tools = await runtime.buildTools(tree.root, ['main'], () => {}, undefined, conversation);
  const grant = (tools.get('shell') as unknown as { ctx: { commands: { msg: MsgGrant } } }).ctx.commands.msg;
  const signal = new AbortController().signal;
  const run = (argv: string[], stdin?: string) => runHostCommand(['sfa-msg', ...argv], { msg: grant }, { signal, ...(stdin !== undefined ? { stdin } : {}) });
  return { dir, db, run, async close() { await runtime.dispose(); conversation.close(); db.close(); } };
}

const PLAN = JSON.stringify({ goal: 'Fix it.', steps: [{ title: 'Edit' }, { title: 'Check', command: 'npm test' }] });

describe('sfa-msg plan, memory, usage, schedules, done', () => {
  test('plan show, set, update and none, with revisions', async () => {
    const s = await setup();
    try {
      assert.match((await s.run(['plan', 'show'])).ok ? ((await s.run(['plan', 'show'])) as { text: string }).text : '', /No plan yet/);
      const set = await s.run(['plan', 'set'], PLAN);
      assert.ok(set.ok && /revision 1/.test(set.text) && /Goal: Fix it\./.test(set.text), JSON.stringify(set));
      const upd = await s.run(['plan', 'update', '--revision', '1'], JSON.stringify({ goal: 'Fix it now.' }));
      assert.ok(upd.ok && /revision 2/.test(upd.text));
      const stale = await s.run(['plan', 'update', '--revision', '1'], JSON.stringify({ goal: 'x' }));
      assert.ok(!stale.ok && /changed/.test(stale.error));
      const noRev = await s.run(['plan', 'update'], '{}');
      assert.ok(!noRev.ok && /--revision/.test(noRev.error));
      const bad = await s.run(['plan', 'set'], JSON.stringify({ goal: 'x', steps: [{ title: 'a' }] }));
      assert.ok(!bad.ok && /check/.test(bad.error));
      const flags = await s.run(['plan', 'set', '--goal', 'By flags.', '--steps', JSON.stringify([{ title: 'Check', command: 'npm test' }])]);
      assert.ok(flags.ok && /Goal: By flags\./.test(flags.text), JSON.stringify(flags));
      // The plan is unfinished: plan none keeps it unless the agent abandons it on purpose.
      const kept = await s.run(['plan', 'none', '--reason', 'a quick question']);
      assert.ok(!kept.ok && /unfinished plan[\s\S]*--abandon/.test(kept.error), JSON.stringify(kept));
      assert.match(((await s.run(['plan', 'show'])) as { text: string }).text, /Goal: By flags\./);
      const none = await s.run(['plan', 'none', '--abandon', '--reason', 'a quick question']);
      assert.ok(none.ok);
      assert.match(((await s.run(['plan', 'show'])) as { text: string }).text, /No plan: a quick question/);
    } finally {
      await s.close();
    }
  });

  test('memory show, add, edit, write; incognito has none', async () => {
    const s = await setup();
    try {
      assert.match(((await s.run(['memory', 'show'])) as { text: string }).text, /revision 0[\s\S]*\(empty\)/);
      assert.ok((await s.run(['memory', 'add'], 'Likes tabs.')).ok);
      assert.ok((await s.run(['memory', 'edit'], JSON.stringify({ old: 'tabs', new: 'spaces' }))).ok);
      assert.match(((await s.run(['memory', 'show'])) as { text: string }).text, /revision 2[\s\S]*Likes spaces\./);
      const stale = await s.run(['memory', 'write', '--revision', '1'], 'x');
      assert.ok(!stale.ok && /changed/.test(stale.error));
      assert.ok((await s.run(['memory', 'write', '--revision', '2'], 'Fresh.\n')).ok);
    } finally {
      await s.close();
    }
    const inc = await setup({ incognito: true });
    try {
      const r = await inc.run(['memory', 'show']);
      assert.ok(!r.ok && /incognito/.test(r.error));
      const p = await inc.run(['plan', 'show']);
      assert.ok(!p.ok);
    } finally {
      await inc.close();
    }
  });

  test('usage, schedules and done without --verify', async () => {
    const s = await setup();
    try {
      const u = await s.run(['usage']);
      assert.ok(u.ok && /Usage for main/.test(u.text) && /5 hours 42%/.test(u.text), JSON.stringify(u));
      const add = await s.run(['schedule', '0 9 * * *'], 'Do the research.');
      assert.ok(add.ok && /Scheduled s_/.test(add.text), JSON.stringify(add));
      const id = /(s_[0-9a-f]+)/.exec(add.ok ? add.text : '')![1]!;
      assert.match(((await s.run(['schedules'])) as { text: string }).text, new RegExp(`${id}.*0 9 \\* \\* \\*.*note`));
      const byFlag = await s.run(['schedule', '0 8 * * *', '--note', 'from a flag']);
      assert.ok(byFlag.ok, JSON.stringify(byFlag));
      await s.run(['unschedule', /(s_[0-9a-f]+)/.exec(byFlag.ok ? byFlag.text : '')![1]!]);
      assert.ok((await s.run(['memory', 'add', 'Words', 'as', 'args.'])).ok);
      const badCron = await s.run(['schedule', 'nope'], 'x');
      assert.ok(!badCron.ok);
      assert.ok((await s.run(['unschedule', id])).ok);
      assert.match(((await s.run(['schedules'])) as { text: string }).text, /No scheduled tasks/);
      // done: needs a plan or plan none first; --verify needs a real plan.
      const early = await s.run(['done']);
      assert.ok(!early.ok && /plan/.test(early.error));
      await s.run(['plan', 'none', '--reason', 'a reply']);
      assert.ok((await s.run(['done'])).ok);
      const v = await s.run(['done', '--verify', 'true']);
      assert.ok(!v.ok && /needs a plan/.test(v.error));
    } finally {
      await s.close();
    }
  });
});

describe('the plan gate on the shell', () => {
  test('with requirePlan, other commands are refused until the run writes a plan or plan none', async () => {
    const dir = makeTempDir('sfagents-gate-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    fs.mkdirSync(state, { recursive: true });
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const runtime = new AgentRuntime({ tree, providerFactory: scriptedFactory(() => ({ text: 'x' })).factory, conversation, requirePlan: true });
    try {
      const tools = await runtime.buildTools(tree.root, ['main'], () => {}, undefined, conversation);
      const ctx = (tools.get('shell') as unknown as { ctx: { gate?: (c: string) => string | undefined; commands: { msg: MsgGrant } } }).ctx;
      assert.ok(ctx.gate, 'the gate is on');
      assert.match((tools.get('shell') as unknown as { description: string }).description, /sfa-msg/, 'the shell lists sfa-msg');
      assert.match((tools.get('shell') as unknown as { description: string }).description, /Plan first/, 'the shell explains the plan rule');
      assert.match(ctx.gate!('ls')!, /plan/);
      assert.equal(ctx.gate!('sfa-msg plan none --reason "x"'), undefined);
      const signal = new AbortController().signal;
      assert.ok((await runHostCommand(['sfa-msg', 'plan', 'none', '--reason', 'just a lookup'], { msg: ctx.commands.msg }, { signal })).ok);
      assert.equal(ctx.gate!('ls'), undefined, 'open once the plan changed in this run');
      // A new run (new tools) starts closed again.
      const again = await runtime.buildTools(tree.root, ['main'], () => {}, undefined, conversation);
      assert.match((again.get('shell') as unknown as { ctx: { gate: (c: string) => string | undefined } }).ctx.gate('ls')!, /plan/);
      // Off by default.
      const rt2 = new AgentRuntime({ tree, providerFactory: scriptedFactory(() => ({ text: 'x' })).factory, conversation });
      const t2 = await rt2.buildTools(tree.root, ['main'], () => {}, undefined, conversation);
      assert.equal((t2.get('shell') as unknown as { ctx: { gate?: unknown } }).ctx.gate, undefined);
      await rt2.dispose();
    } finally {
      await runtime.dispose();
      conversation.close();
      db.close();
    }
  });
});

describe('sfa-msg status', () => {
  test('a granted agent: its state, or "no thread yet"; others are refused', async () => {
    const dir = makeTempDir('sfagents-status-');
    writeAgent(dir, { ...baseAgent('main'), agents: ['1-worker.json'] });
    writeAgent(dir, baseAgent('worker'));
    writeAgent(dir, baseAgent('other'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    fs.mkdirSync(state, { recursive: true });
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const runtime = new AgentRuntime({ tree, providerFactory: scriptedFactory(() => ({ text: 'x' })).factory, conversation });
    try {
      const tools = await runtime.buildTools(tree.byId.get('main')!, ['main'], () => {}, undefined, conversation);
      const grant = (tools.get('shell') as unknown as { ctx: { commands: { msg: MsgGrant } } }).ctx.commands.msg;
      const signal = new AbortController().signal;
      const run = (argv: string[]) => runHostCommand(['sfa-msg', ...argv], { msg: grant }, { signal });
      const none = await run(['status', 'worker']);
      assert.ok(none.ok && /no thread/.test(none.text), JSON.stringify(none));
      const denied = await run(['status', 'other']);
      assert.ok(denied.ok && /not yours to read/.test(denied.text), JSON.stringify(denied));
      const usage = await run(['status']);
      assert.ok(!usage.ok && /status <agent>/.test(usage.error));
      const { commandAllowedBeforePlan } = await import('@sfagents/core');
      assert.equal(commandAllowedBeforePlan('sfa-msg status worker').allowed, true, 'status runs before a plan');
    } finally {
      await runtime.dispose();
      conversation.close();
      db.close();
    }
  });
});

describe('budgets', () => {
  const echo = { name: 'shell', args: { command: 'sfa-msg plan show' } };
  test('tokensPerWake: told to wrap up once, then the run stops', async () => {
    const dir = makeTempDir('sfagents-budget-');
    writeAgent(dir, { ...baseAgent('main'), limits: { tokensPerWake: 1000 } });
    const tree = loadAgentTree(dir);
    const { factory, providers } = scriptedFactory(() => ({ toolCalls: [echo], totalTokens: 600 }));
    const runtime = new AgentRuntime({ tree, providerFactory: factory });
    try {
      const result = await runtime.createSession().run('go');
      assert.match(result.error ?? result.text ?? '', /tokensPerWake/);
      const reqs = providers.get('main')!.requests;
      assert.equal(reqs.length, 3, 'two turns reach the limit, one wrap-up turn, then stop');
      assert.match(JSON.stringify(reqs[2]!.messages), /Budget reached/);
    } finally {
      await runtime.dispose();
    }
  });

  test('tokensPerDay: counted in the database across runs; a new run is refused once spent', async () => {
    const dir = makeTempDir('sfagents-budget-');
    writeAgent(dir, { ...baseAgent('main'), limits: { tokensPerDay: 1000 } });
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    fs.mkdirSync(state, { recursive: true });
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const { factory } = scriptedFactory(() => ({ text: 'ok', totalTokens: 1200 }));
    const runtime = new AgentRuntime({ tree, providerFactory: factory, conversation });
    try {
      const session = runtime.createSession();
      await session.run('first');
      const { budgetDay } = await import('@sfagents/core');
      assert.equal(db.agentUsage('main', budgetDay()).tokens, 1200);
      const second = await session.run('second');
      assert.match(second.error ?? '', /tokensPerDay/);
    } finally {
      await runtime.dispose();
      conversation.close();
      db.close();
    }
  });
});

describe('usage warnings to agents', () => {
  test('context near its budget: the agent reads a warning on its next turn, once per level', async () => {
    const dir = makeTempDir('sfagents-warn-');
    writeAgent(dir, { ...baseAgent('main'), context: { maxInputTokens: 50000 } });
    const tree = loadAgentTree(dir);
    // Each turn reports 42k input tokens: 84% of the 50k budget.
    const { factory, providers } = scriptedFactory((_r, n) => (n < 2 ? { toolCalls: [{ name: 'shell', args: { command: 'sfa-msg plan show' } }], promptTokens: 42000 } : { text: 'done', promptTokens: 42000 }));
    const runtime = new AgentRuntime({ tree, providerFactory: factory });
    try {
      await runtime.createSession().run('go');
      const reqs = providers.get('main')!.requests;
      const warned = reqs.map((r) => (JSON.stringify(r.messages).match(/\[usage warning\] Context is at/g) ?? []).length);
      assert.equal(warned[0], 0);
      assert.equal(warned[1], 1, 'the second request carries the warning');
      assert.equal(warned[2], 1, 'and it is not repeated at the same level');
    } finally {
      await runtime.dispose();
    }
  });

  test('plan window past 80%: warned once', async () => {
    const dir = makeTempDir('sfagents-warn-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const { factory, providers } = scriptedFactory((_r, n) => (n < 2 ? { toolCalls: [{ name: 'shell', args: { command: 'sfa-msg plan show' } }] } : { text: 'done' }));
    const plan = { fiveHour: { usedPercent: 85, resetsAt: Date.now() + 3_600_000 }, updated: Date.now() };
    const runtime = new AgentRuntime({ tree, providerFactory: factory, usageFor: () => plan as never });
    try {
      await runtime.createSession().run('go');
      const all = JSON.stringify(providers.get('main')!.requests.at(-1)!.messages);
      assert.equal((all.match(/5-hour usage window is at 85%/g) ?? []).length, 1);
    } finally {
      await runtime.dispose();
    }
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgentRuntime, ConversationDatabase, ConversationService, PlanError, PlanStore, keepPlanFile, loadAgentTree, planFileText, runMsgCommand } from '@sfagents/core';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

const PLAN = {
  goal: 'Build version 2.',
  steps: [
    { title: 'Phase 1', state: 'doing' },
    { title: 'Check', state: 'todo', command: 'npm test' },
  ],
};

function workspace() {
  const root = makeTempDir();
  const ws = path.join(root, 'workspaces');
  const hidden = path.join(root, 'project', 'secret');
  fs.mkdirSync(path.join(ws, 'sfagents', 'plan'), { recursive: true });
  fs.mkdirSync(hidden, { recursive: true });
  fs.writeFileSync(path.join(ws, 'sfagents', 'plan', 'Plan.md'), '# Plan\n\n## Phase 1\nDo A.\n## Phase 2\nDo B.\n');
  fs.writeFileSync(path.join(hidden, 'keys.md'), 'nope');
  fs.writeFileSync(path.join(root, 'outside.md'), 'nope');
  const container = { readRoots: [path.join(root, 'project')], writeRoots: [ws], hidden: [hidden], show: (h: string) => h.replace(ws, '/workspaces').split(path.sep).join('/') };
  return { root, ws, container };
}

describe('a plan linked to its plan file', () => {
  test('SF Agents keeps a copy: it survives the file changing, every update, and shows in the plan', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    const conv = ConversationService.memory(makeTempDir());
    const { ws, container } = workspace();
    const file = path.join(ws, 'sfagents', 'plan', 'Plan.md');
    const src = keepPlanFile(plans, conv, { arg: 'plan/Plan.md', cwd: path.join(ws, 'sfagents'), container });
    assert.equal(src.name, 'Plan.md');
    assert.equal(src.from, '/workspaces/sfagents/plan/Plan.md');
    plans.set('main', PLAN, undefined, src);
    fs.writeFileSync(file, 'changed later');
    assert.match(plans.file('main')!.text, /## Phase 2\nDo B\./, 'the copy, not the file as it is now');
    // Named on every request (the <current_plan> block is showPlan).
    assert.match(plans.show('main'), /Plan file: Plan\.md \(from \/workspaces\/sfagents\/plan\/Plan\.md, \d+ bytes\)\. SF Agents keeps a copy: read it with sfa-msg plan file/);
    // Updates keep it; the person's edits too (the same update).
    plans.update('main', { steps: [{ title: 'Phase 1', state: 'done' }, { title: 'Check', state: 'todo', command: 'npm test' }] }, 1);
    assert.equal(plans.view('main').plan?.source?.sha, src.sha);
    // A new plan set while this one is unfinished keeps the link too.
    plans.set('main', { ...PLAN, goal: 'Build version 2, rest.' });
    assert.equal(plans.view('main').plan?.source?.sha, src.sha);
    // The plan JSON cannot name a file itself.
    plans.update('main', { goal: 'x' }, plans.view('main').revision);
    plans.set('main', { ...PLAN, source: { name: 'fake', from: 'x', sha: 'f', bytes: 1, saved: '' } }, undefined, src);
    assert.equal(plans.view('main').plan?.source?.name, 'Plan.md');
    db.close();
  });

  test('read back a page at a time with line numbers', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    assert.match(planFileText(plans, 'main'), /links no plan file/);
    const big = Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n');
    plans.set('main', PLAN, undefined, plans.keepFile('Plan.md', 'attachment u1', Buffer.from(big)));
    const first = planFileText(plans, 'main');
    assert.match(first, /Lines 1–400 of 900:\n1\tline 1\n/);
    assert.match(first, /\[More: sfa-msg plan file --from 401\]$/);
    assert.match(planFileText(plans, 'main', 801), /Lines 801–900 of 900:[\s\S]*900\tline 900$/);
    db.close();
  });

  test('an attachment by id or name; files outside the workspace, hidden or missing are refused', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    const conv = ConversationService.memory(makeTempDir());
    const att = conv.addUpload('SF Agents plan.md', 'text/markdown', Buffer.from('# The plan\n'));
    conv.main.append({ kind: 'message', id: `m${conv.state.nextSeq}`, run: 'r1', role: 'user', agent: 'main', content: 'start working on this plan', attachments: [att] } as never);
    for (const arg of [att.id, 'SF Agents plan.md']) {
      const src = keepPlanFile(plans, conv, { arg });
      assert.equal(src.from, `attachment ${att.id}`);
      assert.equal(src.name, 'SF Agents plan.md');
    }
    const { root, container } = workspace();
    assert.throws(() => keepPlanFile(plans, conv, { arg: path.join(root, 'outside.md'), container }), (e: unknown) => e instanceof PlanError && /not one of your files/.test(e.message));
    assert.throws(() => keepPlanFile(plans, conv, { arg: path.join(root, 'project', 'secret', 'keys.md'), container }), PlanError);
    assert.throws(() => keepPlanFile(plans, conv, { arg: path.join(root, 'workspaces', 'nope.md'), container }), /There is no file/);
    assert.throws(() => keepPlanFile(plans, conv, { arg: 'Plan.md' }), /neither an attachment/);
    db.close();
  });

  test('plan none keeps an unfinished plan and its link unless the agent abandons it; a finished one clears', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    plans.set('main', PLAN, undefined, plans.keepFile('Plan.md', 'attachment u1', Buffer.from('x')));
    assert.throws(() => plans.none('main', 'a quick question'), (e: unknown) => e instanceof PlanError && /unfinished plan[\s\S]*--abandon/.test(e.message));
    assert.equal(plans.view('main').plan?.goal, 'Build version 2.');
    assert.equal(plans.view('main').plan?.source?.name, 'Plan.md');
    assert.equal(plans.none('main', 'the person dropped it', true).plan, undefined);
    // A finished plan: plan none clears it, as before.
    plans.set('main', { ...PLAN, steps: [{ title: 'Phase 1', state: 'done' }, { title: 'Check', state: 'done', command: 'npm test' }] });
    assert.equal(plans.none('main', 'a quick question').none, 'a quick question');
    db.close();
  });

  test('sfa-msg: --file on set and update, plan file --from, --abandon; --file elsewhere is refused', async () => {
    const calls: unknown[][] = [];
    const extras = {
      plan: {
        show: () => 'shown',
        set: (...a: unknown[]) => (calls.push(['set', ...a]), 'set'),
        update: (...a: unknown[]) => (calls.push(['update', ...a]), 'updated'),
        none: (...a: unknown[]) => (calls.push(['none', ...a]), 'none'),
        history: () => 'h',
        file: (...a: unknown[]) => (calls.push(['file', ...a]), 'file'),
      },
    };
    const grant = { extras, run: async () => ({ llmContent: '' }) } as never;
    const signal = new AbortController().signal;
    const where = { cwd: '/host/ws', container: { readRoots: [], writeRoots: ['/host/ws'], hidden: [] } };
    assert.equal((await runMsgCommand(grant, ['plan', 'set', '--file', 'Plan.md'], { stdin: '{"goal":"g"}', signal, ...where })).ok, true);
    assert.equal((await runMsgCommand(grant, ['plan', 'update', '--revision', '2', '--file', 'Plan.md'], { signal, ...where })).ok, true);
    assert.equal((await runMsgCommand(grant, ['plan', 'file', '--from', '40'], { signal })).ok, true);
    assert.equal((await runMsgCommand(grant, ['plan', 'none', '--abandon', '--reason', 'dropped'], { signal })).ok, true);
    assert.equal((await runMsgCommand(grant, ['plan', 'show', '--file', 'x'], { signal })).ok, false);
    assert.deepEqual(calls, [
      ['set', '{"goal":"g"}', undefined, { arg: 'Plan.md', ...where }],
      ['update', '{}', 2, { arg: 'Plan.md', ...where }],
      ['file', 40],
      ['none', 'dropped', true],
    ]);
  });

  test('a run on a thread with an unfinished plan is not held back by plan-first: it goes on with that plan', () => {
    const dir = makeTempDir();
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(path.join(dir, 'agent.json'));
    const db = ConversationDatabase.open(path.join(dir, 'db.sqlite'));
    const conv = ConversationService.open(path.join(dir, '.sfagents', 'conversation.md'), { configDir: tree.configDir, database: db });
    const runtime = new AgentRuntime({ tree, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, conversation: conv, requirePlan: true });
    const gate = () => (runtime as unknown as { planGate(c: ConversationService, r: string, l: object): ((cmd: string) => string | undefined) | undefined }).planGate(conv, 'main', {});
    const thread = conv.threadId!;
    assert.match(gate()!('ls') ?? '', /plan/, 'no plan yet: plan first');
    new PlanStore(db).set(thread, PLAN);
    assert.equal(gate(), undefined, 'an unfinished plan carries over');
    new PlanStore(db).set(thread, { ...PLAN, steps: [{ title: 'Phase 1', state: 'done' }, { title: 'Check', state: 'done', command: 'npm test' }] });
    assert.match(gate()!('ls') ?? '', /plan/, 'a finished plan: the next task needs its own');
    conv.close();
  });
});

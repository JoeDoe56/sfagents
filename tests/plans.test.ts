import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase, PlanStore, PlanError, PlanRevisionError, allowedBeforePlan, parsePlan, CHECK_COMMAND } from '@sfagents/core';
import { makeTempDir } from './helpers.js';

const PLAN = {
  goal: 'Fix the parser.',
  steps: [
    { title: 'Read the code', state: 'done', notes: 'two files' },
    { title: 'Fix it', state: 'doing', steps: [{ title: 'Edit parser', state: 'todo' }] },
    { title: 'Check', state: 'todo', command: CHECK_COMMAND },
  ],
};

describe('plans', () => {
  test('set, show and the check command', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    assert.equal(plans.view('main').revision, 0);
    assert.equal(plans.checkCommand('main'), undefined);
    assert.equal(plans.set('main', JSON.stringify(PLAN)).revision, 1);
    assert.equal(plans.checkCommand('main'), CHECK_COMMAND);
    const text = plans.show('main');
    assert.match(text, /Goal: Fix the parser\./);
    assert.match(text, /1\. \[x\] Read the code/);
    assert.match(text, /2\.1\. \[ \] Edit parser/);
    assert.match(text, /command: sfa-msg done --verify/);
    db.close();
  });

  test('update bumps the revision and refuses a stale one', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    plans.set('main', PLAN);
    assert.equal(plans.update('main', { goal: 'Fix the parser now.' }, 1).revision, 2);
    assert.throws(() => plans.update('main', { goal: 'stale' }, 1), PlanRevisionError);
    assert.throws(() => plans.set('main', PLAN, 1), PlanRevisionError);
    assert.equal(plans.view('main').plan?.goal, 'Fix the parser now.');
    assert.equal(plans.view('main').revision, 2);
    db.close();
  });

  test('plans survive a reopen', () => {
    const file = path.join(makeTempDir(), 'plans.db');
    const db = ConversationDatabase.open(file);
    new PlanStore(db).set('main', PLAN);
    db.close();
    const again = ConversationDatabase.open(file);
    assert.equal(new PlanStore(again).view('main').plan?.steps.length, 3);
    assert.equal(new PlanStore(again).view('main').revision, 1);
    again.close();
  });

  test('plan none and a later plan', () => {
    const db = ConversationDatabase.open(':memory:');
    const plans = new PlanStore(db);
    assert.equal(plans.none('main', 'a quick question').none, 'a quick question');
    assert.equal(plans.checkCommand('main'), undefined);
    assert.match(plans.show('main'), /No plan: a quick question/);
    assert.throws(() => plans.none('main', '  '), PlanError);
    assert.equal(plans.set('main', PLAN).none, undefined);
    db.close();
  });

  test('invalid plans are refused with the reason', () => {
    const bad: Array<[string, unknown, RegExp]> = [
      ['no goal', { steps: PLAN.steps }, /goal/],
      ['no steps', { goal: 'x', steps: [] }, /steps/],
      ['no check last', { goal: 'x', steps: [{ title: 'a' }] }, /last step must be the check/],
      ['wrong check command', { goal: 'x', steps: [{ title: 'a', command: 'sfa-msg done' }] }, /exactly/],
      ['command not last', { goal: 'x', steps: [{ title: 'a', command: CHECK_COMMAND }, { title: 'b', command: CHECK_COMMAND }] }, /only the last/],
      ['unknown state', { goal: 'x', steps: [{ title: 'a', state: 'later', command: CHECK_COMMAND }] }, /unknown state/],
      ['skipped without reason', { goal: 'x', steps: [{ title: 'a', state: 'skipped' }, { title: 'c', command: CHECK_COMMAND }] }, /reason/],
    ];
    for (const [, input, re] of bad) assert.throws(() => parsePlan(input), (e: unknown) => e instanceof PlanError && re.test(e.message));
    const db = ConversationDatabase.open(':memory:');
    assert.throws(() => new PlanStore(db).set('main', '{not json'), PlanError);
    assert.equal(new PlanStore(db).view('main').revision, 0, 'nothing is written for a refused plan');
    db.close();
  });

  test('the gate allows talking, reading and plan commands only', () => {
    for (const argv of [
      ['sfa-msg', 'send', 'B#1', 'hi'],
      ['sfa-msg', 'ask', 'B#1', 'q'],
      ['sfa-msg', 'reply', 'm1', 'x'],
      ['sfa-msg', 'search', 'x'],
      ['sfa-msg', 'history'],
      ['sfa-msg', 'sections'],
      ['sfa-msg', 'output', 'w1'],
      ['sfa-msg', 'memory', 'show'],
      ['sfa-msg', 'plan', 'set'],
      ['sfa-msg', 'plan', 'none', '--reason', 'x'],
    ]) assert.equal(allowedBeforePlan(argv).allowed, true, argv.join(' '));
    for (const argv of [['ls'], ['sfa-msg', 'memory', 'add'], ['sfa-msg', 'done'], ['sfa-msg', 'done', '--verify'], ['sfa-artifact', 'x']]) {
      const r = allowedBeforePlan(argv);
      assert.equal(r.allowed, false, argv.join(' '));
      if (!r.allowed) assert.match(r.reason, /plan/);
    }
  });
});

describe('plan-first rule for whole command lines', () => {
  test('only sfa-msg talking, reading and plan commands pass; heredoc bodies are not commands', async () => {
    const { commandAllowedBeforePlan } = await import('@sfagents/core');
    const yes = [
      "sfa-msg plan set <<'EOF'\n{\"goal\": \"x; rm -rf /\", \"steps\": []}\nEOF",
      'sfa-msg send user --section keep <<EOF\nI will run ls && cat x\nEOF',
      'sfa-msg plan none --reason "a quick question"',
      'sfa-msg memory show && sfa-msg search foo',
      'sfa-msg plan none --reason "Test task: write a > b" 2>&1; echo "exit=$?"',
      'sfa-msg plan show 2>/dev/null || true',
      "cd /workspaces; printf '%s' '{}' | sfa-msg plan set 2>&1; echo \"exit=$?\"",
      'sfa-msg --help 2>&1 | head -60; sfa-msg plan --help',
    ];
    for (const c of yes) assert.equal(commandAllowedBeforePlan(c).allowed, true, c);
    const no = ['ls', 'sfa-msg plan show; ls', 'sfa-msg memory show | grep x', 'sfa-msg send user <<EOF\nhi\nEOF\nrm x', 'sfa-msg done', 'sfa-msg memory add', "printf 'hi' > /workspaces/x.txt", 'sfa-msg plan show > /workspaces/p.txt', 'echo hi > f', 'cd /workspaces; ls', 'sfa-msg plan set --goal x; echo hi > /workspaces/hello.txt'];
    for (const c of no) assert.equal(commandAllowedBeforePlan(c).allowed, false, c);
  });
});

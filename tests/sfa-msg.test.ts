import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseMsgCommand, runHostCommand, availableHostCommands, MSG_USAGE, msgHelp, type MsgGrant } from '@sfagents/core';

const ok = (args: string[], stdin?: string) => {
  const r = parseMsgCommand(args, stdin);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.params;
};
const bad = (args: string[], stdin?: string) => {
  const r = parseMsgCommand(args, stdin);
  assert.equal(r.ok, false);
  return r.ok ? '' : r.error;
};

describe('sfa-msg', () => {
  test('send reads the text from stdin and the options from the line', () => {
    assert.deepEqual(ok(['send', 'user', '--section', 'new: Plans', '--summary', 'S'], 'Hello `x` $y "z"\n'), {
      action: 'send', to: 'user', text: 'Hello `x` $y "z"', section: 'new: Plans', section_summary: 'S', wait: false,
    });
    assert.deepEqual(ok(['send', 'helper', '--thread', '2'], 'go'), { action: 'send', to: 'helper', text: 'go', thread: 2, wait: false });
    assert.match(bad(['send', 'helper', '--wait'], 'go'), /sending never waits/);
    assert.match(bad(['send', 'user']), /stdin/);
    assert.match(bad(['send'], 'x'), /one recipient/);
    assert.match(bad(['send', 'user', '--thread', 'x'], 'x'), /whole number/);
    assert.match(bad(['send', 'user', '--bogus'], 'x'), /Unknown option --bogus/);
  });

  test('ask, reply, react, wait', () => {
    assert.deepEqual(ok(['ask', '--section', 'keep'], '[{"question":"Which?","options":["A","B"]}]'), {
      action: 'send', to: 'user', questions: [{ question: 'Which?', options: ['A', 'B'] }], section: 'keep', wait: false,
    });
    assert.match(bad(['ask'], 'not json'), /JSON/);
    assert.match(bad(['ask'], '[]'), /non-empty/);
    assert.deepEqual(ok(['reply', 'm12'], 'Yes.'), { action: 'send', to: 'user', reply_to: 'm12', text: 'Yes.' });
    assert.deepEqual(ok(['react', 'm3', '👍']), { action: 'react', message_id: 'm3', emoji: '👍' });
    assert.deepEqual(ok(['react', 'm3']), { action: 'react', message_id: 'm3', emoji: null });
    assert.deepEqual(ok(['react', 'helper', '🎉']), { action: 'react', to: 'helper', emoji: '🎉' });
    assert.match(bad(['wait', '--timeout', '30']), /--until/);
  });

  test('reply without an id answers the agent that wrote', async () => {
    const seen: unknown[] = [];
    let answered = 0;
    const run: MsgGrant['run'] = async (params) => {
      seen.push(params);
      return { llmContent: 'ok', returnDisplay: 'ok' };
    };
    const signal = new AbortController().signal;
    const thread: MsgGrant = { run, answer: { to: 'main', sent: () => void answered++ } };
    assert.ok((await runHostCommand(['sfa-msg', 'reply'], { msg: thread }, { signal, stdin: 'done' })).ok);
    assert.deepEqual(seen, [{ action: 'send', to: 'main', text: 'done', wait: false }]);
    assert.equal(answered, 1);
    assert.equal((await runHostCommand(['sfa-msg', 'reply'], { msg: { run } }, { signal, stdin: 'done' })).ok, false, 'no agent wrote');
  });

  test('conversation subcommands', () => {
    assert.deepEqual(ok(['search', 'model', 'list', '--section', 's44', '--titles']), { action: 'search', query: 'model list', section: 's44', sections: true });
    assert.deepEqual(ok(['history', '--limit', '5', '--before', 'm9']), { action: 'history', limit: 5, before: 'm9' });
    assert.deepEqual(ok(['sections', 'add', '--section', 's3', '--merge', 's4, s5', '--revision', '7', '--parent', 'null'], 'New summary'), {
      action: 'sections', op: 'add', section: 's3', parent: null, merge: ['s4', 's5'], expected_revision: 7, summary: 'New summary',
    });
    assert.match(bad(['sections', 'drop']), /list\|fetch\|add/);
    assert.deepEqual(ok(['output', 'call_1', '--grep', 'fail']), { action: 'output', call_id: 'call_1', grep: 'fail' });
    assert.deepEqual(ok(['thread', 'helper', '--thread', '3']), { action: 'thread', agent: 'helper', thread: 3 });
    assert.deepEqual(ok(['control', 'request'], '{"reason":"r","plan":"p","folders":["C:\\\\x"]}'), { action: 'full_control', reason: 'r', plan: 'p', folders: ['C:\\x'] });
    assert.equal(bad(['nope']), MSG_USAGE);
  });

  test('runs through the host command path with the message tool\'s result', async () => {
    const seen: unknown[] = [];
    const grant: MsgGrant = {
      run: async (params) => {
        seen.push(params);
        return params.to === 'nobody'
          ? { llmContent: '"main" may not message "nobody".', returnDisplay: 'denied', error: { message: 'denied' } }
          : { llmContent: 'Sent.', returnDisplay: 'Sent.' };
      },
    };
    const signal = new AbortController().signal;
    assert.ok(availableHostCommands({ msg: grant }).includes('sfa-msg'));
    assert.deepEqual(await runHostCommand(['sfa-msg', 'send', 'user', '--section', 'keep'], { msg: grant }, { stdin: 'Hi', signal }), { ok: true, text: 'Sent.' });
    assert.deepEqual(seen, [{ action: 'send', to: 'user', text: 'Hi', section: 'keep', wait: false }]);
    assert.deepEqual(await runHostCommand(['sfa-msg', 'send', 'nobody'], { msg: grant }, { stdin: 'x', signal }), { ok: false, error: '"main" may not message "nobody".' });
    assert.deepEqual(await runHostCommand(['sfa-msg', '--help'], { msg: grant }, { signal }), { ok: true, text: MSG_USAGE });
    assert.equal((await runHostCommand(['sfa-msg', 'wait'], {}, { signal })).ok, false, 'no grant, no command');
    assert.equal(seen.length, 2, 'parse errors never reach the tool');
  });
});

test('sfa-msg --help <subcommand> prints only that subcommand', async () => {
  const signal = new AbortController().signal;
  const grant: MsgGrant = { run: async () => ({ llmContent: '', returnDisplay: '' }) as never };
  const plan = msgHelp('plan');
  assert.match(plan, /sfa-msg plan show\|set\|update\|none/);
  assert.doesNotMatch(plan, /sfa-msg send/);
  assert.match(msgHelp('unwait'), /sfa-msg unwait <id>/);
  assert.match(msgHelp('send'), /Section choices/);
  assert.equal(msgHelp('bogus'), MSG_USAGE, 'unknown subcommands get the full usage');
  assert.deepEqual(await runHostCommand(['sfa-msg', '--help', 'plan'], { msg: grant }, { signal }), { ok: true, text: plan });
  assert.deepEqual(await runHostCommand(['sfa-msg', 'plan', '--help'], { msg: grant }, { signal }), { ok: true, text: plan });
});

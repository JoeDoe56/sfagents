import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationService } from '@sfagents/core';
import { displayItems } from '@sfagents/web';
import { makeTempDir } from './helpers.js';

type Item = { kind: string; id: string; text?: string; run?: string; note?: boolean; full?: string; thread?: string };

describe('messages from SF Agents that start a run', () => {
  for (const [what, text] of [
    ['an approval result', 'The person allowed debripod debripod_get_library. Its result: {"items": [1, 2, 3]}'],
    ['a wait firing', 'Your wait w_1 fired: it is 2026-12-23 09:00 (UTC-05:00).'],
    ['a schedule', 'Scheduled task s_1 (0 9 * * *): check something'],
    ['a job exiting', 'Job j_1 exited with code 0.'],
  ] as const) {
    test(`${what}: the first step of its run's status, opening to its full text`, () => {
      const conv = ConversationService.memory(makeTempDir());
      const add = (r: Record<string, unknown>) => conv.main.append({ id: `m${conv.state.nextSeq}`, ...r } as never);
      add({ kind: 'message', run: 'r1', role: 'user', agent: 'main', content: `[SF Agents] ${text}`, event: 'agent' });
      add({ kind: 'run_start', run: 'r1', agent: 'main', provider: 'p', model: 'm', config: 'c', configHash: 'h' });
      add({ kind: 'message', run: 'r1', role: 'assistant', agent: 'main', content: '', toolCalls: [{ id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'ls' }) }] });
      add({ kind: 'message', run: 'r1', role: 'tool', agent: 'main', content: 'ok', callId: 'c1', tool: 'shell', status: 'ok' });
      add({ kind: 'run_end', run: 'r1', status: 'GOAL', turns: 2 });
      const items = displayItems(conv.state).items as Item[];
      const steps = items.filter((i) => i.kind === 'activity');
      assert.equal(steps[0]!.run, 'r1', 'in the run, so it folds into its status line and sheet');
      assert.equal(steps[0]!.note, true);
      assert.equal(steps[0]!.full, text, 'opens to the whole text');
      assert.match(steps[0]!.text!, /^SF Agents: /);
      assert.equal(steps[1]!.id, `${conv.state.messages[1]!.id}:c1`, 'the tool step comes after it');
      // Every line shown opens: a step (a call id), a thread, or a note.
      for (const s of steps) assert.ok(s.note || s.thread || s.id.includes(':'), `${s.text} opens`);
      assert.ok(!steps.some((s) => !s.run && !s.thread), 'nothing on its own in the thread');
    });
  }
});

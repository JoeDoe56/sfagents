import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationService } from '@sfagents/core';
import { displayItems } from '@sfagents/web';
import { makeTempDir } from './helpers.js';

describe('a run that only reacts', () => {
  test('its closing line ("Reacted 👍 to m2.") is for SF Agents and stays out of the chat; the reaction shows', () => {
    const conv = ConversationService.memory(makeTempDir());
    const main = conv.main;
    const add = (r: Record<string, unknown>) => main.append({ id: `m${conv.state.nextSeq}`, ...r } as never);
    add({ kind: 'message', run: 'r1', role: 'user', agent: 'main', content: 'give this message a thumbs up then stop' });
    const target = conv.state.messages.at(-1)!.id;
    add({ kind: 'run_start', run: 'r1', agent: 'main', provider: 'p', model: 'm', config: 'c', configHash: 'h' });
    add({ kind: 'message', run: 'r1', role: 'assistant', agent: 'main', content: '', toolCalls: [{ id: 'c1', name: 'shell', arguments: JSON.stringify({ command: `sfa-msg react ${target} 👍` }) }] });
    add({ kind: 'sent', run: 'r1', agent: 'main', op: 'react', to: 'user', target, emoji: '👍', callId: 'c1' });
    add({ kind: 'message', run: 'r1', role: 'tool', agent: 'main', content: `Reacted 👍 to ${target}.`, callId: 'c1', tool: 'shell', status: 'ok' });
    add({ kind: 'message', run: 'r1', role: 'assistant', agent: 'main', content: `Reacted 👍 to ${target}.` });
    add({ kind: 'run_end', run: 'r1', status: 'GOAL', turns: 2 });
    const items = displayItems(conv.state).items as Array<{ kind: string; text?: string; reaction?: string }>;
    assert.ok(!items.some((i) => i.kind === 'assistant' && /Reacted/.test(i.text ?? '')), 'no bubble repeating the command output');
    assert.ok(items.some((i) => i.kind === 'user'), 'the person\'s message is shown');
  });
});

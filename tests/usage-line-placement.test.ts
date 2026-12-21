import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendToLast, requestNote, AgentRuntime, ConversationService, loadAgentTree, type ChatMessage } from '@sfagents/core';
import path from 'node:path';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

describe('usage line placement', () => {
  test('on a live request the usage line rides on the newest message only, and is not in the stored history', async () => {
    const dir = makeTempDir();
    writeAgent(dir, baseAgent('main'));
    const t = loadAgentTree(path.join(dir, 'agent.json'));
    const conv = ConversationService.memory(t.configDir);
    const { factory, providers } = scriptedFactory(() => ({ text: 'ok' }));
    const runtime = new AgentRuntime({ tree: t, providerFactory: factory, conversation: conv });
    const session = runtime.createSession();
    session.usageNote = () => 'Plan usage: weekly window at 85%';
    await session.run('first');
    await session.run('second');
    const requests = providers.get('main')!.requests;
    const second = requests[requests.length - 1]!.messages as ChatMessage[];
    assert.match(String(second[second.length - 1]!.content), /Plan usage: weekly window at 85%$/);
    assert.equal(JSON.stringify(second).split('Plan usage').length - 1, 1);
    assert.ok(!JSON.stringify(conv.state).includes('Plan usage'));
  });

  test('the usage line is appended to the newest message only, and the input is not changed', () => {
    const history: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'second' },
    ];
    const out = appendToLast(history, 'Plan usage: 5 hours 10%');
    assert.equal(out.at(-1)?.content, 'second\n\nPlan usage: 5 hours 10%');
    assert.equal(out[1]?.content, 'first');
    assert.equal(out[2]?.content, 'answer');
    assert.equal(history.at(-1)?.content, 'second');
  });

  test('with dateNote the request note starts with the local date and time; without it there is none', async () => {
    const dir = makeTempDir();
    writeAgent(dir, baseAgent('main'));
    const t = loadAgentTree(path.join(dir, 'agent.json'));
    for (const dateNote of [true, false]) {
      const conv = ConversationService.memory(t.configDir);
      const { factory, providers } = scriptedFactory(() => ({ text: 'ok' }));
      const runtime = new AgentRuntime({ tree: t, providerFactory: factory, conversation: conv, dateNote });
      const session = runtime.createSession();
      session.usageNote = () => 'Context 1k of 200k (1%)';
      await session.run('first');
      await session.run('second');
      const reqs = providers.get('main')!.requests;
      const last = String((reqs.at(-1)!.messages as ChatMessage[]).at(-1)!.content);
      if (dateNote) assert.match(last, /Now: \w+day, \d{1,2} \w+ \d{4}, \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\) · Context 1k of 200k \(1%\)$/);
      else assert.doesNotMatch(last, /Now:/);
      assert.ok(!JSON.stringify(conv.state).includes('Now: '));
      await runtime.dispose();
    }
  });

  test('requestNote without usage is the date line alone', () => {
    const d = new Date(2026, 11, 21, 7, 5);
    assert.match(requestNote(undefined, d), /^Now: Monday, 21 December 2026, 07:05 \(UTC[+-]\d{2}:\d{2}\)$/);
  });

  test('no text, or a single message, leaves the messages as they are', () => {
    const one: ChatMessage[] = [{ role: 'user', content: 'hi' }];
    assert.equal(appendToLast(one, 'x').at(-1)?.content, 'hi');
    const two: ChatMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }];
    assert.equal(appendToLast(two, undefined).at(-1)?.content, 'hi');
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendToLast, type ChatMessage } from '@sfagents/core';

describe('usage line placement', () => {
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

  test('no text, or a single message, leaves the messages as they are', () => {
    const one: ChatMessage[] = [{ role: 'user', content: 'hi' }];
    assert.equal(appendToLast(one, 'x').at(-1)?.content, 'hi');
    const two: ChatMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }];
    assert.equal(appendToLast(two, undefined).at(-1)?.content, 'hi');
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AgentTerminateMode, buildWorkingContext, ConversationService, loadAgentTree, readConversation, type AgentNode } from '@sfagents/core';
import { baseAgent, makeTempDir, writeAgent } from './helpers.js';

const TARGET = { provider: 'openrouter', model: 'test/model' };

function setup() {
  const dir = makeTempDir();
  writeAgent(dir, baseAgent('main'));
  const t = loadAgentTree(path.join(dir, 'agent.json'));
  return { conv: ConversationService.memory(t.configDir), root: t.root };
}

function exchange(conv: ConversationService, root: AgentNode, user: string, assistant: string) {
  const r = conv.beginRootRun(root);
  r.user(user);
  r.start(root);
  r.assistant({ role: 'assistant', content: assistant }, 'stop');
  r.end({ agentId: 'main', status: AgentTerminateMode.GOAL, text: assistant, turns: 1, toolCalls: [], usage: {}, durationMs: 1 });
}

const seen = (conv: ConversationService) => JSON.stringify(buildWorkingContext(conv.state, TARGET, {}, '', { retrievable: false }).messages);

describe('temporary modes', () => {
  test('aside sees the thread and its own messages; ending with keep hides them from later context', () => {
    const { conv, root } = setup();
    exchange(conv, root, 'main-one', 'main-answer');
    conv.startMode('aside');
    exchange(conv, root, 'aside-one', 'aside-answer');
    let s = seen(conv);
    assert.match(s, /main-one/);
    assert.match(s, /aside-one/);
    conv.endMode('keep');
    exchange(conv, root, 'main-two', 'ok');
    s = seen(conv);
    assert.match(s, /main-one/);
    assert.match(s, /main-two/);
    assert.doesNotMatch(s, /aside-one/);
  });

  test('fresh sees only what was said in it, and the thread is back afterwards', () => {
    const { conv, root } = setup();
    exchange(conv, root, 'main-one', 'main-answer');
    conv.startMode('fresh');
    exchange(conv, root, 'fresh-one', 'fresh-answer');
    const s = seen(conv);
    assert.match(s, /fresh-one/);
    assert.doesNotMatch(s, /main-one/);
    conv.endMode('discard');
    exchange(conv, root, 'main-two', 'ok');
    const after = seen(conv);
    assert.match(after, /main-one/);
    assert.doesNotMatch(after, /fresh-one/);
  });

  test('merge keeps the messages in the thread; summary leaves a note instead', () => {
    const { conv, root } = setup();
    conv.startMode('aside');
    exchange(conv, root, 'aside-one', 'a');
    conv.endMode('merge');
    exchange(conv, root, 'main-two', 'ok');
    assert.match(seen(conv), /aside-one/);

    const b = setup();
    b.conv.startMode('fresh');
    exchange(b.conv, b.root, 'fresh-one', 'a');
    b.conv.endMode('summary', 'we talked about X');
    exchange(b.conv, b.root, 'main-two', 'ok');
    const s = seen(b.conv);
    assert.doesNotMatch(s, /fresh-one/);
    assert.match(s, /we talked about X/);
  });

  test('modes cannot nest, and ending needs one that is on', () => {
    const { conv } = setup();
    assert.throws(() => conv.endMode('keep'), /No temporary mode/);
    conv.startMode('aside');
    assert.throws(() => conv.startMode('fresh'), /already on/);
    assert.throws(() => conv.endMode('summary'), /needs text/);
  });
});

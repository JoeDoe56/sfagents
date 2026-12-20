import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AgentTerminateMode, buildWorkingContext, ConversationService, loadAgentTree, readConversation, searchConversation, sectionEntries, type AgentNode } from '@sfagents/core';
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

describe('aside and fresh stay out of the thread', () => {
  // The records still hold them while the conversation is an append-only file (a kept aside shows in the chat);
  // phase 1 (SQLite) and incognito (phase 3) remove them from disk. Here: no sections, no filing, no search hits.
  for (const mode of ['aside', 'fresh'] as const) {
    for (const resolution of ['discard', 'keep'] as const) {
      test(`${mode} ended with ${resolution}: no sections, no filing, nothing in search`, () => {
        const { conv, root } = setup();
        exchange(conv, root, 'main-one', 'main-answer');
        const sectionsBefore = sectionEntries(conv.state).map((s) => s.id).join(',');
        conv.startMode(mode);
        exchange(conv, root, `${mode}-secret`, `${mode}-secret-answer`);
        // While the mode is on, its own messages can be found.
        assert.ok(searchConversation(conv.state, `${mode}-secret`).total > 0, 'searchable inside the mode');
        conv.endMode(resolution);
        const inMode = conv.state.messages.filter((m) => m.mode);
        assert.ok(inMode.length > 0);
        assert.ok(inMode.every((m) => conv.state.sectionOf(m.id) === undefined), 'no mode message is filed in a section');
        assert.equal(sectionEntries(conv.state).map((s) => s.id).join(','), sectionsBefore, 'no section created');
        assert.equal(searchConversation(conv.state, `${mode}-secret`).total, 0, 'not found by search after the mode');
        assert.equal(searchConversation(conv.state, 'main-one').total, 1);
      });
    }
  }
});

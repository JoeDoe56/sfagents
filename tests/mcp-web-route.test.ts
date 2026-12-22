import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationService, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

test('GET /api/mcp lists the servers with their state (none when mcp.json is absent)', async () => {
  const dir = makeTempDir('sfagents-web-mcp-');
  writeAgent(dir, { ...baseAgent('main') });
  const tree = loadAgentTree(dir);
  const conversation = ConversationService.open(path.join(dir, '.sfagents', 'conversation.md'), { configDir: tree.configDir });
  const server = new WebServer({ tree, conversation, port: 0, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, watchAgents: false, auth: false });
  const base = (await server.start()).replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/mcp`);
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { servers: unknown[] }).servers, []);
  } finally {
    await server.close();
    conversation.close();
  }
});

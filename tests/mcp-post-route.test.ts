import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConversationService, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

test('POST /api/mcp writes a valid server to mcp.json and refuses an invalid one without writing', async () => {
  const dir = makeTempDir('sfagents-web-mcp-post-');
  writeAgent(dir, { ...baseAgent('main') });
  const tree = loadAgentTree(dir);
  const conversation = ConversationService.open(path.join(dir, '.sfagents', 'conversation.md'), { configDir: tree.configDir });
  const server = new WebServer({ tree, conversation, port: 0, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, watchAgents: false, auth: false });
  const base = (await server.start()).replace(/\/$/, '');
  const file = path.join(tree.dataDir, 'mcp.json');
  try {
    const bad = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'bad', server: { command: 'x', httpUrl: 'https://e.example/mcp' } }) });
    assert.notEqual(bad.status, 200);
    assert.equal(fs.existsSync(file), false);
    const good = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'docs', server: { httpUrl: 'https://e.example/mcp' } }) });
    assert.equal(good.status, 200);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(written.mcpServers.docs, { httpUrl: 'https://e.example/mcp' });
  } finally {
    await server.close();
    conversation.close();
  }
});

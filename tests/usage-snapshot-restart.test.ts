import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase, ConversationService, MemorySecretStore, ProviderRegistry, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

describe('usage snapshots across a server restart', () => {
  test('a reading taken by one server is there when the next server starts on the same database', async () => {
    const dir = makeTempDir('sfagents-usage-restart-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    const dbFile = path.join(state, 'sfagents.db');
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const or = await registry.add({ name: 'OR', kind: 'openrouter', secret: { apiKey: 'k' } });
    const reading = { updated: 1000, credits: { used: 3.2, limit: 10, remaining: 6.8, limitReset: 'weekly' as const } };

    const open = () => {
      const db = ConversationDatabase.open(dbFile);
      const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
      const server = new WebServer({ tree, conversation, port: 0, registry, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, watchAgents: false, auth: false });
      return { db, conversation, server };
    };

    const first = open();
    await first.server.start();
    first.server.usage.update(or.id, reading);
    await first.server.close();
    first.conversation.close();
    first.db.close();

    const second = open();
    try {
      await second.server.start();
      const restored = second.server.usage.get(or.id);
      assert.ok(restored, 'the reading is restored');
      assert.equal(restored.credits?.remaining, 6.8);
      assert.equal(restored.updated, 1000);
    } finally {
      await second.server.close();
      second.conversation.close();
      second.db.close();
    }
  });
});

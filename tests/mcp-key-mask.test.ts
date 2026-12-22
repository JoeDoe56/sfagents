import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpManager, MemorySecretStore, parseMcpConfig } from '@sfagents/core';

test('a connection error never repeats a key from the server\'s address', async () => {
  const key = 'FAKEKEY-123456';
  const secrets = new MemorySecretStore();
  await secrets.set('web:brightdata', key);
  // Port 1 refuses connections, so connecting fails and the error text is built.
  const config = parseMcpConfig({ mcpServers: { bd: { httpUrl: 'http://127.0.0.1:1/mcp?token=${keyring:web:brightdata}' } } }, 'mcp.json');
  const manager = new McpManager(config, { secrets });
  try {
    const state = await manager.status('bd');
    assert.equal(state.status, 'error');
    assert.doesNotMatch(state.error ?? '', /FAKEKEY/);
  } finally {
    await manager.dispose();
  }
});

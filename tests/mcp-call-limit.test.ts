import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMcpConfig } from '@sfagents/core';

test('mcp.json callLimit is read per server and must be a positive integer', () => {
  const ok = parseMcpConfig({ mcpServers: { bd: { httpUrl: 'https://example.com/mcp', callLimit: 25 } } }, 'mcp.json');
  assert.equal(ok.servers['bd']?.callLimit, 25);
  const bad = parseMcpConfig({ mcpServers: { bd: { httpUrl: 'https://example.com/mcp', callLimit: 0 } } }, 'mcp.json');
  assert.equal(bad.servers['bd'], undefined);
  assert.match(bad.skipped?.[0]?.error ?? '', /callLimit/);
});

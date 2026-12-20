import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMcpConfig } from '@sfagents/core';

test('mcp.json network is read per server and must be off, pkg or on', () => {
  const ok = parseMcpConfig({ mcpServers: { bd: { httpUrl: 'https://example.com/mcp', network: 'on' } } }, 'mcp.json');
  assert.equal(ok.servers['bd']?.network, 'on');
  const bad = parseMcpConfig({ mcpServers: { bd: { httpUrl: 'https://example.com/mcp', network: 'all' } } }, 'mcp.json');
  assert.equal(bad.servers['bd'], undefined);
  assert.match(bad.skipped?.[0]?.error ?? '', /network/);
});

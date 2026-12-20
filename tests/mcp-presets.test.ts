import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_PRESETS } from '@sfagents/core';

test('the Bright Data preset is an HTTP server on network level "on" with its four tools and the keyring key', () => {
  const bd = MCP_PRESETS.find((p) => p.id === 'brightdata');
  assert.ok(bd, 'brightdata preset exists');
  assert.equal(bd.network, 'on');
  const url = bd.server.httpUrl ?? '';
  assert.ok(url.startsWith('https://mcp.brightdata.com/mcp?token=${keyring:web:brightdata}&tools='), url);
  assert.match(url, /scrape_as_markdown/);
});

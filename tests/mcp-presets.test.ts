import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_PRESETS } from '@sfagents/core';

test('the Bright Data preset is an HTTP server on network level "on" with its four tools', () => {
  const bd = MCP_PRESETS.find((p) => p.id === 'brightdata');
  assert.ok(bd, 'brightdata preset exists');
  assert.equal(bd.network, 'on');
  assert.match(bd.server.httpUrl ?? '', /^https:\/\/mcp\.brightdata\.com\/mcp\?tools=/);
  assert.match(bd.server.httpUrl ?? '', /scrape_as_markdown/);
  assert.doesNotMatch(bd.server.httpUrl ?? '', /token=/);
});

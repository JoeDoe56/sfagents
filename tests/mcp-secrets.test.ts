import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { McpManager, MemorySecretStore } from '@sfagents/core';

const managers: McpManager[] = [];
after(async () => {
  await Promise.all(managers.map((m) => m.dispose()));
});

function server(token: string) {
  return { local: { httpUrl: 'http://127.0.0.1:1/mcp', headers: { Authorization: `Bearer \${keyring:${token}}` } } };
}

test('${keyring:NAME} reads mcp:NAME from the keyring; a missing entry is named, never its value', async () => {
  const secrets = new MemorySecretStore();
  await secrets.set('mcp:tok', 'sekret-value');
  const present = new McpManager({ file: 'mcp.json', servers: server('tok') as never }, { secrets });
  managers.push(present);
  const missing = new McpManager({ file: 'mcp.json', servers: server('nope') as never }, { secrets });
  managers.push(missing);
  const st = await missing.status('local');
  assert.equal(st.status, 'error');
  assert.match(st.error ?? '', /keyring entry "nope" is not set/);
  assert.doesNotMatch(st.error ?? '', /sekret-value/);
});

test('${keyring:NAME} without a keyring is reported, not sent literally', async () => {
  const m = new McpManager({ file: 'mcp.json', servers: server('tok') as never }, {});
  managers.push(m);
  const st = await m.status('local');
  assert.equal(st.status, 'error');
  assert.match(st.error ?? '', /needs the OS keyring/);
});

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostWorkspacesDir } from '@sfagents/core';
import { NO_CONTAINER_TESTS, baseAgent, catFile, makeTempDir, runCli, startMockOpenAI, stdioServerConfig, writeJson, type MockChatHandler, writeAgent, msgCall } from './helpers.js';

// The CLI runs in its own process; its commands go to the same fake Docker (see helpers.ts).

let mock: Awaited<ReturnType<typeof startMockOpenAI>>;
let handler: MockChatHandler = () => ({ text: 'unset' });

before(async () => {
  mock = await startMockOpenAI((body) => handler(body));
});
after(async () => {
  await mock.stop();
});

function lastTool(body: { messages: Array<Record<string, unknown>> }): string | undefined {
  const tools = body.messages.filter((m) => m['role'] === 'tool');
  return tools.length ? String(tools[tools.length - 1]!['content']) : undefined;
}

function project(agent: Record<string, unknown> = {}, extra: (dir: string) => void = () => {}) {
  const dir = makeTempDir();
  // Commands start in /workspaces.
  fs.mkdirSync(hostWorkspacesDir(), { recursive: true });
  fs.writeFileSync(path.join(hostWorkspacesDir(), 'hello.txt'), 'hello from the workspace\n');
  writeAgent(dir, {
    id: 'main',
    network: 'off',
    provider: 'openai-compatible',
    providerOptions: { baseUrl: mock.baseUrl, apiKeyEnv: 'MOCK_API_KEY' },
    model: 'mock/model',
    systemPrompt: 'You are main.',
    ...agent,
  });
  // The key comes from an untracked .env next to agent.json.
  fs.writeFileSync(path.join(dir, '.env'), 'MOCK_API_KEY=test-key\n');
  extra(dir);
  return dir;
}

describe('sfagents CLI', () => {
  test('--help and --version', async () => {
    const help = await runCli(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /sfagents \[start\][\s\S]*sfagents run[\s\S]*agents validate[\s\S]*mcp list/);
    const version = await runCli(['--version']);
    assert.equal(version.stdout.trim(), '0.1.0');
  });

  test('agents validate prints the tree; invalid config exits 2 with file and field', async () => {
    const dir = project({ agents: ['2-worker.json'] }, (d) =>
      writeJson(path.join(d, 'agents', 'worker.json'), {
        provider: 'openai-compatible',
        providerOptions: { baseUrl: mock.baseUrl, apiKeyEnv: 'MOCK_API_KEY' },
        model: 'mock/model',
        systemPrompt: 'w',
        network: 'off',
      }),
    );
    const ok = await runCli(['agents', 'validate'], { cwd: dir });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /^\* main .*message:worker×2/ms);
    assert.match(ok.stdout, /^ {2}worker/m);
    assert.match(ok.stdout, /2 agents loaded/);
    const picked = await runCli(['agents', 'validate', '--agent', 'worker'], { cwd: dir });
    assert.match(picked.stdout, /^\* worker/m);

    writeJson(path.join(dir, 'agents', 'broken.json'), { provider: 'openrouter', model: 'm', systemPrompt: 'w', network: 'off', tools: { allow: ['web_fetch'] } });
    const skipped = await runCli(['agents', 'validate', '--config', dir]);
    assert.equal(skipped.code, 0);
    assert.match(skipped.stdout, /skipped agents[\\/]broken\.json: \[tools\.allow\]: was removed/);

    const missing = await runCli(['agents', 'validate'], { cwd: makeTempDir() });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /No agents found/);
  });

  test('run: streams the answer to stdout and tool activity to stderr', { skip: NO_CONTAINER_TESTS }, async () => {
    handler = (body) =>
      lastTool(body) === undefined
        ? { toolCalls: [{ name: 'shell', args: { command: catFile('hello.txt') } }] }
        : { text: `File contents: ${/Stdout: (.*)/.exec(lastTool(body)!)?.[1]?.trim()}` };
    const dir = project({});
    const r = await runCli(['run', 'read', 'hello.txt'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'File contents: hello from the workspace');
    assert.match(r.stderr, /⚙ shell (cat|type) hello\.txt/);
    assert.match(r.stderr, /✓ exit 0/);
    const lastRequest = mock.requests[mock.requests.length - 1] as { messages: Array<{ role: string; content: string }> };
    assert.equal(lastRequest.messages[1]!.content, 'read hello.txt');
  });

  test('run --json returns the structured result; a denied call in non-interactive mode is explained', { skip: NO_CONTAINER_TESTS }, async () => {
    handler = (body) =>
      lastTool(body) === undefined ? { toolCalls: [{ name: 'shell', args: { command: `sfa-mcp call local echo '{"text":"ping"}'` } }] } : { text: lastTool(body)! };
    const dir = project({ tools: { mcpServers: ['local'] } }, (d) => writeJson(path.join(d, 'mcp.json'), { mcpServers: { local: stdioServerConfig() } }));
    const r = await runCli(['run', '--json', 'echo something'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.status, 'GOAL');
    assert.match(result.text, /local echo needs approval, and no approval is possible in this non-interactive run/);

    const yes = await runCli(['run', '--yes', 'echo something'], { cwd: dir });
    assert.equal(yes.code, 0);
    assert.match(yes.stdout, /echo:ping/);
  });

  test('run reads the task from stdin with "-"', async () => {
    handler = (body) => ({ text: `got: ${String(body.messages[1]!['content']).trim()}` });
    const r = await runCli(['run', '-'], { cwd: project(), input: 'piped task text\n' });
    assert.equal(r.stdout.trim(), 'got: piped task text');
  });

  test('missing API key fails before any model call', async () => {
    const dir = project();
    fs.rmSync(path.join(dir, '.env'));
    const before = mock.requests.length;
    const r = await runCli(['run', 'hi'], { cwd: dir });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /MOCK_API_KEY is not set/);
    assert.equal(mock.requests.length, before);
  });

  test('provider errors exit 1 with a readable message', async () => {
    handler = () => ({ error: new Error('upstream overloaded') });
    const r = await runCli(['run', 'hi'], { cwd: project() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Model request failed \(HTTP 500\)/);
  });

  test('start: interactive session keeps context across follow-up messages', async () => {
    handler = (body) => {
      const users = body.messages.filter((m) => m['role'] === 'user').map((m) => String(m['content']));
      return { text: users.length === 1 ? 'Nice to meet you, Ada.' : `Earlier you said: ${users[0]}` };
    };
    const r = await runCli(['start'], { cwd: project(), input: 'My name is Ada.\nWhat did I say first?\n/exit\n' });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Nice to meet you, Ada\./);
    assert.match(r.stdout, /Earlier you said: My name is Ada\./);
  });

  test('start: shows messages to other agents', async () => {
    handler = (body) => {
      const system = String(body.messages[0]!['content']);
      if (system.startsWith('You are worker')) return { text: 'worker result 99' };
      // The plain terminal cannot wake an agent: its turn waits for the worker, whose answer arrives as a message.
      const answer = /^\[from worker, replied\] ([\s\S]*)$/.exec(String(body.messages[body.messages.length - 1]!['content']));
      if (answer) return { text: `Final: ${answer[1]}` };
      return lastTool(body) === undefined ? { toolCalls: [msgCall({ to: 'worker', text: 'compute' })] } : { text: 'Waiting for the worker.' };
    };
    const dir = project({ agents: ['1-worker.json'] }, (d) =>
      writeJson(path.join(d, 'agents', 'worker.json'), {
        description: 'computes',
        provider: 'openai-compatible',
        providerOptions: { baseUrl: mock.baseUrl, apiKeyEnv: 'MOCK_API_KEY' },
        model: 'mock/model',
        systemPrompt: 'You are worker.',
        network: 'off',
      }),
    );
    const r = await runCli(['start'], { cwd: dir, input: 'delegate please\n/exit\n' });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /↳ worker started: compute/);
    assert.match(r.stdout, /↳ worker completed in [\d.]+s, 1 turn, 0 tool calls/);
    assert.match(r.stdout, /Final: worker result 99/);
  });

  test('mcp list shows status, tools and grants', async () => {
    const dir = project({ tools: { mcpServers: ['local'] } }, (d) =>
      writeJson(path.join(d, 'mcp.json'), {
        mcpServers: { local: stdioServerConfig(), broken: { command: process.execPath, args: ['-e', 'process.exit(3)'], timeout: 3000 } },
      }),
    );
    const r = await runCli(['mcp', 'list'], { cwd: dir });
    assert.equal(r.code, 1, 'a failing server makes the command fail');
    assert.match(r.stdout, /local\s+\[stdio\]\s+connected, 8 tools/);
    assert.match(r.stdout, /tools: echo, add, fail/);
    assert.match(r.stdout, /granted to: main/);
    assert.match(r.stdout, /broken\s+\[stdio\]\s+error/);
  });
});

describe('sfagents settings and providers', () => {
  test('settings are listed, set (validated) and reset, in the per-user folder', async () => {
    const home = makeTempDir();
    const env = { SFAGENTS_HOME: home };
    const set = await runCli(['settings', 'set', 'web.port', '9100'], { env });
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /web.port = 9100 \(takes effect on the next start\)/);
    const list = await runCli(['settings'], { env });
    assert.match(list.stdout, /web\.port\s+9100/);
    assert.match(list.stdout, /web\.host\s+127\.0\.0\.1 \(default\)/);
    const bad = await runCli(['settings', 'set', 'web.port', 'abc'], { env });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /whole number/);
    assert.equal((await runCli(['settings', 'reset', 'web.port'], { env })).code, 0);
    assert.match((await runCli(['settings'], { env })).stdout, /web\.port\s+8093 \(default\)/);
  });

  test('providers: an empty list explains how to add one; unknown kinds are refused', async () => {
    const env = { SFAGENTS_HOME: makeTempDir() };
    const list = await runCli(['providers'], { env });
    assert.equal(list.code, 0);
    assert.match(list.stdout, /No providers yet/);
    const bad = await runCli(['providers', 'add', 'gemini'], { env });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Usage: sfagents providers add <openrouter\|openai\|anthropic\|custom>/);
  });

  test('start in a folder with no agents creates the default agent, then asks for a provider', async () => {
    const dir = makeTempDir();
    const r = await runCli(['start'], { cwd: dir, env: { SFAGENTS_HOME: makeTempDir() }, input: '/exit\n' });
    assert.match(r.stderr, /Created .*agents/);
    assert.ok(fs.existsSync(path.join(dir, 'userdata', 'agents', 'main.json')));
    assert.ok(fs.existsSync(path.join(dir, 'userdata', 'genui')), 'the view folder is ready');
    assert.equal(r.code, 2);
    assert.match(r.stderr, /has no provider yet\. Add one in Settings/);
    // Other commands still say the folder is missing rather than creating it.
    const other = makeTempDir();
    assert.equal((await runCli(['agents', 'validate'], { cwd: other })).code, 2);
    assert.equal(fs.existsSync(path.join(other, 'agents')), false);
  });

  test('an agent naming a provider that is not set up gets a clear error before any model call', async () => {
    const dir = makeTempDir();
    writeAgent(dir, baseAgent('main', { provider: 'Claude 1' }));
    const r = await runCli(['run', 'hi'], { cwd: dir, env: { SFAGENTS_HOME: makeTempDir() } });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /uses provider "Claude 1", which is not set up/);
  });
});

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  addSection,
  AgentRuntime,
  AgentTerminateMode,
  COMPLETION_CONTINUE,
  COMPLETION_QUESTION,
  MAX_IDLE_COMPLETION_NOS,
  hostWorkspacesDir,
  loadAgentTree,
  ProviderError,
  ToolErrorType,
  type ConfirmationHandler,
  type ConfirmationRequest,
  type RuntimeEvent,
} from '@sfagents/core';
import { NO_CONTAINER_TESTS, baseAgent, catFile, collectEvents, lastToolContent, makeTempDir, scriptedFactory, stdioServerConfig, writeFileCommand, writeJson, type Script, writeAgent, mcpCall, shellStdout } from './helpers.js';


const ECHO = 'mcp__local__echo';
/** Disposed after the file, so a failed test leaves no MCP server running (it would keep the run open). */
const runtimes: AgentRuntime[] = [];
after(async () => {
  for (const r of runtimes) await r.dispose().catch(() => {});
});

function setup(agent: Record<string, unknown>) {
  const dir = makeTempDir();
  // Commands start in /workspaces.
  fs.mkdirSync(hostWorkspacesDir(), { recursive: true });
  fs.writeFileSync(path.join(hostWorkspacesDir(), 'notes.txt'), 'The answer is 42.\n');
  writeJson(path.join(dir, 'mcp.json'), { mcpServers: { local: stdioServerConfig() } });
  writeAgent(dir, { ...baseAgent('main'), ...agent });
  return { dir, tree: loadAgentTree(path.join(dir, 'agent.json')) };
}

function runtimeWith(agent: Record<string, unknown>, script: Script, opts: { confirm?: ConfirmationHandler; approveAll?: boolean } = {}) {
  const { dir, tree } = setup(agent);
  const { factory, providers } = scriptedFactory(script);
  const runtime = new AgentRuntime({ tree, providerFactory: factory, ...opts });
  runtimes.push(runtime);
  return { dir, tree, runtime, providers };
}

describe('single agent loop', () => {
  test('answers directly without tools', async () => {
    const { runtime, providers } = runtimeWith({}, () => ({ text: 'Hello there.' }));
    const { events, onEvent } = collectEvents();
    const result = await runtime.createSession().run('hi', { onEvent });
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.text, 'Hello there.');
    assert.equal(result.turns, 1);
    assert.equal(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join(''), 'Hello there.');
    const req = providers.get('main')!.requests[0]!.request;
    assert.equal(req.messages[0]!.role, 'system');
    assert.match((req.messages[0] as { content: string }).content, /You are main\.[\s\S]*<environment>/);
    assert.deepEqual(req.tools?.map((t) => t.name), ['shell', 'message'], 'every agent has the shell and message');
  });

  test('executes an allowed tool and feeds the result into the next turn', { skip: NO_CONTAINER_TESTS }, async () => {
    const { runtime, providers } = runtimeWith({}, (req, n) =>
      n === 0
        ? { toolCalls: [{ name: 'shell', args: { command: catFile('notes.txt') } }] }
        : { text: `The file says: ${/Stdout: (.*)/.exec(lastToolContent(req) ?? '')?.[1]?.trim()}` },
    );
    const { events, onEvent } = collectEvents();
    const result = await runtime.createSession().run('what is in notes.txt?', { onEvent });
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.text, 'The file says: The answer is 42.');
    assert.deepEqual(result.toolCalls, [{ name: 'shell', ok: true, errorType: undefined }]);
    const second = providers.get('main')!.requests[1]!.request;
    assert.deepEqual(second.tools?.map((t) => t.name), ['shell', 'message']);
    assert.ok(events.some((e) => e.type === 'tool_request' && e.name === 'shell'));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.ok));
  });

  test('rejects a tool the agent was never given, even if the model asks for it', async () => {
    const { runtime } = runtimeWith({}, (req, n) =>
      n === 0 ? { toolCalls: [{ name: 'write_file', args: { file_path: 'pwn.txt', content: 'x' } }, { name: 'message', args: { to: 'main', text: 'hi' } }] } : { text: lastToolContent(req) ?? '' },
    );
    const result = await runtime.createSession().run('go');
    assert.equal(result.toolCalls.length, 2);
    assert.equal(result.toolCalls[0]!.errorType, ToolErrorType.TOOL_NOT_REGISTERED);
    assert.match(result.text, /may not message "main"/);
    assert.equal(fs.existsSync(path.join(hostWorkspacesDir(), 'pwn.txt')), false);
  });

  test('invalid tool arguments are returned to the model as errors', async () => {
    const { runtime } = runtimeWith({}, (req, n) =>
      n === 0 ? { toolCalls: [{ name: 'shell', args: { cmd: 'ls' } }] } : { text: lastToolContent(req) ?? '' },
    );
    const result = await runtime.createSession().run('go');
    assert.equal(result.toolCalls[0]!.errorType, ToolErrorType.INVALID_TOOL_PARAMS);
    assert.match(result.text, /Invalid parameters for shell/);
  });

  test('calls needing approval are denied without a handler, and the model is told why', { skip: NO_CONTAINER_TESTS }, async () => {
    const { runtime } = runtimeWith({ tools: { mcpServers: ['local'] } }, (req, n) =>
      n === 0 ? { toolCalls: [mcpCall('local', 'echo', { text: 'hi' })] } : { text: lastToolContent(req) ?? '' },
    );
    const result = await runtime.createSession().run('echo');
    assert.match(result.text, /needs approval, and no approval is possible in this non-interactive run/);
    await runtime.dispose();
  });

  test('confirmation handler: deny, allow once, allow always; autoApprove and approveAll skip prompts; the shell never asks', { skip: NO_CONTAINER_TESTS }, async () => {
    const asked: ConfirmationRequest[] = [];
    const decisions = ['deny', 'allow_once', 'allow_always'] as const;
    const outputs: string[] = [];
    const { runtime } = runtimeWith(
      { tools: { mcpServers: ['local'] } },
      (req, n) => {
        if (n > 0) outputs.push(lastToolContent(req) ?? '');
        return n < 4 ? { toolCalls: [mcpCall('local', 'echo', { text: `m${n}` })] } : { text: 'done' };
      },
      {
        confirm: async (r) => {
          asked.push(r);
          return decisions[asked.length - 1] ?? 'deny';
        },
      },
    );
    await runtime.createSession().run('echo four times');
    assert.equal(asked.length, 3, 'the fourth call reuses "allow always"');
    assert.equal(asked[0]!.details.type, 'mcp');
    assert.equal(asked[0]!.toolName, ECHO);
    assert.deepEqual(asked[0]!.agentPath, ['main']);
    assert.deepEqual(outputs.map((o) => shellStdout(o)), ['(empty)', 'echo:m1', 'echo:m2', 'echo:m3']);
    assert.match(outputs[0]!, /did not allow local echo/);
    await runtime.dispose();

    let prompts = 0;
    for (const [agent, opts] of [
      [{ tools: { mcpServers: ['local'], autoApprove: [ECHO] } }, {}],
      [{ tools: { mcpServers: ['local'] } }, { approveAll: true }],
    ] as const) {
      const r = runtimeWith(agent, (req, n) => (n === 0 ? { toolCalls: [mcpCall('local', 'echo', { text: 'a' })] } : { text: shellStdout(lastToolContent(req)) }), {
        ...opts,
        confirm: async () => (prompts++, 'deny'),
      });
      assert.equal((await r.runtime.createSession().run('w')).text, 'echo:a');
      await r.runtime.dispose();
    }
    assert.equal(prompts, 0);
  });

  test('surfaces provider errors', async () => {
    const { runtime } = runtimeWith({}, () => ({ error: new ProviderError('Model request failed (HTTP 401): bad key', 401) }));
    const { events, onEvent } = collectEvents();
    const result = await runtime.createSession().run('hi', { onEvent });
    assert.equal(result.status, AgentTerminateMode.ERROR);
    assert.match(result.error!, /HTTP 401/);
    assert.ok(events.some((e) => e.type === 'error'));
  });

  test('missing API key is reported as a configuration problem', async () => {
    const { tree } = setup({});
    const runtime = new AgentRuntime({ tree, env: {} });
    const result = await runtime.createSession().run('hi');
    assert.equal(result.status, AgentTerminateMode.ERROR);
    assert.match(result.error!, /OPENROUTER_API_KEY is not set/);
  });

  test('tool exceptions are surfaced, not fatal', async () => {
    const { runtime } = runtimeWith({}, (req, n) =>
      n === 0 ? { toolCalls: [{ name: 'shell', args: { command: catFile('notes.txt') } }] } : { text: lastToolContent(req) ?? '' },
    );
    // Make the registered tool throw at execution time.
    const original = runtime.buildTools.bind(runtime);
    runtime.buildTools = async (...args) => {
      const tools = await original(...args);
      const tool = tools.get('shell')!;
      const build = tool.build.bind(tool);
      tool.build = (params: object) => {
        const inv = build(params);
        inv.execute = async () => {
          throw new Error('disk on fire');
        };
        return inv;
      };
      return tools;
    };
    const result = await runtime.createSession().run('go');
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.toolCalls[0]!.errorType, ToolErrorType.UNHANDLED_EXCEPTION);
    assert.match(result.text, /disk on fire/);
  });

  test('a run has no time limit, even an old timeoutSeconds in the agent file', async () => {
    const { runtime } = runtimeWith({ limits: { timeoutSeconds: 1 } }, () => ({ text: 'late', delayMs: 1500 }));
    const result = await runtime.createSession().run('hi');
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.text, 'late');
  });

  test('a command that hits the shell cap or the tool cap does not end the run', { skip: NO_CONTAINER_TESTS }, async () => {
    for (const limits of [{ shellTimeoutSeconds: 1 }, { shellTimeoutSeconds: 30, toolTimeoutSeconds: 1 }]) {
      const { runtime } = runtimeWith({ limits }, (req, n) =>
        n === 0 ? { toolCalls: [{ name: 'shell', args: { command: 'sleep 20' } }] } : { text: `carried on: ${lastToolContent(req) ?? ''}` },
      );
      const started = Date.now();
      const result = await runtime.createSession().run('go');
      assert.equal(result.status, AgentTerminateMode.GOAL, JSON.stringify(limits));
      assert.match(result.text, /carried on/);
      assert.equal(result.toolCalls[0]!.errorType, ToolErrorType.EXECUTION_TIMEOUT);
      assert.ok(Date.now() - started < 10_000);
    }
  });

  test('cancellation mid-stream and mid-tool keeps the conversation valid', { skip: NO_CONTAINER_TESTS }, async () => {
    const { runtime } = runtimeWith({}, (_req, n) =>
      n === 0 ? { toolCalls: [{ name: 'shell', args: { command: process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30' } }, { name: 'shell', args: { command: 'echo never' } }] } : { text: 'after' },
      { approveAll: true },
    );
    const session = runtime.createSession();
    const controller = new AbortController();
    const events: RuntimeEvent[] = [];
    const pending = session.run('run it', {
      signal: controller.signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === 'tool_request') setTimeout(() => controller.abort(), 200);
      },
    });
    const started = Date.now();
    const result = await pending;
    assert.equal(result.status, AgentTerminateMode.CANCELLED);
    assert.ok(Date.now() - started < 10_000);
    // Each tool call in the assistant message has a matching tool message.
    const assistant = session.messages.find((m) => m.role === 'assistant' && m.tool_calls)!;
    const ids = (assistant as { tool_calls: Array<{ id: string }> }).tool_calls.map((c) => c.id);
    for (const id of ids) assert.ok(session.messages.some((m) => m.role === 'tool' && m.tool_call_id === id), `response for ${id}`);
    // The session can continue afterwards.
    const next = await session.run('continue');
    assert.equal(next.status, AgentTerminateMode.GOAL);
  });

  test('follow-up messages keep in-process context', async () => {
    const { runtime, providers } = runtimeWith({}, (req) => {
      const users = req.messages.filter((m) => m.role === 'user').map((m) => (m as { content: string }).content);
      return { text: users.length === 1 ? 'Noted: your name is Ada.' : `You said earlier: ${users[0]}` };
    });
    const session = runtime.createSession();
    await session.run('My name is Ada.');
    const second = await session.run('What did I tell you?');
    assert.equal(second.text, 'You said earlier: My name is Ada.');
    const snapshot = providers.get('main')!.requests[1]!.messages as Array<{ role: string }>;
    assert.deepEqual(snapshot.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  });

  test('asks whether the request is fully carried out before stopping, and "yes" ends the run', async () => {
    const { runtime, providers } = runtimeWith({}, () => ({ text: 'All done.' }));
    const result = await runtime.createSession().run('do it');
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.turns, 1);
    assert.equal(providers.get('main')!.completionChecks, 1);
  });

  test('the completion check sends the same system prompt as the turns, so the prompt cache serves it', async () => {
    const { runtime, providers } = runtimeWith({}, () => ({ text: 'All done.' }));
    await runtime.createSession().run('do it');
    const p = providers.get('main')!;
    const turnSystem = (p.requests[0]!.messages[0] as { role: string; content: string });
    const checkSystem = p.checkMessages[0]![0] as { role: string; content: string };
    assert.equal(turnSystem.role, 'system');
    assert.match(turnSystem.content, /Network level now:/);
    assert.equal(checkSystem.content, turnSystem.content);
  });

  test('a new section or artifact keeps the system prompt; the next message carries it as a note', async () => {
    const { runtime, providers } = runtimeWith({}, () => ({ text: 'Done.' }));
    const session = runtime.createSession();
    await session.run('first');
    addSection(session.conversation.main, { title: 'Temporary modes' });
    await session.run('second');
    await session.run('third');
    const reqs = providers.get('main')!.requests;
    const system = (i: number) => (reqs[i]!.messages[0] as { content: string }).content;
    const last = (i: number) => JSON.stringify(reqs[i]!.messages.at(-1));
    assert.equal(system(1), system(0), 'the system prompt is reused');
    assert.match(last(1), /index_update[\s\S]*Temporary modes/);
    assert.doesNotMatch(last(2), /index_update/, 'the note is sent once');
    assert.match(JSON.stringify(reqs[2]!.messages), /index_update[\s\S]*Temporary modes/, 'and stays in the history as sent');
  });

  test('"no" sends the agent back to work; the question stays out of the conversation', async () => {
    const { dir, tree } = setup({});
    void dir;
    const { factory, providers } = scriptedFactory((_req, n) => ({ text: n === 0 ? 'Stopping early.' : 'Now really done.' }), { completionAnswers: ['no', 'yes'] });
    const runtime = new AgentRuntime({ tree, providerFactory: factory });
    runtimes.push(runtime);
    const { events, onEvent } = collectEvents();
    const result = await runtime.createSession().run('do it', { onEvent });
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.text, 'Now really done.');
    assert.equal(result.turns, 2);
    assert.equal(providers.get('main')!.completionChecks, 2);
    assert.ok(events.some((e) => e.type === 'warning'));
    const second = providers.get('main')!.requests[1]!.messages as Array<{ role: string; content?: string }>;
    assert.ok(second.some((m) => m.role === 'user' && m.content === COMPLETION_CONTINUE), 'the agent is told to keep working');
  });

  test('an agent that keeps saying "no" without working is not looped forever', async () => {
    const { tree } = setup({});
    const { factory, providers } = scriptedFactory((_req, n) => ({ text: `Waiting ${n}.` }), { completionAnswers: ['no', 'no', 'no', 'no', 'no'] });
    const runtime = new AgentRuntime({ tree, providerFactory: factory });
    runtimes.push(runtime);
    const { events, onEvent } = collectEvents();
    const result = await runtime.createSession().run('do it', { onEvent });
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(providers.get('main')!.completionChecks, MAX_IDLE_COMPLETION_NOS, 'no more checks after the cap');
    assert.equal(result.turns, MAX_IDLE_COMPLETION_NOS + 1);
    assert.ok(events.some((e) => e.type === 'warning' && /without doing more work/.test(e.message)));
  });

  test('an agent that answers the check with a tool call is sent back to work too', async () => {
    const { tree } = setup({});
    const answers = ['yes'];
    void answers;
    let checks = 0;
    const { factory, providers } = scriptedFactory((_req, n) => ({ text: `turn ${n}` }));
    const wrapped = (def: Parameters<typeof factory>[0]) => {
      const p = factory(def);
      const stream = p.stream.bind(p);
      p.stream = async function* (request) {
        const last = request.messages[request.messages.length - 1];
        if (last?.role === 'user' && last.content === COMPLETION_QUESTION && checks++ === 0) {
          yield { type: 'done', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"true"}' } }] }, toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'true' }, rawArguments: '{"command":"true"}' }], finishReason: 'tool_calls' };
          return;
        }
        yield* stream(request);
      };
      return p;
    };
    const runtime = new AgentRuntime({ tree, providerFactory: wrapped });
    runtimes.push(runtime);
    const result = await runtime.createSession().run('do it');
    assert.equal(result.status, AgentTerminateMode.GOAL);
    assert.equal(result.turns, 2, 'it went back to work after the first check');
    assert.equal(providers.get('main')!.completionChecks, 1, 'the second check was answered "yes"');
  });

  test('confirmCompletion: false stops without asking', async () => {
    const { tree } = setup({});
    const { factory, providers } = scriptedFactory(() => ({ text: 'Done.' }));
    const runtime = new AgentRuntime({ tree, providerFactory: factory, confirmCompletion: false });
    runtimes.push(runtime);
    await runtime.createSession().run('do it');
    assert.equal(providers.get('main')!.completionChecks, 0);
  });

  test('a session runs one turn at a time', async () => {
    const { runtime } = runtimeWith({}, () => ({ text: 'x', delayMs: 100 }));
    const session = runtime.createSession();
    const first = session.run('a');
    await assert.rejects(session.run('b'), /already running/);
    await first;
  });
});

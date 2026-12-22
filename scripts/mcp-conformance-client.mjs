/**
 * The client the official MCP conformance suite runs, built from SF Agents'
 * own MCP manager and sign-in. `npm run test:mcp` runs every scenario; one
 * alone, after `npm run build`:
 *
 *   npx @modelcontextprotocol/conformance client \
 *     --command "node scripts/mcp-conformance-client.mjs" --scenario auth/scope-step-up
 *
 * The suite adds its server's address as the last argument.
 */

import { checkAnswer, McpManager, McpSignIns, MemorySecretStore, parseMcpConfig, questionFields } from '../core/dist/index.js';

const url = process.argv.at(-1);
const scenario = process.env.MCP_CONFORMANCE_SCENARIO ?? '';
const context = JSON.parse(process.env.MCP_CONFORMANCE_CONTEXT ?? '{}');
const NAME = 'conformance';
// Some scenarios give a client that is already registered.
const oauth = scenario === 'auth/pre-registration' ? { clientId: context.client_id, clientSecret: context.client_secret } : undefined;
const secrets = new MemorySecretStore();
const manager = new McpManager(parseMcpConfig({ mcpServers: { [NAME]: { httpUrl: url, timeout: 10_000, ...(oauth ? { oauth } : {}) } } }, 'mcp.json'), { secrets });
// The suite knows this address as a client metadata document.
const signIns = new McpSignIns(secrets, scenario === 'auth/basic-cimd' ? 'https://conformance-test.local/client-metadata.json' : undefined);

/** Signs in as the person would; the suite's page returns at once. */
async function signIn() {
  const page = await signIns.start(NAME, await manager.signInTarget(NAME), 'http://127.0.0.1:3000/mcp/callback');
  const back = (await fetch(page, { redirect: 'manual' })).headers.get('location');
  if (!back) throw new Error('the sign-in page did not return');
  await signIns.finish(new URL(back).searchParams);
  await manager.disconnect(NAME);
}

const sample = (schema) => (schema?.type === 'number' || schema?.type === 'integer' ? 1 : schema?.type === 'boolean' ? true : schema?.type === 'array' ? [] : schema?.type === 'object' ? {} : 'x');

/** The server's state, after signing in as often as it asks (a few times at most). */
async function connected() {
  let state = await manager.status(NAME);
  for (let i = 0; i < 3 && state.signIn === 'needed'; i++) {
    await signIn();
    state = await manager.status(NAME);
  }
  if (state.status !== 'connected') throw new Error(state.error);
  return state;
}

/** Answers a server's question as the card does when it is sent as it opens: with the defaults filled in. */
async function answer(question) {
  const fill = (f) => (f.type === 'boolean' ? true : f.type === 'number' ? 1 : f.type === 'choices' ? (f.options ?? []).slice(0, 1).map((o) => o.value) : (f.options?.[0]?.value ?? 'x'));
  const input = {};
  for (const f of questionFields(question)) {
    if (f.default !== undefined) input[f.name] = f.default;
    else if (f.required) input[f.name] = fill(f);
  }
  return { action: 'accept', ...(question.mode === 'form' ? { content: checkAnswer(question, input) } : {}) };
}

/** The calls a scenario asks for, or one of each tool. */
function callsFor(tools) {
  if (context.toolCalls) return context.toolCalls;
  return tools.map((tool) => ({
    name: tool.name,
    arguments: Object.fromEntries(
      // A "schema" argument wants another tool's input schema back, exactly as it was received.
      Object.entries(tool.inputSchema.properties ?? {}).map(([k, s]) => [k, k === 'schema' ? tools.find((t) => t !== tool)?.inputSchema : sample(s)]),
    ),
  }));
}

try {
  for (const { name, arguments: args } of callsFor((await connected()).tools)) {
    const call = () => manager.callTool(NAME, name, args, AbortSignal.timeout(10_000), answer);
    try {
      await call();
    } catch (error) {
      // Some scenarios refuse calls on purpose; the suite's own checks decide.
      console.error(`${name}: ${error.message}`);
      if ((await manager.status(NAME)).signIn !== 'needed') continue;
      await connected();
      await call().catch((again) => console.error(`${name}, after signing in: ${again.message}`));
    }
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await manager.dispose();
}

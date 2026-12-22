/**
 * `sfa-mcp`: an agent's MCP servers, as a command in its shell instead of
 * tools in every request. It runs in SF Agents (the servers do too); the
 * container only has the client. Calls that need approval ask the person the
 * same way MCP tools did (autoApprove, a trusted server, "allow always" and
 * --yes still skip the prompt).
 */

import type { ConfirmationHandler } from '../runtime/events.js';
import type { ConversationService } from '../conversation/service.js';
import type { McpAppPage, McpAsk, McpCallResult, McpManager, McpProgress, McpToolInfo } from './manager.js';
import { mcpApprovalKey, placeMcpData, transformMcpResult, type McpMedia } from './mcp-tool.js';
import type { ToolImage } from '../tools/tools.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';

export const MCP_COMMAND = 'sfa-mcp';

export const MCP_USAGE = [
  'Usage:',
  '  sfa-mcp list                         your MCP servers and their tools',
  '  sfa-mcp list <server>                the server\'s tools with descriptions and input schemas',
  '  sfa-mcp call <server> <tool> [json]  calls a tool; the arguments are a JSON object',
  '  sfa-mcp call <server> <tool> --stdin reads the JSON arguments from stdin (for long input)',
  '  sfa-mcp call <server> <tool> --<arg> <value> ...  the same, with flags named by the tool\'s input schema',
  '  sfa-mcp resources <server>           data the server offers to read, and templates for more',
  '  sfa-mcp read <server> <uri>          reads one resource',
  '  sfa-mcp prompts <server>             the server\'s ready-made prompts and their arguments',
  '  sfa-mcp prompt <server> <name> --<arg> <value> ...  fills in a prompt and prints it',
].join('\n');

type SchemaProp = { type?: string | string[] };

/** Builds call arguments from `--name value` flags named by a tool's input schema. */
export function argsFromFlags(flags: readonly string[], schema: Record<string, unknown>): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const props = (schema['properties'] ?? {}) as Record<string, SchemaProp>;
  const params: Record<string, unknown> = {};
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i]!;
    if (!a.startsWith('--')) return { ok: false, error: `Unexpected argument "${a}". Give JSON as one quoted argument, or flags like --name value.` };
    const name = a.slice(2);
    const prop = Object.prototype.hasOwnProperty.call(props, name) ? props[name] : undefined;
    if (!prop) return { ok: false, error: `Unknown flag --${name}. The options are: ${Object.keys(props).map((p) => `--${p}`).join(', ') || 'none'}.` };
    const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;
    if (type === 'boolean') {
      params[name] = true;
      continue;
    }
    const value = flags[++i];
    if (value === undefined) return { ok: false, error: `--${name} needs a value.` };
    if (type === 'array') {
      params[name] = [...((params[name] as unknown[] | undefined) ?? []), value];
    } else if (type === 'number' || type === 'integer') {
      const n = Number(value);
      if (!Number.isFinite(n) || (type === 'integer' && !Number.isInteger(n))) return { ok: false, error: `--${name} must be a ${type} (got "${value}").` };
      params[name] = n;
    } else {
      params[name] = value;
    }
  }
  return { ok: true, params };
}

/** One MCP server an agent may use in this run. */
export interface McpServerGrant {
  /** Tools the agent may call (undefined = all the server has). */
  tools?: ReadonlySet<string>;
  /** mcp.json `trust: true`: calls never ask. */
  trusted: boolean;
  /** mcp.json `callLimit`: calls allowed in this run, counted in `used`. */
  callLimit?: number;
  used?: { calls: number };
}

/** A tool call with the tool's own page (MCP Apps): everything needed to show it again later. */
export interface McpApp {
  /** Whose access the app's own calls use. */
  agent?: string;
  server: string;
  tool: Pick<McpToolInfo, 'name' | 'title' | 'description' | 'inputSchema'>;
  arguments: Record<string, unknown>;
  result: McpCallResult;
  page: McpAppPage;
}

/** Keeps an app as an artifact of the conversation; returns the artifact's id. */
export function recordMcpApp(conversation: ConversationService, app: McpApp, o: { run?: string; callId?: string }): string {
  return conversation.createArtifact({
    title: app.tool.title || app.tool.name,
    filename: `${app.tool.name}.mcp-app.json`,
    content: JSON.stringify(app),
    type: 'mcp_app',
    mime: 'application/json',
    ...(o.run ? { run: o.run } : {}),
    ...(o.callId ? { callId: o.callId } : {}),
  }).id;
}

/** An agent's MCP access for one run. */
export interface McpGrant extends McpMedia {
  /** Shows the person a tool's page; returns the artifact's id. Absent when the agent may not make artifacts. */
  showApp?: (app: McpApp, callId?: string) => string;
  /** The shell call the command belongs to. */
  callId?: string;
  manager: McpManager;
  servers: ReadonlyMap<string, McpServerGrant>;
  /**
   * Whether a call may run: "allow" when it needs no approval or the person
   * allowed it, "deny" when they refused, "no-prompt" when nobody can be
   * asked (a non-interactive run).
   */
  approve(server: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<'allow' | 'deny' | 'no-prompt'>;
  /** Whether a call would show an approval card. */
  needsApproval?(server: string, tool: string): boolean;
  /**
   * Set when the agent can be woken: a call that needs approval returns at
   * once, runs when the person allows it, and its result is told to the agent.
   */
  later?: {
    /** Withdraws what waits: the turn was stopped, or incognito ended. */
    signal: AbortSignal;
    defer(server: string, tool: string, params: Record<string, unknown>): void;
    /** A running call whose result is told to the agent instead of returned. Call the result with its task id, if it has one. */
    detach(server: string, tool: string, params: Record<string, unknown>, result: Promise<McpReply>): (taskId: string) => void;
  };
  /** Puts a question the server asks during a call to the person. */
  ask?: McpAsk;
  /** Shows how far the call made by a shell call is. */
  progress?: (callId: string, text: string) => void;
  /** The same for the call being made (see withProgress). */
  onProgress?: (p: McpProgress) => void;
  /** The server made the call a task. */
  onTask?: (taskId: string) => void;
}

export type McpReply = { ok: true; text: string } | { ok: false; error: string };

/** Approval for MCP calls from a shell: the same rules MCP tools had. */
export interface McpApprovalContext {
  agentPath: readonly string[];
  autoApprove: readonly string[];
  sessionApprovals: Set<string>;
  approveAll: boolean;
  confirm?: ConfirmationHandler;
}

/** Whether the person would be asked about this call (see mcpApprover). */
export function mcpNeedsApproval(servers: ReadonlyMap<string, McpServerGrant>, a: McpApprovalContext, server: string, tool: string): boolean {
  const key = mcpApprovalKey(server, tool);
  return !!a.confirm && !a.approveAll && !servers.get(server)?.trusted && !a.sessionApprovals.has(key) && !a.autoApprove.includes(key) && !a.autoApprove.includes(`mcp__${server}__*`);
}

/** Builds `approve` for a grant. Without a way to ask (a non-interactive run) unapproved calls are refused. */
export function mcpApprover(servers: ReadonlyMap<string, McpServerGrant>, a: McpApprovalContext): McpGrant['approve'] {
  return async (server, tool, args, signal) => {
    const key = mcpApprovalKey(server, tool);
    if (a.approveAll || servers.get(server)?.trusted) return 'allow';
    if (a.sessionApprovals.has(key) || a.autoApprove.includes(key) || a.autoApprove.includes(`mcp__${server}__*`)) return 'allow';
    if (!a.confirm) return 'no-prompt';
    const decision = await a.confirm(
      {
        agentPath: a.agentPath,
        toolName: key,
        details: { type: 'mcp', title: `Confirm MCP tool: ${tool} (server ${server})`, serverName: server, toolName: tool, toolDisplayName: key, args },
      },
      signal,
    );
    if (decision === 'allow_always') a.sessionApprovals.add(key);
    return decision === 'deny' ? 'deny' : 'allow';
  };
}

async function toolsOf(grant: McpGrant, server: string) {
  const all = (await grant.manager.getTools(server)).filter((t) => !t.appOnly);
  const allowed = grant.servers.get(server)?.tools;
  return allowed ? all.filter((t) => allowed.has(t.name)) : all;
}

function firstLine(text: string): string {
  const line = (text || '').split('\n').find((l) => l.trim()) ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

async function list(grant: McpGrant, server?: string): Promise<McpReply> {
  if (!grant.servers.size) return { ok: false, error: 'This agent has no MCP servers (tools.mcpServers in its agent file).' };
  if (server) {
    if (!grant.servers.has(server)) return { ok: false, error: `No MCP server "${server}" for this agent. Yours: ${[...grant.servers.keys()].join(', ')}.` };
    const tools = await toolsOf(grant, server);
    if (!tools.length) return { ok: true, text: `${server} has no tools for this agent.` };
    const blocks = tools.map((t) => {
      const title = t.title ?? t.annotations?.['title'];
      const hint = t.annotations?.['readOnlyHint'] === true ? 'only reads' : t.annotations?.['destructiveHint'] === true ? 'can delete or overwrite' : '';
      return [
        `## ${t.name}${title && title !== t.name ? ` - ${String(title)}` : ''}`,
        t.description || '(no description)',
        ...(hint ? [`The server says it ${hint}.`] : []),
        `Input: ${JSON.stringify(t.inputSchema)}`,
        ...(t.outputSchema ? [`Output: ${JSON.stringify(t.outputSchema)}`] : []),
      ].join('\n');
    });
    return { ok: true, text: blocks.join('\n\n') };
  }
  const out: string[] = [];
  for (const name of grant.servers.keys()) {
    try {
      const tools = await toolsOf(grant, name);
      out.push(`${name} (${tools.length} tool${tools.length === 1 ? '' : 's'})`);
      for (const t of tools) out.push(`  ${t.name}${firstLine(t.description) ? ` - ${firstLine(t.description)}` : ''}`);
    } catch (error) {
      out.push(`${name}: unavailable (${getErrorMessage(error)})`);
    }
  }
  out.push('', 'Details and input schemas: sfa-mcp list <server>');
  return { ok: true, text: out.join('\n') };
}

async function call(grant: McpGrant, args: readonly string[], stdin: string | undefined, signal: AbortSignal): Promise<McpReply> {
  const [server, tool, ...rest] = args;
  if (!server || !tool) return { ok: false, error: MCP_USAGE };
  if (!grant.servers.has(server)) return { ok: false, error: `No MCP server "${server}" for this agent. Yours: ${[...grant.servers.keys()].join(', ') || 'none'}.` };
  const fromStdin = rest.includes('--stdin');
  const flagArgs = rest.filter((a) => a !== '--stdin');
  const useFlags = !fromStdin && flagArgs[0]?.startsWith('--') === true;
  const raw = fromStdin ? (stdin ?? '') : rest.join(' ');
  let params: Record<string, unknown> = {};
  if (useFlags) {
    const found = (await toolsOf(grant, server)).find((t) => t.name === tool);
    if (!found) return { ok: false, error: `${server} has no tool "${tool}" for this agent.` };
    const built = argsFromFlags(flagArgs, found.inputSchema);
    if (!built.ok) return { ok: false, error: `${built.error}\n${tool} input: ${JSON.stringify(found.inputSchema)}` };
    params = built.params;
  } else if (raw.trim()) {
    try {
      params = JSON.parse(raw) as Record<string, unknown>;
    } catch (error) {
      return { ok: false, error: `The arguments are not valid JSON (${getErrorMessage(error)}). Quote them for the shell, e.g. sfa-mcp call ${server} ${tool} '{"key":"value"}', or pipe them with --stdin.` };
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) return { ok: false, error: 'The arguments must be a JSON object.' };
  }
  const tools = await toolsOf(grant, server);
  if (!tools.some((t) => t.name === tool)) {
    return { ok: false, error: `${server} has no tool "${tool}" for this agent. Its tools: ${tools.map((t) => t.name).join(', ') || 'none'}.` };
  }
  const over = countCall(grant, server);
  if (over) return over;
  if (grant.later && grant.needsApproval?.(server, tool)) {
    grant.later.defer(server, tool, params);
    // Not a success: a script must not take this text for the tool's result.
    return { ok: false, error: `Not run yet: ${server} ${tool} waits for the person's approval. Do not call it again; it runs when they allow it, and its result (or their refusal) arrives as a message. Do what does not depend on it, then end your turn: it wakes you.` };
  }
  const { later, ask } = grant;
  if (!later) return runApprovedCall(grant, server, tool, params, signal);
  // A question to the person or a task may take longer than a shell call: from then on the call goes on by itself.
  const control = new AbortController();
  const stop = () => control.abort(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let release!: (why: string) => void;
  const released = new Promise<string>((resolve) => (release = resolve));
  let noteTask: ((taskId: string) => void) | undefined;
  const detach = (why: string) => {
    if (noteTask) return;
    signal.removeEventListener('abort', stop);
    const withdraw = () => control.abort(later.signal.reason);
    later.signal.addEventListener('abort', withdraw, { once: true });
    if (later.signal.aborted) withdraw();
    noteTask = later.detach(server, tool, params, result);
    release(why);
  };
  const own: McpGrant = {
    ...grant,
    onTask: (taskId) => {
      detach(`${server} works on it as a task.`);
      noteTask?.(taskId);
    },
  };
  // Once the shell call has returned, nothing carries an image any more: it is saved instead.
  if (grant.showImage) own.showImage = (image) => !noteTask && grant.showImage!(image);
  if (ask) {
    own.ask = (q, s) => {
      detach(`${server} asked the person something and waits for their answer.`);
      return ask(q, s);
    };
  }
  const result: Promise<McpReply> = runApprovedCall(own, server, tool, params, control.signal);
  const first = await Promise.race([result, released]);
  signal.removeEventListener('abort', stop);
  if (typeof first !== 'string') return first;
  return { ok: false, error: `Not finished yet: ${first} Do not call ${tool} again; its result arrives as a message. Do what does not depend on it, then end your turn: it wakes you.` };
}

/** Asks when the call needs approval, then runs it (`onAllowed` is called in between). */
export async function runApprovedCall(grant: McpGrant, server: string, tool: string, params: Record<string, unknown>, signal: AbortSignal, onAllowed?: () => void): Promise<McpReply> {
  const approval = await grant.approve(server, tool, params, signal);
  if (approval === 'deny') return { ok: false, error: `The person did not allow ${server} ${tool}. Do not retry the same call; continue without it or ask them how to proceed.` };
  if (approval === 'no-prompt') {
    return { ok: false, error: `${server} ${tool} needs approval, and no approval is possible in this non-interactive run. Do not retry; continue without it. (The person can add it to tools.autoApprove or pass --yes.)` };
  }
  onAllowed?.();
  const got: { result?: McpCallResult } = {};
  const reply = await replyOf(grant, server, tool, signal, async () => (got.result = await grant.manager.callTool(server, tool, params, signal, grant.ask, grant.onProgress, grant.onTask)));
  if (!reply.ok || !got.result || !grant.showApp) return reply;
  // The call itself worked: a page that cannot be shown only adds a note.
  try {
    const info = (await grant.manager.getTools(server)).find((t) => t.name === tool);
    if (!info?.appUri) return reply;
    const page = await grant.manager.readAppPage(server, info.appUri, signal);
    const { name, title, description, inputSchema } = info;
    const id = grant.showApp({ server, tool: { name, ...(title ? { title } : {}), description, inputSchema }, arguments: params, result: got.result, page }, grant.callId);
    return { ok: true, text: `${reply.text}\n\n[The person can open this tool's own page: artifact ${id}.]` };
  } catch (error) {
    return { ok: true, text: `${reply.text}\n\n[The tool's own page could not be shown to the person: ${getErrorMessage(error)}]` };
  }
}

/** Follows a task from before a restart to its result. */
export function resumeTask(grant: McpGrant, server: string, tool: string, taskId: string, signal: AbortSignal): Promise<McpReply> {
  return replyOf(grant, server, tool, signal, () => grant.manager.followTask(server, taskId, signal, grant.ask));
}

async function replyOf(media: McpMedia, server: string, tool: string, signal: AbortSignal, run: () => Promise<McpCallResult>): Promise<McpReply> {
  try {
    const result = await run();
    const text = transformMcpResult(tool, result, media);
    if (result.isError) return { ok: false, error: `${tool} reported an error: ${text}` };
    return { ok: true, text: text || '(empty result)' };
  } catch (error) {
    if (isAbortError(error) || signal.aborted) return { ok: false, error: `${tool} was cancelled.` };
    return { ok: false, error: `${tool} on ${server} failed: ${getErrorMessage(error)}` };
  }
}

/** Counts a use of the server against its callLimit; the refusal when the limit is reached. */
function countCall(grant: McpGrant, server: string): McpReply | undefined {
  const limited = grant.servers.get(server);
  if (limited?.callLimit === undefined || !limited.used) return undefined;
  if (limited.used.calls >= limited.callLimit) {
    return { ok: false, error: `${server} has used all ${limited.callLimit} of its calls for this run (callLimit in mcp.json). Continue without it.` };
  }
  limited.used.calls++;
  return undefined;
}

/** resources, read, prompts and prompt: reading what an attached server offers needs no approval. */
async function offer(grant: McpGrant, op: string, args: readonly string[], signal: AbortSignal): Promise<McpReply> {
  const [server, name, ...flags] = args;
  if (!server || ((op === 'read' || op === 'prompt') && !name)) return { ok: false, error: MCP_USAGE };
  if (!grant.servers.has(server)) return { ok: false, error: `No MCP server "${server}" for this agent. Yours: ${[...grant.servers.keys()].join(', ') || 'none'}.` };
  try {
    if (op === 'resources') {
      const { resources, templates } = await grant.manager.listResources(server, signal);
      const line = (uri: string, r: { name: string; description?: string; mimeType?: string }) => `- ${uri}  ${r.name}${r.mimeType ? ` (${r.mimeType})` : ''}${r.description ? `: ${r.description}` : ''}`;
      const out = [...resources.map((r) => line(r.uri, r)), ...(templates.length ? ['Templates (fill in the {parts}, then read the address):', ...templates.map((t) => line(t.uriTemplate, t))] : [])];
      return { ok: true, text: out.join('\n') || `${server} offers no resources.` };
    }
    if (op === 'prompts') {
      const prompts = await grant.manager.listPrompts(server, signal);
      const out = prompts.map((p) => `- ${p.name}${p.description ? `: ${p.description}` : ''}${(p.arguments ?? []).map((a) => `\n    --${a.name}${a.required ? ' (required)' : ''}${a.description ? `  ${a.description}` : ''}`).join('')}`);
      return { ok: true, text: out.join('\n') || `${server} offers no prompts.` };
    }
    if (op === 'read') {
      const over = countCall(grant, server);
      if (over) return over;
      const contents = await grant.manager.readResource(server, name!, signal);
      const out = contents.map((c) => ('text' in c ? c.text : placeMcpData(c.uri, c.mimeType ?? 'application/octet-stream', c.blob, grant)));
      return { ok: true, text: out.join('\n\n') || '(empty resource)' };
    }
    const prompt = (await grant.manager.listPrompts(server, signal)).find((p) => p.name === name);
    if (!prompt) return { ok: false, error: `${server} has no prompt "${name}". See sfa-mcp prompts ${server}.` };
    const wanted = prompt.arguments ?? [];
    const built = argsFromFlags(flags, { properties: Object.fromEntries(wanted.map((a) => [a.name, { type: 'string' }])) });
    if (!built.ok) return built;
    const missing = wanted.filter((a) => a.required && built.params[a.name] === undefined).map((a) => `--${a.name}`);
    if (missing.length) return { ok: false, error: `The prompt "${name}" needs ${missing.join(', ')}.` };
    // Only a request that is really sent counts.
    const over = countCall(grant, server);
    if (over) return over;
    const { messages } = await grant.manager.getPrompt(server, name!, built.params as Record<string, string>, signal);
    return { ok: true, text: messages.map((m) => `${m.role}: ${transformMcpResult(name!, { content: [m.content as Record<string, unknown>] }, grant)}`).join('\n\n') || '(empty prompt)' };
  } catch (error) {
    if (isAbortError(error) || signal.aborted) return { ok: false, error: 'Cancelled.' };
    return { ok: false, error: `sfa-mcp ${op} on ${server} failed: ${getErrorMessage(error)}` };
  }
}

const PROGRESS_EVERY_MS = 250;

/** "Downloading (40%)", "40%" or "12". */
export function progressText(p: McpProgress): string {
  const at = p.total ? `${Math.min(100, Math.round((p.progress / p.total) * 100))}%` : String(p.progress);
  return p.message ? `${p.message.replace(/\s+/g, ' ').slice(0, 120)}${p.total ? ` (${at})` : ''}` : at;
}

function withProgress(grant: McpGrant, callId: string | undefined): McpGrant {
  const { progress } = grant;
  if (!progress || !callId) return grant;
  let last = 0;
  return {
    ...grant,
    onProgress: (p) => {
      if (Date.now() - last < PROGRESS_EVERY_MS) return;
      last = Date.now();
      progress(callId, progressText(p));
    },
  };
}

/** Runs `sfa-mcp <args>` for one agent. */
export async function runMcpCommand(grant: McpGrant | undefined, args: readonly string[], o: { stdin?: string; callId?: string; signal: AbortSignal; images?: { list: ToolImage[]; max: number } }): Promise<McpReply> {
  const [op, ...rest] = args;
  if (!op || op === '-h' || op === '--help' || op === 'help') return { ok: true, text: MCP_USAGE };
  if (!grant) return { ok: false, error: 'This agent has no MCP servers (tools.mcpServers in its agent file).' };
  const { images } = o;
  if (o.callId) grant = { ...grant, callId: o.callId };
  if (images) grant = { ...grant, showImage: (image) => images.list.length < images.max && images.list.push(image) > 0 };
  if (op === 'list') return list(grant, rest[0]);
  if (op === 'call') return call(withProgress(grant, o.callId), rest, o.stdin, o.signal);
  if (['resources', 'read', 'prompts', 'prompt'].includes(op)) return offer(grant, op, rest, o.signal);
  return { ok: false, error: MCP_USAGE };
}

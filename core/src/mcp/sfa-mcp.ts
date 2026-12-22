/**
 * `sfa-mcp`: an agent's MCP servers, as a command in its shell instead of
 * tools in every request. It runs in SF Agents (the servers do too); the
 * container only has the client. Calls that need approval ask the person the
 * same way MCP tools did (autoApprove, a trusted server, "allow always" and
 * --yes still skip the prompt).
 */

import type { ConfirmationHandler } from '../runtime/events.js';
import type { McpManager } from './manager.js';
import { mcpApprovalKey, transformMcpResult } from './mcp-tool.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';

export const MCP_COMMAND = 'sfa-mcp';

export const MCP_USAGE = [
  'Usage:',
  '  sfa-mcp list                         your MCP servers and their tools',
  '  sfa-mcp list <server>                the server\'s tools with descriptions and input schemas',
  '  sfa-mcp call <server> <tool> [json]  calls a tool; the arguments are a JSON object',
  '  sfa-mcp call <server> <tool> --stdin reads the JSON arguments from stdin (for long input)',
  '  sfa-mcp call <server> <tool> --<arg> <value> ...  the same, with flags named by the tool\'s input schema',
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

/** An agent's MCP access for one run. */
export interface McpGrant {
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
  later?: { signal: AbortSignal; tell(text: string): void };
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
  const all = await grant.manager.getTools(server);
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
    const blocks = tools.map((t) => `## ${t.name}\n${t.description || '(no description)'}\nInput: ${JSON.stringify(t.inputSchema)}`);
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
  const limited = grant.servers.get(server);
  if (limited?.callLimit !== undefined && limited.used) {
    if (limited.used.calls >= limited.callLimit) {
      return { ok: false, error: `${server} has used all ${limited.callLimit} of its calls for this run (callLimit in mcp.json). Continue without it.` };
    }
    limited.used.calls++;
  }
  if (grant.later && grant.needsApproval?.(server, tool)) {
    const { signal: until, tell } = grant.later;
    void approveAndRun(grant, server, tool, params, until).then((r) => {
      if (!until.aborted) tell(r.ok ? `The person allowed ${server} ${tool}. Its result:\n${r.text}` : r.error);
    });
    // Not a success: a script must not take this text for the tool's result.
    return { ok: false, error: `Not run yet: ${server} ${tool} waits for the person's approval. Do not call it again; it runs when they allow it, and its result (or their refusal) arrives as a message. Do what does not depend on it, then end your turn: it wakes you.` };
  }
  return approveAndRun(grant, server, tool, params, signal);
}

/** Asks when the call needs approval, then runs it. Never throws. */
async function approveAndRun(grant: McpGrant, server: string, tool: string, params: Record<string, unknown>, signal: AbortSignal): Promise<McpReply> {
  const approval = await grant.approve(server, tool, params, signal);
  if (approval === 'deny') return { ok: false, error: `The person did not allow ${server} ${tool}. Do not retry the same call; continue without it or ask them how to proceed.` };
  if (approval === 'no-prompt') {
    return { ok: false, error: `${server} ${tool} needs approval, and no approval is possible in this non-interactive run. Do not retry; continue without it. (The person can add it to tools.autoApprove or pass --yes.)` };
  }
  try {
    const result = await grant.manager.callTool(server, tool, params, signal);
    const text = transformMcpResult(tool, result);
    if (result.isError) return { ok: false, error: `${tool} reported an error: ${text}` };
    return { ok: true, text: text || '(empty result)' };
  } catch (error) {
    if (isAbortError(error) || signal.aborted) return { ok: false, error: `${tool} was cancelled.` };
    return { ok: false, error: `${tool} on ${server} failed: ${getErrorMessage(error)}` };
  }
}

/** Runs `sfa-mcp <args>` for one agent. */
export async function runMcpCommand(grant: McpGrant | undefined, args: readonly string[], o: { stdin?: string; signal: AbortSignal }): Promise<McpReply> {
  const [op, ...rest] = args;
  if (!op || op === '-h' || op === '--help' || op === 'help') return { ok: true, text: MCP_USAGE };
  if (!grant) return { ok: false, error: 'This agent has no MCP servers (tools.mcpServers in its agent file).' };
  if (op === 'list') return list(grant, rest[0]);
  if (op === 'call') return call(grant, rest, o.stdin, o.signal);
  return { ok: false, error: MCP_USAGE };
}

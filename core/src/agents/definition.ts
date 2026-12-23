/**
 * SF Agents JSON agent definitions: types and strict field validation.
 *
 * Unknown keys are rejected so a typo ("tool" for "tools") fails at startup
 * instead of silently granting or dropping permissions.
 */

import path from 'node:path';
import { isNetworkLevel, NETWORK_LEVEL_TEXT, NETWORK_LEVELS, type NetworkLevel } from '../container/network.js';
import { MCP_TOOL_PREFIX } from '../tools/tool-names.js';
import { REASONING_EFFORTS, type ReasoningEffort } from '../providers/types.js';

/** Providers an agent file can name without adding one in Settings (keys from environment variables). */
export const SUPPORTED_PROVIDERS = ['openrouter', 'openai-compatible'] as const;
/** "openrouter", "openai-compatible", or the name of a provider added in Settings ("OpenRouter 1", "Claude work"). */
export type ProviderName = string;

/** One provider (account) an agent may use, with the model to ask it for. */
export interface ProviderChoice {
  provider: string;
  model: string;
}

/**
 * One model an agent can reply with (an entry of "models" in its file): the
 * model and the accounts that may serve it, in failover order.
 */
export interface ModelChoice {
  model: string;
  /** Every account for this model, in failover order (each with this model). */
  providers: ProviderChoice[];
}

export interface McpServerGrant {
  /** Server name from mcp.json. */
  server: string;
  /** Tool names on that server; omitted means every tool the server exposes. */
  tools?: string[];
}

/** Another agent this one may message, from a "N-name.json" entry in agents. */
export interface AgentGrant {
  /** The agent's file name, relative to the agents folder (e.g. "researcher.json"). */
  file: string;
  /** The agent's name (its file name without ".json"). */
  agent: string;
  /** How many instances (parallel threads) of it this agent may run at once. */
  max: number;
}

export interface AgentDefinition {
  /** The agent's name: its file name without ".json" (an "id" in the file is only a label). */
  id: string;
  /** Display name, when it differs from the file name. */
  name?: string;
  description?: string;
  /**
   * The first provider (the one shown); `providers` has them all, in failover
   * order. "" when the file names none: the agent then replies with the
   * provider picked in the web interface, else the first one added in Settings.
   */
  provider: ProviderName;
  /**
   * Every provider the agent may use, in order. When one reports that its
   * account is out of quota, signed out or rate-limited, the next takes over
   * (and stays current until it, too, runs out). Empty when the file names none.
   */
  providers: ProviderChoice[];
  /**
   * The models the agent can switch between, the default first ("models" in
   * the file). From "provider"/"model" when the file has no "models": one
   * entry with every provider. Empty when the file names no provider.
   */
  models: ModelChoice[];
  /** Only for provider "openai-compatible". */
  providerOptions?: {
    baseUrl: string;
    /** Name of the environment variable holding the API key. */
    apiKeyEnv: string;
  };
  model: string;
  /**
   * The instructions, with references to the prompts folder ("@name.txt"
   * lines) already filled in by the loader. In the file it may also be a
   * list of texts and references, joined in order.
   */
  systemPrompt: string;
  /** Prompt files the systemPrompt references (filled in by the loader), relative to the project. */
  prompts?: string[];
  reasoning?: ReasoningEffort;
  temperature?: number;
  maxOutputTokens?: number;
  /**
   * What the agent's shell can reach on the network: "off", "pkg" (package
   * registries), "git" (pkg plus Git hosts) or "on" (the internet, and
   * sfa-artifact). Every agent runs its commands in its own container.
   */
  network: NetworkLevel;
  /** Host folders mounted read-only in this agent's container under /roots/<name>. */
  folders?: string[];
  /** Agents this one may message ("N-name.json" entries of agents). */
  agents?: AgentGrant[];
  tools?: {
    mcpServers?: Array<string | McpServerGrant>;
    /** MCP tools that skip the confirmation prompt ("mcp__srv__tool", "mcp__srv__*"). */
    autoApprove?: string[];
  };
  /**
   * Access to the main persistent conversation's sections and history:
   * "organize" (read + add/edit sections), "read", or "none". Defaults:
   * "organize" while the agent replies in the main conversation, "none"
   * while it works in a thread with another agent.
   */
  conversation?: {
    access?: 'none' | 'read' | 'organize';
  };
  /**
   * Artifacts in the persistent conversation: "create" (list, read, create
   * and update), "read", or "none". Defaults: "create" in the main
   * conversation, "none" in a thread.
   */
  artifacts?: {
    access?: 'none' | 'read' | 'create';
  };
  /** Working-context policy (the main conversation, and its threads with other agents). */
  context?: {
    /** Estimated input-token budget for each request (default 48000). */
    maxInputTokens?: number;
    /** Most recent exchanges kept verbatim when they fit (default 12). */
    recentExchanges?: number;
    /** Maximum share of the input budget for exchanges before the current one. */
    oldMessagesPercent?: number;
    /** Share of the input budget for the section list and its summaries (default 8). */
    sectionsPercent?: number;
  };
  limits?: {
    toolTimeoutSeconds?: number;
    shellTimeoutSeconds?: number;
    maxToolOutputChars?: number;
    /** Images one shell call may show the model with `sfa-view` (default 8, at most 20). */
    viewImages?: number;
    /** Tokens (input + output) one wake (run) may use; at the limit the agent is told to wrap up, then stopped. */
    tokensPerWake?: number;
    /** Tokens one agent may use per day (local date), across all its runs. */
    tokensPerDay?: number;
    /** How many times a day the agent may wake itself (its own waits and schedules). */
    selfWakesPerDay?: number;
  };
  /** The agent's container: memory in MB and processor cores (defaults 4096 and 4). */
  container?: {
    memoryMb?: number;
    cpus?: number;
  };
  /** Manual reading aloud (Qwen3-TTS), in the voice clip set for this agent. */
  voice?: {
    /** Enables Speak Response and custom voice controls; never automatic playback. */
    speak?: boolean;
  };
}

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly field: string | undefined,
    message: string,
  ) {
    super(`${file}${field ? ` [${field}]` : ''}: ${message}`);
    this.name = 'ConfigError';
  }
}

/** What an agent's container may be given (the editor's sliders stay within the WSL memory cap). */
export const CONTAINER_LIMITS = {
  memoryMb: { min: 512, max: 262_144, step: 512, default: 4096 },
  cpus: { min: 0.5, max: 256, step: 0.5, default: 4 },
} as const;

export const AGENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Agent names come from file names: anything printable without path separators. */
export const AGENT_NAME_PATTERN = /^[^\\/:*?"<>|\x00-\x1f]{1,100}$/;
/** Whether an agent's name can also name its own files and folders ("." and ".." would leave them). */
export function isAgentName(name: string): boolean {
  return AGENT_NAME_PATTERN.test(name) && name !== '.' && name !== '..';
}
/** "3-researcher.json" in agents: may run up to 3 instances of agents/researcher.json. */
export const AGENT_GRANT_PATTERN = /^([1-9][0-9]{0,2})-(.+\.json)$/i;

const TOP_LEVEL_KEYS = new Set([
  '$schema',
  'id',
  'name',
  'description',
  'provider',
  'providerOptions',
  'model',
  'models',
  'systemPrompt',
  'reasoning',
  'temperature',
  'maxOutputTokens',
  'network',
  'folders',
  'agents',
  'tools',
  'conversation',
  'artifacts',
  'context',
  'limits',
  'container',
  'voice',
]);

type Raw = Record<string, unknown>;

function isPlainObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class FieldChecker {
  constructor(readonly file: string) {}

  fail(field: string | undefined, message: string): never {
    throw new ConfigError(this.file, field, message);
  }

  object(value: unknown, field: string, allowed: readonly string[]): Raw {
    if (!isPlainObject(value)) this.fail(field, 'must be an object');
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        this.fail(`${field}.${key}`, `unknown field. Allowed fields: ${allowed.join(', ')}`);
      }
    }
    return value;
  }

  string(value: unknown, field: string, opts: { nonEmpty?: boolean; maxLength?: number } = {}): string {
    if (typeof value !== 'string') this.fail(field, 'must be a string');
    if (opts.nonEmpty && value.trim() === '') this.fail(field, 'must not be empty');
    if (opts.maxLength !== undefined && value.length > opts.maxLength) {
      this.fail(field, `must be at most ${opts.maxLength} characters`);
    }
    return value;
  }

  optionalString(value: unknown, field: string, opts: { nonEmpty?: boolean; maxLength?: number } = {}): string | undefined {
    return value === undefined ? undefined : this.string(value, field, opts);
  }

  boolean(value: unknown, field: string): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') this.fail(field, 'must be true or false');
    return value;
  }

  integer(value: unknown, field: string, min: number, max: number): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value)) this.fail(field, 'must be an integer');
    if (value < min || value > max) this.fail(field, `must be between ${min} and ${max}`);
    return value;
  }

  number(value: unknown, field: string, min: number, max: number): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) this.fail(field, 'must be a number');
    if (value < min || value > max) this.fail(field, `must be between ${min} and ${max}`);
    return value;
  }

  stringArray(value: unknown, field: string, opts: { unique?: boolean; nonEmptyItems?: boolean } = {}): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) this.fail(field, 'must be an array of strings');
    const seen = new Set<string>();
    value.forEach((item, i) => {
      if (typeof item !== 'string') this.fail(`${field}[${i}]`, 'must be a string');
      if (opts.nonEmptyItems && item.trim() === '') this.fail(`${field}[${i}]`, 'must not be empty');
      if (opts.unique) {
        if (seen.has(item)) this.fail(`${field}[${i}]`, `duplicate entry "${item}"`);
        seen.add(item);
      }
    });
    return value as string[];
  }
}

/** Normalize the agent's host paths; missing folders may be on an offline drive. */
export function parseAgentFolders(value: unknown, file: string): string[] {
  const c = new FieldChecker(file);
  const entries = c.stringArray(value, 'folders', { nonEmptyItems: true }) ?? [];
  if (entries.length > 64) c.fail('folders', 'lists at most 64 folders');
  const folders: string[] = [];
  for (const [i, raw] of entries.entries()) {
    const folder = raw.trim().replace(/^"(.*)"$/, '$1');
    if (/[\x00-\x1f]/.test(folder) || !path.isAbsolute(folder)) c.fail(`folders[${i}]`, 'must be a full path to a folder on this computer');
    const resolved = path.resolve(folder);
    const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
    if (!folders.some((p) => key(p) === key(resolved))) folders.push(resolved);
  }
  return folders;
}

/**
 * Validates one parsed agent JSON document. Cross-file rules (children,
 * escalation, MCP server existence, roots on disk) are checked by the loader.
 */
export function parseAgentDefinition(raw: unknown, file: string, agentName?: string): AgentDefinition {
  const c: FieldChecker = new FieldChecker(file);
  if (!isPlainObject(raw)) c.fail(undefined, 'agent definition must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (key === 'spawn') {
      c.fail('spawn', 'is no longer used: let an agent message another by adding "N-name.json" to agents (N = how many it may run at once)');
    }
    if (key === 'workspace') {
      c.fail('workspace', 'was removed: every agent works in its own container, with /workspaces (shared, read-write) and its "folders" (read-only). Set "network" for network access');
    }
    if (!TOP_LEVEL_KEYS.has(key)) {
      c.fail(key, `unknown field. Allowed fields: ${[...TOP_LEVEL_KEYS].filter((k) => k !== '$schema').join(', ')}`);
    }
  }

  // The agent is known by its file name; an "id" in the file is a label.
  const label = c.optionalString(raw['id'], 'id', { nonEmpty: true, maxLength: 100 });
  const name = c.optionalString(raw['name'], 'name', { nonEmpty: true, maxLength: 100 }) ?? (label && label !== agentName ? label : undefined);
  const id = agentName ?? label;
  if (!id) c.fail('id', 'is required when the definition is not loaded from a file');
  if (!AGENT_NAME_PATTERN.test(id)) c.fail('id', 'must not contain path separators or control characters (max 100 characters)');
  const description = c.optionalString(raw['description'], 'description', { maxLength: 2000 });

  // "provider": a name, a list of names (failover order), or objects with their own model.
  // Without one (a new project's default agent), "model" is optional too.
  const rawProvider = raw['provider'];
  const rawModels = raw['models'];
  if (rawModels !== undefined && (rawProvider !== undefined || raw['model'] !== undefined)) {
    c.fail('models', 'replaces "provider" and "model": use one or the other');
  }
  const model = rawProvider === undefined && raw['model'] === undefined ? '' : c.string(raw['model'], 'model', { nonEmpty: true, maxLength: 200 });
  const providers: ProviderChoice[] = [];
  const models: ModelChoice[] = [];
  const providerName = (v: unknown, field: string): string => {
    const n = c.string(v, field, { nonEmpty: true, maxLength: 60 });
    if (/[\x00-\x1f]/.test(n)) c.fail(field, 'must not contain control characters');
    return n.trim();
  };
  if (rawModels !== undefined) {
    // "models": [{ "provider": "Claude 1" | ["Claude 1", "Claude 2"], "model": "…" }, …]; the first is the default.
    if (!Array.isArray(rawModels) || !rawModels.length) c.fail('models', 'must be a list of at least one { "provider", "model" }');
    if (rawModels.length > 20) c.fail('models', 'lists at most 20 models');
    const seen = new Set<string>();
    rawModels.forEach((entry, i) => {
      const field = `models[${i}]`;
      const o = c.object(entry, field, ['provider', 'model']);
      const m = c.string(o['model'], `${field}.model`, { nonEmpty: true, maxLength: 200 }).trim();
      const names = Array.isArray(o['provider']) ? (o['provider'] as unknown[]) : [o['provider']];
      if (!names.length) c.fail(`${field}.provider`, 'must name at least one provider');
      if (names.length > 20) c.fail(`${field}.provider`, 'lists at most 20 providers');
      const accounts: ProviderChoice[] = [];
      names.forEach((n, j) => {
        const name = providerName(n, Array.isArray(o['provider']) ? `${field}.provider[${j}]` : `${field}.provider`);
        if (accounts.some((a) => a.provider.toLowerCase() === name.toLowerCase())) c.fail(`${field}.provider`, `names "${name}" twice`);
        accounts.push({ provider: name, model: m });
      });
      const k = `${accounts.map((a) => a.provider.toLowerCase()).join('\0')}\0\0${m}`;
      if (seen.has(k)) c.fail(field, 'duplicate entry');
      seen.add(k);
      models.push({ model: m, providers: accounts });
    });
    providers.push(...models[0]!.providers);
  } else if (Array.isArray(rawProvider)) {
    if (!rawProvider.length) c.fail('provider', 'must name at least one provider');
    if (rawProvider.length > 20) c.fail('provider', 'lists at most 20 providers');
    rawProvider.forEach((entry, i) => {
      const field = `provider[${i}]`;
      if (typeof entry === 'string') providers.push({ provider: providerName(entry, field), model });
      else {
        const o = c.object(entry, field, ['provider', 'model']);
        providers.push({ provider: providerName(o['provider'], `${field}.provider`), model: o['model'] === undefined ? model : c.string(o['model'], `${field}.model`, { nonEmpty: true, maxLength: 200 }) });
      }
    });
    const seen = new Set<string>();
    providers.forEach((p, i) => {
      const k = `${p.provider.toLowerCase()}\0${p.model}`;
      if (seen.has(k)) c.fail(`provider[${i}]`, 'duplicate entry');
      seen.add(k);
    });
  } else if (rawProvider !== undefined) {
    providers.push({ provider: providerName(rawProvider, 'provider'), model });
  }
  // The old fields are one model (the first provider's) with every provider as its failover.
  if (rawModels === undefined && providers.length) models.push({ model: providers[0]!.model, providers: [...providers] });
  const provider = providers[0]?.provider ?? '';
  const usesCompatible = providers.some((p) => p.provider === 'openai-compatible');
  let providerOptions: AgentDefinition['providerOptions'];
  if (raw['providerOptions'] !== undefined) {
    if (!usesCompatible) {
      c.fail('providerOptions', 'is only supported with provider "openai-compatible"');
    }
    const po = c.object(raw['providerOptions'], 'providerOptions', ['baseUrl', 'apiKeyEnv']);
    const baseUrl = c.string(po['baseUrl'], 'providerOptions.baseUrl', { nonEmpty: true });
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('protocol');
    } catch {
      c.fail('providerOptions.baseUrl', 'must be an http(s) URL');
    }
    const apiKeyEnv = c.string(po['apiKeyEnv'], 'providerOptions.apiKeyEnv', { nonEmpty: true });
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      c.fail('providerOptions.apiKeyEnv', 'must be an environment variable name (the key itself never goes in agent JSON)');
    }
    providerOptions = { baseUrl, apiKeyEnv };
  } else if (usesCompatible) {
    c.fail('providerOptions', 'is required for provider "openai-compatible" (baseUrl and apiKeyEnv)');
  }

  // A list is joined in order; lines like "@working-rules.txt" are filled in from the prompts folder by the loader.
  const systemPrompt = Array.isArray(raw['systemPrompt'])
    ? (c.stringArray(raw['systemPrompt'], 'systemPrompt', { nonEmptyItems: true }) ?? []).join('\n\n')
    : c.string(raw['systemPrompt'], 'systemPrompt', { nonEmpty: true, maxLength: 200_000 });
  if (!systemPrompt.trim()) c.fail('systemPrompt', 'must not be empty');

  let reasoning: ReasoningEffort | undefined;
  if (raw['reasoning'] !== undefined) {
    const r = c.string(raw['reasoning'], 'reasoning');
    if (!(REASONING_EFFORTS as readonly string[]).includes(r)) {
      c.fail('reasoning', `must be one of: ${REASONING_EFFORTS.join(', ')}`);
    }
    reasoning = r as ReasoningEffort;
  }
  const temperature = c.number(raw['temperature'], 'temperature', 0, 2);
  const maxOutputTokens = c.integer(raw['maxOutputTokens'], 'maxOutputTokens', 1, 1_000_000);

  if (raw['network'] === undefined) c.fail('network', `is required: one of ${NETWORK_LEVELS.map((l) => `"${l}"`).join(', ')} (${NETWORK_LEVELS.map((l) => `${l}: ${NETWORK_LEVEL_TEXT[l]}`).join('; ')})`);
  if (!isNetworkLevel(raw['network'])) c.fail('network', `must be one of ${NETWORK_LEVELS.map((l) => `"${l}"`).join(', ')}`);
  const network = raw['network'] as NetworkLevel;
  const folders = parseAgentFolders(raw['folders'], file);

  let agents: AgentGrant[] | undefined;
  if (raw['agents'] !== undefined) {
    agents = [];
    const entries = c.stringArray(raw['agents'], 'agents', { unique: true, nonEmptyItems: true })!;
    entries.forEach((entry, i) => {
      const grant = AGENT_GRANT_PATTERN.exec(entry);
      if (!grant) c.fail(`agents[${i}]`, 'must look like "N-name.json": another agent\'s file, and how many of it may run at once (e.g. "3-researcher.json")');
      const target = grant[2]!;
      if (target.includes('/') || target.includes('\\')) c.fail(`agents[${i}]`, 'names a file in the agents folder, without a path');
      const agent = target.replace(/\.json$/i, '');
      if (agents!.some((a) => a.agent === agent)) c.fail(`agents[${i}]`, `"${agent}" is granted twice`);
      agents!.push({ file: target, agent, max: Number(grant[1]) });
    });
  }

  let tools: AgentDefinition['tools'];
  if (raw['tools'] !== undefined) {
    const t = raw['tools'];
    if (isPlainObject(t) && (t['allow'] !== undefined || t['ask'] !== undefined)) {
      c.fail(t['allow'] !== undefined ? 'tools.allow' : 'tools.ask', 'was removed: every agent has the shell, and other agents go in "agents" ("N-name.json")');
    }
    if (isPlainObject(t) && t['defer'] !== undefined) c.fail('tools.defer', 'was removed: MCP tools are no longer in the tool list, the agent reaches them with the sfa-mcp command');
    const tt = c.object(t, 'tools', ['mcpServers', 'autoApprove']);
    let mcpServers: Array<string | McpServerGrant> | undefined;
    if (tt['mcpServers'] !== undefined) {
      if (!Array.isArray(tt['mcpServers'])) c.fail('tools.mcpServers', 'must be an array');
      const seen = new Set<string>();
      mcpServers = (tt['mcpServers'] as unknown[]).map((entry, i) => {
        const field = `tools.mcpServers[${i}]`;
        let grant: string | McpServerGrant;
        let server: string;
        if (typeof entry === 'string') {
          server = c.string(entry, field, { nonEmpty: true });
          grant = server;
        } else {
          const o = c.object(entry, field, ['server', 'tools']);
          server = c.string(o['server'], `${field}.server`, { nonEmpty: true });
          const toolList = c.stringArray(o['tools'], `${field}.tools`, { unique: true, nonEmptyItems: true });
          if (toolList !== undefined && toolList.length === 0) {
            c.fail(`${field}.tools`, 'must list at least one tool (omit the field to allow every tool on the server)');
          }
          grant = toolList ? { server, tools: toolList } : { server };
        }
        if (seen.has(server)) c.fail(field, `duplicate MCP server "${server}"`);
        seen.add(server);
        return grant;
      });
    }
    const autoApprove = c.stringArray(tt['autoApprove'], 'tools.autoApprove', { unique: true, nonEmptyItems: true });
    autoApprove?.forEach((entry, i) => {
      const field = `tools.autoApprove[${i}]`;
      if (!entry.startsWith(MCP_TOOL_PREFIX)) c.fail(field, 'lists MCP tools only ("mcp__<server>__<tool>" or "mcp__<server>__*"); shell commands never ask');
      // Server names have no "__"; tool names may.
      const rest = entry.slice(MCP_TOOL_PREFIX.length);
      const cut = rest.indexOf('__');
      const parts = cut < 0 ? [rest] : [rest.slice(0, cut), rest.slice(cut + 2)];
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        c.fail(field, 'MCP entries must look like "mcp__<server>__<tool>" or "mcp__<server>__*"');
      }
      const serverNames = (mcpServers ?? []).map((g) => (typeof g === 'string' ? g : g.server));
      if (!serverNames.includes(parts[0]!)) {
        c.fail(field, `refers to MCP server "${parts[0]}", which is not in tools.mcpServers`);
      }
    });
    tools = { mcpServers, autoApprove };
  }

  let conversation: AgentDefinition['conversation'];
  if (raw['conversation'] !== undefined) {
    const cv = c.object(raw['conversation'], 'conversation', ['access']);
    if (cv['access'] !== undefined) {
      const a = c.string(cv['access'], 'conversation.access');
      if (!['none', 'read', 'organize'].includes(a)) c.fail('conversation.access', 'must be "none", "read" or "organize"');
      conversation = { access: a as 'none' | 'read' | 'organize' };
    } else {
      conversation = {};
    }
  }

  let artifacts: AgentDefinition['artifacts'];
  if (raw['artifacts'] !== undefined) {
    const av = c.object(raw['artifacts'], 'artifacts', ['access']);
    if (av['access'] !== undefined) {
      const a = c.string(av['access'], 'artifacts.access');
      if (!['none', 'read', 'create'].includes(a)) c.fail('artifacts.access', 'must be "none", "read" or "create"');
      artifacts = { access: a as 'none' | 'read' | 'create' };
    } else {
      artifacts = {};
    }
  }

  let context: AgentDefinition['context'];
  if (raw['context'] !== undefined) {
    const cx = c.object(raw['context'], 'context', ['maxInputTokens', 'recentExchanges', 'oldMessagesPercent', 'sectionsPercent']);
    context = {
      maxInputTokens: c.integer(cx['maxInputTokens'], 'context.maxInputTokens', 2000, 10_000_000),
      recentExchanges: c.integer(cx['recentExchanges'], 'context.recentExchanges', 1, 1000),
      oldMessagesPercent: c.integer(cx['oldMessagesPercent'], 'context.oldMessagesPercent', 0, 100),
      sectionsPercent: c.integer(cx['sectionsPercent'], 'context.sectionsPercent', 0, 50),
    };
  }

  let limits: AgentDefinition['limits'];
  if (raw['limits'] !== undefined) {
    const l = c.object(raw['limits'], 'limits', [
      'maxTurns',
      'timeoutSeconds',
      'toolTimeoutSeconds',
      'shellTimeoutSeconds',
      'maxToolOutputChars',
      'viewImages',
      'tokensPerWake',
      'tokensPerDay',
      'selfWakesPerDay',
    ]);
    // "maxTurns" and "timeoutSeconds" are still accepted in older agent files, and ignored:
    // a run has no turn limit and no time limit.
    limits = {
      toolTimeoutSeconds: c.integer(l['toolTimeoutSeconds'], 'limits.toolTimeoutSeconds', 1, 24 * 3600),
      shellTimeoutSeconds: c.integer(l['shellTimeoutSeconds'], 'limits.shellTimeoutSeconds', 1, 24 * 3600),
      maxToolOutputChars: c.integer(l['maxToolOutputChars'], 'limits.maxToolOutputChars', 1000, 2_000_000),
      viewImages: c.integer(l['viewImages'], 'limits.viewImages', 1, 20),
      tokensPerWake: c.integer(l['tokensPerWake'], 'limits.tokensPerWake', 1000, 1_000_000_000),
      tokensPerDay: c.integer(l['tokensPerDay'], 'limits.tokensPerDay', 1000, 10_000_000_000),
      selfWakesPerDay: c.integer(l['selfWakesPerDay'], 'limits.selfWakesPerDay', 0, 10_000),
    };
  }

  let container: AgentDefinition['container'];
  if (raw['container'] !== undefined) {
    const ct = c.object(raw['container'], 'container', ['memoryMb', 'cpus']);
    container = {
      memoryMb: c.integer(ct['memoryMb'], 'container.memoryMb', CONTAINER_LIMITS.memoryMb.min, CONTAINER_LIMITS.memoryMb.max),
      cpus: c.number(ct['cpus'], 'container.cpus', CONTAINER_LIMITS.cpus.min, CONTAINER_LIMITS.cpus.max),
    };
  }

  let voice: AgentDefinition['voice'];
  if (raw['voice'] !== undefined) {
    const v = c.object(raw['voice'], 'voice', ['speak']);
    voice = { speak: c.boolean(v['speak'], 'voice.speak') };
  }

  return {
    id,
    ...(name ? { name } : {}),
    description,
    provider,
    providers,
    models,
    providerOptions,
    model: rawModels === undefined ? model : models[0]!.model,
    systemPrompt,
    reasoning,
    temperature,
    maxOutputTokens,
    network,
    ...(folders.length ? { folders } : {}),
    ...(agents ? { agents } : {}),
    tools,
    conversation,
    artifacts,
    context,
    limits,
    ...(container ? { container } : {}),
    ...(voice ? { voice } : {}),
  };
}

const ACCESS_RANK = { none: 0, read: 1, organize: 2 } as const;

/** Effective conversation access: explicit, else "organize" in the main conversation (depth 0) and "none" in a thread. */
export function conversationAccess(def: AgentDefinition, depth: number): 'none' | 'read' | 'organize' {
  return def.conversation?.access ?? (depth === 0 ? 'organize' : 'none');
}

export function accessRank(access: 'none' | 'read' | 'organize'): number {
  return ACCESS_RANK[access];
}

const ARTIFACT_RANK = { none: 0, read: 1, create: 2 } as const;

/** Effective artifact access: explicit, else "create" in the main conversation (depth 0) and "none" in a thread. */
export function artifactAccess(def: AgentDefinition, depth: number): 'none' | 'read' | 'create' {
  return def.artifacts?.access ?? (depth === 0 ? 'create' : 'none');
}

export function artifactAccessRank(access: 'none' | 'read' | 'create'): number {
  return ARTIFACT_RANK[access];
}

/** Normalized MCP grant list: server → allowed tool names (undefined = all). */
export function mcpGrants(def: AgentDefinition): Map<string, ReadonlySet<string> | undefined> {
  const grants = new Map<string, ReadonlySet<string> | undefined>();
  for (const g of def.tools?.mcpServers ?? []) {
    if (typeof g === 'string') grants.set(g, undefined);
    else grants.set(g.server, g.tools ? new Set(g.tools) : undefined);
  }
  return grants;
}

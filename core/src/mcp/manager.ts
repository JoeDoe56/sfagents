/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 *
 * MCP connections for one SF Agents runtime.
 *
 * Transport creation is adapted from qwen-code
 * packages/core/src/tools/mcp-client.ts `createTransport` (stdio with a
 * sanitized inherited environment, Streamable HTTP via `httpUrl`,
 * configured headers) and `isEnabled` (server-level
 * includeTools/excludeTools). OAuth, Google credentials, legacy SSE, SDK
 * control transports, prompts, resources and MCP apps are removed. The connection
 * pool (`mcp-client-manager.ts`) is replaced by this small manager:
 * lazy connect with a bounded timeout, cached discovery, reconnect on the
 * next use after a transport closes, and no automatic replay of tool calls.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { Client, extractWWWAuthenticateParams, isInputRequiredResult, StreamableHTTPClientTransport, type ElicitResult, type Transport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import fs from 'node:fs';
import type { SecretStore } from '../providers/secrets.js';
import {
  resolveServerConfig,
  transportKind,
  type McpConfigFile,
  type McpServerConfig,
  type McpTransportKind,
} from './config.js';
import { isSignedIn, StoredSignInAuth, type McpSignInTarget } from './oauth.js';
import { sanitizeChildEnv } from '../utils/child-env.js';
import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debug.js';

const debugLogger = createDebugLogger('MCP');

export const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a list is kept when the server gives no ttlMs. */
const DEFAULT_LIST_TTL_MS = 60 * 60 * 1000;

export interface McpToolInfo {
  /** Tool name as the server knows it. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** A readable name for people. */
  title?: string;
  /** The form of its structured result. */
  outputSchema?: Record<string, unknown>;
  /** A data: address. */
  icon?: string;
  /** The ui:// resource with the tool's own page (MCP Apps). */
  appUri?: string;
  /** Only for the server's app, not for agents. */
  appOnly?: true;
  /** Only for agents, not for the server's app. */
  modelOnly?: true;
}

export type McpServerStatus = 'not_connected' | 'connecting' | 'connected' | 'error' | 'closed';

export interface McpServerState {
  name: string;
  transport: McpTransportKind;
  status: McpServerStatus;
  tools: McpToolInfo[];
  error?: string;
  /** HTTP servers: the server wants a sign-in, or one is stored for it. */
  signIn?: 'needed' | 'done';
}

export interface McpCallResult {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}

/** Something a server asks the person while it handles a call (MCP elicitation): a form, or an address to open. */
export type McpQuestion =
  | { mode: 'form'; server: string; message: string; schema: { properties: Record<string, Record<string, unknown>>; required?: string[] } }
  | { mode: 'url'; server: string; message: string; url: string };

export interface McpAnswer {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, string | number | boolean | string[]>;
}

/** How far a call is, as the server reports it. */
export interface McpProgress {
  progress: number;
  total?: number;
  message?: string;
}

/** Puts a server's question to the person. */
export type McpAsk = (question: McpQuestion, signal: AbortSignal) => Promise<McpAnswer>;

/** Most times one call may come back for more input. */
const MAX_INPUT_ROUNDS = 10;
/** Pause before repeating a call whose round asked nothing (the server only wants it again). */
const EMPTY_ROUND_MS = 250;
/** How often a task is looked at: what the server suggests, within these bounds. */
const TASK_POLL_MS = { default: 2000, min: 200, max: 60_000 };
/** Failed looks in a row (a dropped connection) before a task is given up. */
const MAX_TASK_POLL_FAILURES = 5;

function questionOf(server: string, params: Record<string, unknown>): McpQuestion {
  const message = String(params['message'] ?? '');
  if (params['mode'] === 'url') {
    const url = String(params['url'] ?? '');
    if (!/^https?:\/\//i.test(url)) throw new Error(`MCP server "${server}" asked to open an address that is not http(s)`);
    return { mode: 'url', server, message, url };
  }
  const schema = (params['requestedSchema'] ?? {}) as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  return { mode: 'form', server, message, schema: { properties: schema.properties ?? {}, ...(schema.required ? { required: schema.required } : {}) } };
}

interface Connection {
  client: Client;
  /** Long calls a server answers with a task to follow. */
  tasks: TasksClientExtension;
  transport: Transport;
  closed: boolean;
  onClosed?: () => void;
  /** Calls in progress that can put a question to the person. */
  asking: Set<{ ask?: McpAsk; signal: AbortSignal }>;
}

export interface McpManagerOptions {
  /** Extra environment variable names withheld from stdio servers. */
  secretEnvNames?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Where `${keyring:NAME}` references in mcp.json are read from (entry `mcp:NAME`). */
  secrets?: SecretStore;
}

const KEYRING_REF = /\$\{keyring:((?:web:)?[A-Za-z0-9_.-]{1,80})\}/g;

/** Replaces each `${keyring:NAME}` with the secret stored as `mcp:NAME`, noting the values in `used`. Errors name the reference, never the value. */
async function expandKeyringRefs(cfg: McpServerConfig, secrets: SecretStore | undefined, used: Set<string>): Promise<McpServerConfig> {
  const expand = async (value: string, encode: (secret: string) => string = (s) => s): Promise<string> => {
    const names = [...new Set([...value.matchAll(KEYRING_REF)].map((m) => m[1]!))];
    let out = value;
    for (const name of names) {
      if (!secrets) throw new Error(`${"${keyring:" + name + "}"} needs the OS keyring, which is not available`);
      // "web:NAME" names an existing keyring entry as it is; other names are mcp:NAME.
      const secret = await secrets.get(name.startsWith('web:') ? name : `mcp:${name}`);
      if (secret === null) throw new Error(`keyring entry "${name}" is not set (add it in Settings → MCP Servers)`);
      used.add(secret);
      out = out.split("${keyring:" + name + "}").join(encode(secret));
    }
    return out;
  };
  // In an address's query a secret is one value: a "+" or "&" in it must arrive as it is.
  const expandUrl = async (url: string): Promise<string> => {
    const q = url.indexOf('?');
    return q < 0 ? expand(url) : (await expand(url.slice(0, q))) + (await expand(url.slice(q), encodeURIComponent));
  };
  const mapRecord = async (r?: Record<string, string>) =>
    r ? Object.fromEntries(await Promise.all(Object.entries(r).map(async ([k, v]) => [k, await expand(v)] as const))) : undefined;
  return {
    ...cfg,
    command: cfg.command !== undefined ? await expand(cfg.command) : undefined,
    args: cfg.args ? await Promise.all(cfg.args.map((a) => expand(a))) : undefined,
    env: await mapRecord(cfg.env),
    httpUrl: cfg.httpUrl !== undefined ? await expandUrl(cfg.httpUrl) : undefined,
    headers: await mapRecord(cfg.headers),
    ...(cfg.oauth ? { oauth: { clientId: await expand(cfg.oauth.clientId), ...(cfg.oauth.clientSecret ? { clientSecret: await expand(cfg.oauth.clientSecret) } : {}) } } : {}),
  };
}

/** Takes keyring values out of an error text (a server's address or its stderr may repeat them). */
function withoutSecrets(text: string, used: ReadonlySet<string>): string {
  let out = text;
  for (const secret of [...used].filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const form of new Set([secret, encodeURIComponent(secret)])) out = out.split(form).join('[hidden]');
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const APP_EXTENSION = 'io.modelcontextprotocol/ui';
const APP_MIME = 'text/html;profile=mcp-app';
const MAX_APP_PAGE_BYTES = 5 * 1024 * 1024;

/** A tool's page (MCP Apps), with what the server asks for it: addresses it may reach and device permissions. */
export interface McpAppPage {
  html: string;
  csp?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
}

const asObject = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** What a tool's _meta says about its app (the older flat key too). */
function appInfo(meta: Record<string, unknown> | undefined): Pick<McpToolInfo, 'appUri' | 'appOnly' | 'modelOnly'> {
  const ui = asObject(meta?.['ui']);
  const uri = ui?.['resourceUri'] ?? meta?.['ui/resourceUri'];
  const visibility = ui?.['visibility'];
  return {
    ...(typeof uri === 'string' && uri.startsWith('ui://') ? { appUri: uri } : {}),
    ...(Array.isArray(visibility) && visibility.includes('app') && !visibility.includes('model') ? { appOnly: true as const } : {}),
    ...(Array.isArray(visibility) && !visibility.includes('app') ? { modelOnly: true as const } : {}),
  };
}

const MAX_ICON_CHARS = 64 * 1024;

/** The first icon that comes with the reply itself. Ones at an address are left out: showing them would contact that site. */
export function embeddedIcon(icons: ReadonlyArray<{ src: string }> | undefined): string | undefined {
  return icons?.find((i) => i.src.length <= MAX_ICON_CHARS && /^data:image\/(png|jpeg|webp|svg\+xml)[;,]/i.test(i.src))?.src;
}

/** True when a server-level includeTools/excludeTools filter keeps the tool. */
export function isToolEnabledByServer(toolName: string, cfg: McpServerConfig): boolean {
  if (cfg.excludeTools?.includes(toolName)) return false;
  return !cfg.includeTools || cfg.includeTools.some((t) => t === toolName || t.startsWith(`${toolName}(`));
}

/** A server with its own Authorization header uses that instead of a sign-in. */
const hasOwnAuthorization = (cfg: McpServerConfig) => Object.keys(cfg.headers ?? {}).some((k) => k.toLowerCase() === 'authorization');

/** A task that is over without a result. */
class TaskEnded extends Error {}

export class McpManager {
  private readonly connections = new Map<string, Promise<Connection>>();
  private readonly errors = new Map<string, string>();
  private readonly stderrTails = new Map<string, string>();
  /** Servers whose last answer was 401 and that a sign-in may open. */
  private readonly unauthorized = new Set<string>();
  /** Servers that refused a call because the sign-in does not allow enough, and what they want. */
  private readonly moreAccess = new Map<string, NonNullable<McpSignInTarget['more']>>();
  private disposed = false;

  constructor(
    private readonly config: McpConfigFile,
    private readonly options: McpManagerOptions = {},
  ) {}

  serverNames(): string[] {
    return Object.keys(this.config.servers);
  }

  /** True once a connection to the server has been started (and not closed). */
  isStarted(name: string): boolean {
    return this.connections.has(name);
  }

  serverConfig(name: string): Readonly<McpServerConfig> | undefined {
    return this.config.servers[name];
  }

  /** An HTTP server's address and headers with everything filled in, to sign in to it. */
  async signInTarget(name: string): Promise<McpSignInTarget> {
    const raw = this.config.servers[name];
    if (!raw?.httpUrl) throw new Error(`"${name}" is not an HTTP server, so there is nothing to sign in to`);
    if (hasOwnAuthorization(raw)) throw new Error(`"${name}" has its own Authorization header; remove it to sign in instead`);
    const cfg = await expandKeyringRefs(resolveServerConfig(raw, this.options.env ?? process.env), this.options.secrets, new Set());
    const more = this.moreAccess.get(name);
    return { url: cfg.httpUrl!, ...(cfg.headers ? { headers: cfg.headers } : {}), ...(cfg.oauth ? { client: cfg.oauth } : {}), ...(more ? { more } : {}) };
  }

  private async signInState(name: string): Promise<{ signIn?: 'needed' | 'done' }> {
    const { secrets } = this.options;
    if (this.unauthorized.has(name) || this.moreAccess.has(name)) return { signIn: 'needed' };
    if (!secrets || !this.config.servers[name]?.httpUrl) return {};
    try {
      return (await isSignedIn(secrets, name, (await this.signInTarget(name)).url)) ? { signIn: 'done' } : {};
    } catch {
      return {}; // no keyring, or a value that is not set: the connection's own error says so
    }
  }

  private async createTransport(name: string, raw: McpServerConfig, used: Set<string>): Promise<Transport> {
    // The keyring comes last, so a "$" in a secret is never read as a variable.
    const cfg = await expandKeyringRefs(resolveServerConfig(raw, this.options.env ?? process.env), this.options.secrets, used);
    if (cfg.httpUrl) {
      const address = new URL(cfg.httpUrl);
      const { secrets } = this.options;
      const signIn = secrets && !hasOwnAuthorization(cfg) ? new StoredSignInAuth(secrets, name, cfg.httpUrl, cfg.headers) : undefined;
      return new StreamableHTTPClientTransport(address, {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
        ...(signIn
          ? {
              authProvider: signIn,
              fetch: async (url: string | URL, init?: RequestInit) => {
                const response = await fetch(url, init);
                // The sign-in's own requests go to other addresses.
                if (new URL(url).href === address.href) {
                  if (response.status === 401) {
                    this.unauthorized.add(name);
                    signIn.refused(response, init);
                  } else this.unauthorized.delete(name);
                  if (response.status === 403 && init?.method === 'POST') {
                    const { error, scope, resourceMetadataUrl } = extractWWWAuthenticateParams(response);
                    if (error === 'insufficient_scope') {
                      this.moreAccess.set(name, { ...(scope ? { scope } : {}), ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}) });
                      await response.body?.cancel().catch(() => undefined);
                      throw new Error('it needs more access than the sign-in allows; the person can sign in again (Settings → MCP Servers)');
                    }
                  }
                }
                return response;
              },
            }
          : {}),
      });
    }
    if (cfg.command) {
      if (cfg.cwd && !fs.existsSync(cfg.cwd)) {
        throw new Error(`configured cwd does not exist: ${cfg.cwd}`);
      }
      const inherited = sanitizeChildEnv(this.options.env ?? process.env, this.options.secretEnvNames ?? []);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries({ ...inherited, ...(cfg.env ?? {}) })) {
        if (typeof v === 'string') env[k] = v;
      }
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env,
        cwd: cfg.cwd,
        stderr: 'pipe',
      });
      // Drain stderr so a chatty server cannot block; keep a tail for errors.
      transport.stderr?.on('data', (data: Buffer) => {
        const tail = ((this.stderrTails.get(name) ?? '') + data.toString()).slice(-2000);
        this.stderrTails.set(name, tail);
        debugLogger.debug(`MCP STDERR (${name}):`, data.toString().trim());
      });
      return transport;
    }
    throw new Error('missing httpUrl (Streamable HTTP) or command (stdio)');
  }

  private async open(name: string): Promise<Connection> {
    const cfg = this.config.servers[name];
    if (!cfg) throw new Error(`Unknown MCP server "${name}"`);
    const timeoutMs = cfg.timeout ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS;
    // "auto": server/discover first (2026-07-28), then the initialize handshake for older servers. The SDK's default only does the latter.
    const tasks = new TasksClientExtension();
    const client = new Client({ name: 'sfagents', version: '0.1.0' }, { extensions: [tasks], capabilities: { elicitation: { form: {}, url: {} }, extensions: { [APP_EXTENSION]: { mimeTypes: [APP_MIME] } } }, versionNegotiation: { mode: 'auto' },
      // Lists are kept as long as the server says (ttlMs), or this long when it does not say, and read again when it reports a change.
      defaultCacheTtlMs: DEFAULT_LIST_TTL_MS,
      listChanged: {
        tools: { onChanged: (error) => debugLogger.debug(`MCP ${name}: tools changed`, error ? getErrorMessage(error) : '') },
        prompts: { onChanged: (error) => debugLogger.debug(`MCP ${name}: prompts changed`, error ? getErrorMessage(error) : '') },
        resources: { onChanged: (error) => debugLogger.debug(`MCP ${name}: resources changed`, error ? getErrorMessage(error) : '') },
      },
    });
    const asking: Connection['asking'] = new Set();
    // Servers before 2026-07-28 ask without naming the call: answered only when a single call is running, so a
    // question never reaches the wrong agent. Newer ones answer the call itself with the question (see withInput).
    client.setRequestHandler('elicitation/create', async (request): Promise<ElicitResult> => {
      const [only, ...others] = [...asking];
      if (!only?.ask || others.length) return { action: 'cancel' };
      return (await only.ask(questionOf(name, request.params as Record<string, unknown>), only.signal)) as ElicitResult;
    });
    let transport: Transport | undefined;
    const used = new Set<string>();
    try {
      transport = await this.createTransport(name, cfg, used);
      await withTimeout(client.connect(transport, { timeout: timeoutMs }), timeoutMs, `connecting to MCP server "${name}"`);
      // A server whose tools cannot be listed is not usable.
      await this.readTools(client, cfg, timeoutMs);
      const connection: Connection = { client, tasks, transport, closed: false, asking };
      client.onclose = () => {
        connection.closed = true;
        // Next use reconnects; in-flight calls fail and are never replayed.
        connection.onClosed?.();
      };
      this.errors.delete(name);
      return connection;
    } catch (error) {
      await client.close().catch(() => {});
      const tail = this.stderrTails.get(name)?.trim();
      // Secrets go before the text is shortened, so a cut never leaves part of one.
      const shownTail = tail ? withoutSecrets(tail, used).slice(-500) : '';
      const message = this.unauthorized.has(name)
        ? 'it needs you to sign in (Settings → MCP Servers), or a key in a header'
        : `${withoutSecrets(getErrorMessage(error), used)}${shownTail ? ` (server stderr: ${shownTail})` : ''}`;
      this.errors.set(name, message);
      throw new Error(`MCP server "${name}" (${transportKind(cfg)}) failed: ${message}`);
    }
  }

  /** Connects (once) and returns the server's enabled tools. */
  async getTools(name: string): Promise<McpToolInfo[]> {
    const { client } = await this.connection(name);
    const cfg = this.config.servers[name]!;
    return this.readTools(client, cfg, cfg.timeout ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS);
  }

  /** The enabled tools, from the client's cache while the list is fresh. */
  private async readTools(client: Client, cfg: McpServerConfig, timeout: number): Promise<McpToolInfo[]> {
    const { tools } = await client.listTools(undefined, { timeout });
    return tools
      .filter((t) => isToolEnabledByServer(t.name, cfg))
      .map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        annotations: t.annotations as Record<string, unknown> | undefined,
        title: t.title,
        outputSchema: t.outputSchema as Record<string, unknown> | undefined,
        icon: embeddedIcon(t.icons),
        ...appInfo(t._meta as Record<string, unknown> | undefined),
      }));
  }

  private connection(name: string): Promise<Connection> {
    if (this.disposed) return Promise.reject(new Error('MCP manager has been disposed'));
    let pending = this.connections.get(name);
    if (!pending) {
      const created = this.open(name);
      pending = created;
      this.connections.set(name, created);
      const forget = () => {
        if (this.connections.get(name) === created) this.connections.delete(name);
      };
      created.then((conn) => {
        conn.onClosed = forget;
        if (conn.closed) forget();
      }, forget);
    }
    return pending;
  }

  /**
   * Calls a tool once. Failures are reported to the caller and never retried,
   * because MCP tools may have side effects.
   */
  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    ask?: McpAsk,
    onProgress?: (p: McpProgress) => void,
    /** The server made the call a task: its id, to follow it later (followTask). */
    onTask?: (taskId: string) => void,
  ): Promise<McpCallResult> {
    const cfg = this.config.servers[server];
    const conn = await this.connection(server);
    if (conn.closed) throw new Error(`MCP server "${server}" connection is closed`);
    const options = { signal, timeout: cfg?.timeout ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS, allowInputRequired: true, ...(onProgress ? { onprogress: onProgress, resetTimeoutOnProgress: true } : {}) };
    let taskId: string | undefined;
    const result = await this.withInput(server, conn, ask, signal, async (more) => {
      const outcome = await conn.tasks.callTool({ name: tool, arguments: args, ...more } as never, options);
      if (outcome.kind === 'result') return outcome.result;
      taskId = outcome.task.taskId;
      return undefined;
    });
    if (taskId === undefined) return result as McpCallResult;
    onTask?.(taskId);
    return this.followTask(server, taskId, signal, ask, onProgress);
  }

  private leaveTasks = false;

  /** SF Agents is quitting: tasks go on at their servers and are followed again after the next start. */
  keepTasksRunning(): void {
    this.leaveTasks = true;
  }

  /** Follows a task until it ends and returns its result. Aborting cancels it, unless SF Agents is quitting. */
  async followTask(server: string, taskId: string, signal: AbortSignal, ask?: McpAsk, onProgress?: (p: McpProgress) => void): Promise<McpCallResult> {
    const answered = new Set<string>();
    let failures = 0;
    let looks = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        let wait = TASK_POLL_MS.default;
        try {
          const { tasks } = await this.connection(server);
          const task = await tasks.get(taskId, { signal });
          failures = 0;
          wait = Math.min(TASK_POLL_MS.max, Math.max(TASK_POLL_MS.min, task.pollIntervalMs ?? TASK_POLL_MS.default));
          if (task.status === 'completed') return task.result as McpCallResult;
          if (task.status === 'failed') throw new TaskEnded(task.error.message);
          if (task.status === 'cancelled') throw new TaskEnded('the server cancelled the task');
          if (task.statusMessage) onProgress?.({ progress: ++looks, message: task.statusMessage });
          if (task.status === 'input_required') {
            const open = Object.fromEntries(Object.entries(task.inputRequests).filter(([key]) => !answered.has(key)));
            if (Object.keys(open).length) {
              const responses = await this.answers(server, open, ask, signal).catch((error) => {
                throw signal.aborted ? error : new TaskEnded(getErrorMessage(error));
              });
              await tasks.update(taskId, responses as never, { signal });
              for (const key of Object.keys(open)) answered.add(key);
              continue;
            }
          }
        } catch (error) {
          if (error instanceof TaskEnded || signal.aborted || this.disposed) throw error;
          // -32602: the server does not know the task (it restarted, or the task expired).
          if ((error as { code?: unknown }).code === -32602) throw new TaskEnded('the server no longer has this task, so its result is unknown: it may or may not have taken effect');
          if (++failures >= MAX_TASK_POLL_FAILURES) throw error;
        }
        await sleep(wait, undefined, { signal });
      }
    } catch (error) {
      if (signal.aborted && !this.leaveTasks) {
        await this.connection(server)
          .then(({ tasks }) => tasks.cancel(taskId, { timeout: 5000 }))
          .catch(() => undefined);
      }
      throw error;
    }
  }

  /** The person's answers to what a server asks for, by the server's keys. */
  private async answers(server: string, requests: Record<string, unknown>, ask: McpAsk | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [key, request] of Object.entries(requests) as Array<[string, { method: string; params?: unknown }]>) {
      if (request.method !== 'elicitation/create') throw new Error(`the server asked for ${request.method}, which SF Agents does not support`);
      out[key] = ask ? await ask(questionOf(server, (request.params ?? {}) as Record<string, unknown>), signal) : { action: 'cancel' };
      signal.throwIfAborted();
    }
    return out;
  }

  /**
   * Sends a request, and again with the person's answers while the server
   * replies that it needs input (2026-07-28). Only the server's own request
   * for input repeats a call; failures are never retried.
   */
  private async withInput(server: string, conn: Connection, ask: McpAsk | undefined, signal: AbortSignal, send: (more: Record<string, unknown>) => Promise<unknown>): Promise<unknown> {
    const entry = { ...(ask ? { ask } : {}), signal };
    conn.asking.add(entry);
    try {
      let result = await send({});
      for (let round = 0; isInputRequiredResult(result); round++) {
        if (round >= MAX_INPUT_ROUNDS) throw new Error(`the server still asked for input after ${MAX_INPUT_ROUNDS} rounds`);
        const { inputRequests, requestState } = result;
        const inputResponses = await this.answers(server, inputRequests ?? {}, ask, signal);
        const answered = Object.keys(inputResponses).length > 0;
        if (!answered) await new Promise((resolve) => setTimeout(resolve, EMPTY_ROUND_MS));
        signal.throwIfAborted();
        result = await send({ ...(answered ? { inputResponses } : {}), ...(requestState !== undefined ? { requestState } : {}) });
      }
      return result;
    } finally {
      conn.asking.delete(entry);
    }
  }

  private async live(server: string): Promise<{ client: Client; timeout: number }> {
    const conn = await this.connection(server);
    if (conn.closed) throw new Error(`MCP server "${server}" connection is closed`);
    return { client: conn.client, timeout: this.config.servers[server]?.timeout ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS };
  }

  /** The server's resources and resource templates (none when it does not offer them). */
  async listResources(server: string, signal?: AbortSignal) {
    const { client, timeout } = await this.live(server);
    if (!client.getServerCapabilities()?.resources) return { resources: [], templates: [] };
    const options = { timeout, ...(signal ? { signal } : {}) };
    const { resources } = await client.listResources(undefined, options);
    const { resourceTemplates } = await client.listResourceTemplates(undefined, options);
    return { resources, templates: resourceTemplates };
  }

  async readResource(server: string, uri: string, signal?: AbortSignal) {
    const { client, timeout } = await this.live(server);
    return (await client.readResource({ uri }, { timeout, ...(signal ? { signal } : {}) })).contents;
  }

  /** Reads a tool's app page. */
  async readAppPage(server: string, uri: string, signal?: AbortSignal): Promise<McpAppPage> {
    const contents = await this.readResource(server, uri, signal);
    const page = contents.find((c) => (c.mimeType ?? '').replace(/\s+/g, '').toLowerCase() === APP_MIME);
    if (!page) throw new Error(`${uri} is not an app page (${APP_MIME})`);
    const html = 'text' in page ? page.text : Buffer.from(page.blob, 'base64').toString('utf8');
    if (Buffer.byteLength(html) > MAX_APP_PAGE_BYTES) throw new Error(`${uri} is larger than 5 MB`);
    const ui = asObject((page._meta as Record<string, unknown> | undefined)?.['ui']);
    const csp = asObject(ui?.['csp']);
    const permissions = asObject(ui?.['permissions']);
    return { html, ...(csp ? { csp } : {}), ...(permissions ? { permissions } : {}) };
  }

  /** The server's prompts (none when it does not offer them). */
  async listPrompts(server: string, signal?: AbortSignal) {
    const { client, timeout } = await this.live(server);
    if (!client.getServerCapabilities()?.prompts) return [];
    return (await client.listPrompts(undefined, { timeout, ...(signal ? { signal } : {}) })).prompts;
  }

  async getPrompt(server: string, name: string, args: Record<string, string>, signal?: AbortSignal) {
    const { client, timeout } = await this.live(server);
    return client.getPrompt({ name, arguments: args }, { timeout, ...(signal ? { signal } : {}) });
  }

  /** Suggested values for an argument of a prompt or resource template (none when the server does not offer them). */
  async complete(server: string, ref: { type: 'ref/prompt'; name: string } | { type: 'ref/resource'; uri: string }, argument: { name: string; value: string }, signal?: AbortSignal): Promise<string[]> {
    const { client, timeout } = await this.live(server);
    if (!client.getServerCapabilities()?.completions) return [];
    return (await client.complete({ ref, argument }, { timeout, ...(signal ? { signal } : {}) })).completion.values;
  }

  /** Connects to every configured server and reports its status. */
  async statusAll(): Promise<McpServerState[]> {
    return Promise.all(this.serverNames().map((name) => this.status(name)));
  }

  async status(name: string): Promise<McpServerState> {
    const cfg = this.config.servers[name]!;
    try {
      const tools = await this.getTools(name);
      return { name, transport: transportKind(cfg), status: 'connected', tools, ...(await this.signInState(name)) };
    } catch (error) {
      return { name, transport: transportKind(cfg), status: 'error', tools: [], error: this.errors.get(name) ?? getErrorMessage(error), ...(await this.signInState(name)) };
    }
  }

  /** Closes a server's connection; its next use connects again. */
  async disconnect(name: string): Promise<void> {
    this.moreAccess.delete(name);
    const pending = this.connections.get(name);
    this.connections.delete(name);
    await pending?.then((conn) => conn.client.close()).catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(
      pending.map(async (p) => {
        try {
          const conn = await p;
          await withTimeout(conn.client.close(), 3000, 'closing MCP connection');
        } catch {
          // best effort
        }
      }),
    );
  }
}

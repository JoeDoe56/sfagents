/**
 * Settings → MCP Servers and the agent sheet's tool switches: lists, tests,
 * saves and removes the servers of mcp.json, and sets which of a server's
 * tools an agent may use.
 *
 * A typed secret arrives apart from the definition, which names it as
 * `${secret:ID}`. It goes to the OS keyring under a new name each time and
 * mcp.json only holds the `${keyring:NAME}` reference. The new name makes a
 * changed key a changed definition, so the server reconnects with it while
 * calls in progress finish on the old connection.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import {
  agentsUsingMcp,
  forgetSignIn,
  getErrorMessage,
  McpManager,
  McpSignIns,
  MCP_PRESETS,
  MCP_SERVER_NAME_PATTERN,
  networkAtLeast,
  parseMcpConfig,
  setAgentMcpGrant,
  writeFileAtomic,
  type AgentNode,
  type AgentTree,
  type McpGrantForm,
  type McpServerState,
  type McpSignInTarget,
  type McpToolMode,
  type SecretStore,
} from '@sfagents/core';
import { ApiError } from './providers-api.js';

type Json = Record<string, unknown>;

export interface McpApiOptions {
  file: string;
  tree: () => AgentTree;
  status: () => Promise<McpServerState[]>;
  /** The connections in use now. */
  manager: () => McpManager;
  secrets: SecretStore;
  /** Tells the open pages that a server's state changed. */
  changed: () => void;
  /** Loads the agent files and mcp.json again. */
  reload: () => void;
  log: (line: string) => void;
}

const SECRET_REF = /\$\{secret:([^}]*)\}/g;
const KEYRING_REF = /\$\{keyring:([^}]+)\}/g;
const MAX_SECRET_CHARS = 8000;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The value with `fn` applied to every string in it. */
function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

function keyringRefs(value: unknown): Set<string> {
  const out = new Set<string>();
  mapStrings(value, (s) => {
    for (const m of s.matchAll(KEYRING_REF)) out.add(m[1]!);
    return s;
  });
  return out;
}

export class McpApi {
  private readonly signIns: McpSignIns;

  constructor(private readonly options: McpApiOptions) {
    this.signIns = new McpSignIns(options.secrets);
  }

  /** The servers with their state; for an agent, also its access and why a server is out of its reach. */
  async list(agent?: string | null) {
    const tree = this.options.tree();
    const node = agent ? tree.byId.get(agent) : undefined;
    if (agent && !node) throw new ApiError(404, `No agent named "${agent}".`);
    let raw: Json = {};
    let error = tree.mcp.error;
    try {
      raw = this.read().servers;
    } catch (e) {
      error ??= getErrorMessage(e);
    }
    const servers = (await this.options.status()).map((s) => ({
      ...s,
      definition: Object.hasOwn(raw, s.name) ? raw[s.name] : null,
      agents: agentsUsingMcp(tree, s.name),
      ...(node ? { blocked: this.blocked(node, s.name) } : {}),
    }));
    const access: { mcpServers: Array<string | { server: string; tools?: string[] }>; autoApprove: string[] } | undefined = node
      ? { mcpServers: node.definition.tools?.mcpServers ?? [], autoApprove: node.definition.tools?.autoApprove ?? [] }
      : undefined;
    return { servers, skipped: tree.mcp.skipped ?? [], presets: MCP_PRESETS, ...(access ? { access } : {}), ...(error ? { error } : {}) };
  }

  /** Why an agent may not use a server (its network level is too low), or null. */
  private blocked(node: AgentNode, server: string): string | null {
    const needed = this.options.tree().mcp.servers[server]?.network;
    const has = node.definition.network;
    return needed && !networkAtLeast(has, needed) ? `"${server}" needs network level "${needed}", but ${node.id} has "${has}".` : null;
  }

  /** `origin` is the address the person's browser uses, where a sign-in page returns to. */
  async handle(body: Json, origin = '') {
    switch (body['action'] ?? 'save') {
      case 'test':
        return this.test(body);
      case 'save':
        return this.save(body);
      case 'remove':
        return this.remove(body);
      case 'grant':
        return this.grant(body);
      case 'signin':
        return this.signIn(body, origin);
      case 'signout':
        return this.signOut(body);
      default:
        throw new ApiError(400, '"action" must be "test", "save", "remove", "grant", "signin" or "signout".');
    }
  }

  private async signIn(body: Json, origin: string) {
    const name = String(body['name'] ?? '');
    const from = new URL(origin);
    // Sign-in servers accept a return address on https, or on the computer itself.
    if (from.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(from.hostname)) {
      throw new ApiError(409, 'Signing in needs SF Agents opened over https, or on the computer it runs on (http://127.0.0.1).');
    }
    let target: McpSignInTarget | undefined;
    try {
      target = await this.options.manager().signInTarget(name);
      return { url: await this.signIns.start(name, target, `${from.origin}/mcp/callback`) };
    } catch (error) {
      // The address may hold a key.
      const text = getErrorMessage(error);
      throw new ApiError(502, target ? text.split(target.url).join(`the address of "${name}"`) : text);
    }
  }

  /** The sign-in page came back; returns the server's name. */
  async finishSignIn(params: URLSearchParams): Promise<string> {
    const name = await this.signIns.finish(params);
    await this.options.manager().disconnect(name);
    this.options.log(`web: signed in to MCP server "${name}"`);
    this.options.changed();
    return name;
  }

  private async signOut(body: Json) {
    const name = String(body['name'] ?? '');
    this.signIns.cancel(name);
    try {
      await forgetSignIn(this.options.secrets, name);
    } catch (error) {
      throw new ApiError(503, getErrorMessage(error));
    }
    await this.options.manager().disconnect(name);
    this.options.log(`web: signed out of MCP server "${name}"`);
    this.options.changed();
    return { ok: true };
  }

  /** Deletes the sign-in of a server that is gone or has another address now. */
  private async dropSignIn(name: string): Promise<void> {
    this.signIns.cancel(name);
    try {
      await forgetSignIn(this.options.secrets, name);
    } catch (error) {
      this.options.log(`web: the sign-in for MCP server "${name}" was not deleted: ${getErrorMessage(error)}`);
    }
  }

  /** mcp.json as written. A file that is not usable is an error, so it is never replaced by a save. */
  private read(): { top: Json; servers: Json } {
    if (!fs.existsSync(this.options.file)) return { top: {}, servers: {} };
    let top: unknown;
    try {
      top = JSON.parse(fs.readFileSync(this.options.file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new ApiError(409, `mcp.json is not valid JSON, so it was left as it is. Fix it first: ${getErrorMessage(error)}`);
    }
    const servers = isObject(top) ? (top['mcpServers'] ?? {}) : null;
    if (!isObject(top) || !isObject(servers)) throw new ApiError(409, 'mcp.json does not have the expected form, so it was left as it is. Fix it first.');
    return { top, servers };
  }

  private write(top: Json, servers: Json): void {
    writeFileAtomic(this.options.file, `${JSON.stringify({ ...top, mcpServers: servers }, null, 2)}\n`);
  }

  /** The name, the definition with its new secrets named, and those secrets by keyring name. */
  private definition(body: Json): { name: string; server: Json; secrets: Map<string, string> } {
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    if (!MCP_SERVER_NAME_PATTERN.test(name) || name.includes('__')) {
      throw new ApiError(400, 'A server name is 1–24 letters, digits, "-" or "_", starts with a letter or digit and has no "__".');
    }
    if (!isObject(body['server'])) throw new ApiError(400, 'Give the server\'s definition.');
    const typed = isObject(body['secrets']) ? body['secrets'] : {};
    const names = new Map<string, string>();
    const secrets = new Map<string, string>();
    const server = mapStrings(body['server'], (s) =>
      s.replace(SECRET_REF, (_m, id: string) => {
        let ref = names.get(id);
        if (!ref) {
          const value = Object.hasOwn(typed, id) ? typed[id] : undefined;
          if (typeof value !== 'string' || !value) throw new ApiError(400, `Enter the secret value for "${id}".`);
          if (value.length > MAX_SECRET_CHARS || /[\r\n\0]/.test(value)) throw new ApiError(400, `The secret value for "${id}" is too long or has a line break.`);
          ref = `${name}.${id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'secret'}.${randomBytes(4).toString('hex')}`;
          names.set(id, ref);
          secrets.set(ref, value);
        }
        return `\${keyring:${ref}}`;
      }),
    ) as Json;
    const problem = parseMcpConfig({ mcpServers: { [name]: server } }, this.options.file).skipped?.[0];
    if (problem) throw new ApiError(400, problem.error.replace(`mcpServers.${name}.`, '').replace(`mcpServers.${name} `, ''));
    return { name, server, secrets };
  }

  /** Starts the server as typed and lists its tools; nothing is saved. */
  private async test(body: Json) {
    const { name, server, secrets } = this.definition(body);
    const store = this.options.secrets;
    const overlay: SecretStore = {
      label: store.label,
      check: async () => undefined,
      get: async (key) => secrets.get(key.replace(/^mcp:/, '')) ?? store.get(key),
      // A test may refresh the stored sign-in; the new tokens must be kept, as the old ones no longer work.
      set: async (key, value) => (key.startsWith('mcp-oauth:') ? store.set(key, value) : undefined),
      delete: async () => undefined,
    };
    const manager = new McpManager(parseMcpConfig({ mcpServers: { [name]: server } }, this.options.file), { secrets: overlay });
    try {
      const { status, transport, tools, error, signIn } = await manager.status(name);
      return { ok: status === 'connected', transport, tools, ...(error ? { error } : {}), ...(signIn ? { signIn } : {}) };
    } finally {
      await manager.dispose();
    }
  }

  private async save(body: Json) {
    const { name, server, secrets } = this.definition(body);
    const taken = () => body['isNew'] === true && Object.hasOwn(this.read().servers, name);
    if (taken()) throw new ApiError(409, `A server named "${name}" already exists.`);
    this.read(); // refuses a broken file before anything goes to the keyring
    const stored: string[] = [];
    let before: unknown;
    try {
      for (const [ref, value] of secrets) {
        stored.push(ref);
        try {
          await this.options.secrets.set(`mcp:${ref}`, value);
        } catch (error) {
          throw new ApiError(503, getErrorMessage(error));
        }
      }
      // Read again: the file may have changed while the keyring was written.
      if (taken()) throw new ApiError(409, `A server named "${name}" already exists.`);
      const { top, servers } = this.read();
      before = Object.hasOwn(servers, name) ? servers[name] : undefined;
      this.write(top, { ...servers, [name]: server });
    } catch (error) {
      await this.forget(stored);
      throw error;
    }
    this.options.log(`web: saved MCP server "${name}"`);
    this.options.reload();
    await this.forgetUnused(name, before);
    if (isObject(before) && (before['httpUrl'] !== server['httpUrl'] || JSON.stringify(before['oauth']) !== JSON.stringify(server['oauth']))) await this.dropSignIn(name);
    return { ok: true };
  }

  private async remove(body: Json) {
    const name = typeof body['name'] === 'string' ? body['name'] : '';
    if (!Object.hasOwn(this.read().servers, name)) throw new ApiError(404, `No MCP server named "${name}".`);
    const tree = this.options.tree();
    const agents = agentsUsingMcp(tree, name);
    // An agent the person was not told about (attached since the list was read) stops the removal.
    const told = Array.isArray(body['agents']) ? body['agents'].map(String) : [];
    const untold = agents.filter((a) => !told.includes(a));
    if (untold.length) throw new ApiError(409, `"${name}" is used by ${untold.join(', ')}. Confirm that it should be removed from them too.`);
    // Agents first: one that names a server mcp.json does not have would not load.
    for (const agent of agents) setAgentMcpGrant(tree, agent, name, null);
    const { top, servers } = this.read();
    const { [name]: before, ...rest } = servers;
    this.write(top, rest);
    this.options.log(`web: removed MCP server "${name}"${agents.length ? ` (also from ${agents.join(', ')})` : ''}`);
    this.options.reload();
    await this.forgetUnused(name, before);
    await this.dropSignIn(name);
    return { ok: true, agents };
  }

  /** Attaches a server to an agent with its tools Off or On, or detaches it. ("ask" from an older page means On.) */
  private grant(body: Json) {
    const agent = String(body['agent'] ?? '');
    const server = String(body['server'] ?? '');
    const tree = this.options.tree();
    const node = tree.byId.get(agent);
    if (!node) throw new ApiError(404, `No agent named "${agent}".`);
    const mode = (v: unknown): McpToolMode => {
      if (v !== 'off' && v !== 'ask' && v !== 'on') throw new ApiError(400, 'A tool is "off" or "on".');
      return v === 'off' ? 'off' : 'on';
    };
    let grant: McpGrantForm | null;
    if (isObject(body['tools'])) grant = { tools: Object.fromEntries(Object.entries(body['tools']).map(([t, v]) => [t, mode(v)])) };
    else {
      const all = mode(body['all']);
      grant = all === 'off' ? null : { all: 'on' };
    }
    if (grant) {
      const cfg = Object.hasOwn(tree.mcp.servers, server) ? tree.mcp.servers[server] : undefined;
      if (!cfg) throw new ApiError(404, `No MCP server named "${server}".`);
      const blocked = this.blocked(node, server);
      if (blocked) throw new ApiError(409, blocked);
    }
    try {
      setAgentMcpGrant(tree, agent, server, grant);
    } catch (error) {
      throw new ApiError(400, getErrorMessage(error));
    }
    this.options.reload();
    return { ok: true, tools: this.options.tree().byId.get(agent)?.definition.tools ?? {} };
  }

  /** Deletes this server's own secrets that mcp.json no longer names. Shared entries (web:…, hand-named ones) stay. */
  private async forgetUnused(name: string, before: unknown): Promise<void> {
    const still = keyringRefs(this.read().servers);
    await this.forget([...keyringRefs(before)].filter((ref) => ref.startsWith(`${name}.`) && !still.has(ref)));
  }

  private async forget(refs: readonly string[]): Promise<void> {
    for (const ref of refs) {
      try {
        await this.options.secrets.delete(`mcp:${ref}`);
      } catch (error) {
        this.options.log(`web: the keyring entry mcp:${ref} was not deleted: ${getErrorMessage(error)}`);
      }
    }
  }
}

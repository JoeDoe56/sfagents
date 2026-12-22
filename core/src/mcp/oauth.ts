/**
 * Signing in to MCP servers over HTTP (OAuth 2.1 with PKCE, done by the MCP
 * SDK). What a sign-in yields is one keyring entry per server, `mcp-oauth:NAME`,
 * used only for the address it was made for. A sign-in in progress is kept in
 * memory and stored once it has worked, so an abandoned one changes nothing.
 */

import { randomBytes } from 'node:crypto';
import {
  auth,
  Client,
  computeScopeUnion,
  extractWWWAuthenticateParams,
  StreamableHTTPClientTransport,
  type AuthProvider,
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { SecretStore } from '../providers/secrets.js';

const SIGN_IN_MS = 15 * 60_000;
const CONNECT_MS = 30_000;

/** A server to sign in to. */
export interface McpSignInTarget {
  url: string;
  headers?: Record<string, string>;
  /** An app registered beforehand (mcp.json `oauth`). */
  client?: { clientId: string; clientSecret?: string };
  /** The server wants more access than the stored sign-in has. */
  more?: { scope?: string; resourceMetadataUrl?: URL };
}

interface SignInData {
  /** The server address the sign-in is for. */
  url: string;
  /** Where the sign-in page returned to; the client is registered with it. */
  redirectUrl: string;
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  /** What the sign-in allows. */
  scope?: string;
  discovery?: OAuthDiscoveryState;
}

const entryOf = (server: string) => `mcp-oauth:${server}`;

const queues = new Map<string, Promise<unknown>>();

/** Runs changes to one server's sign-in one after the other. */
function inTurn<T>(server: string, run: () => Promise<T>): Promise<T> {
  const result = (queues.get(server) ?? Promise.resolve()).then(run);
  const settled = result.catch(() => undefined).then(() => {
    if (queues.get(server) === settled) queues.delete(server);
  });
  queues.set(server, settled);
  return result;
}

/** A fetch that adds a server's own headers (they may hold keys) to requests to its origin only, not to its sign-in server. */
function fetchWithOwnHeaders(address: string, own: Record<string, string> | undefined) {
  const { origin } = new URL(address);
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    if (!own || new URL(url).origin !== origin) return fetch(url, init);
    const headers = new Headers(own);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    return fetch(url, { ...init, headers });
  };
}

async function readSignIn(secrets: SecretStore, server: string, url: string): Promise<SignInData | undefined> {
  const raw = await secrets.get(entryOf(server));
  if (!raw) return undefined;
  try {
    const data = JSON.parse(raw) as SignInData;
    return data.url === url ? data : undefined;
  } catch {
    return undefined;
  }
}

export async function isSignedIn(secrets: SecretStore, server: string, url: string): Promise<boolean> {
  return !!(await readSignIn(secrets, server, url))?.tokens;
}

export async function forgetSignIn(secrets: SecretStore, server: string): Promise<void> {
  await inTurn(server, () => secrets.delete(entryOf(server)));
}

/** Credentials go only to the authorization server that issued them. */
function ofIssuer<T extends { issuer?: string }>(value: T | undefined, ctx?: OAuthClientInformationContext): T | undefined {
  return value && ctx && value.issuer && value.issuer !== ctx.issuer ? undefined : value;
}

function metadata(redirectUrl: string): OAuthClientMetadata {
  return { client_name: 'SF Agents', redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' };
}

/**
 * Authorizes a connection with the stored sign-in. Refresh tokens often work
 * only once, so calls refused at the same time share one refresh.
 */
export class StoredSignInAuth implements AuthProvider {
  private readonly sent = new WeakMap<Response, string | null>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly server: string,
    private readonly url: string,
    private readonly headers?: Record<string, string>,
  ) {}

  /** Notes which Authorization header a refused request was sent with. */
  refused(response: Response, init?: RequestInit): void {
    this.sent.set(response, new Headers(init?.headers).get('authorization'));
  }

  async token(): Promise<string | undefined> {
    return (await readSignIn(this.secrets, this.server, this.url))?.tokens?.access_token;
  }

  async onUnauthorized({ response, serverUrl }: { response: Response; serverUrl: URL }): Promise<void> {
    await inTurn(this.server, async () => {
      const current = await this.token();
      const sent = this.sent.get(response);
      // Refreshed since that request was sent: it only has to be sent again.
      if (current && sent !== undefined && sent !== `Bearer ${current}`) return;
      const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
      await auth(new StoredSignIn(this.secrets, this.server, this.url), {
        serverUrl,
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        ...(scope ? { scope } : {}),
        fetchFn: fetchWithOwnHeaders(this.url, this.headers),
      });
    });
  }
}

/**
 * The stored sign-in during one refresh. It never registers a client or opens
 * a page; without usable tokens the connection fails and Settings offers to
 * sign in.
 */
class StoredSignIn implements OAuthClientProvider {
  /** The SDK's own messages would go to the console, over the terminal app. */
  readonly sdkLogger = {};
  private redirect = 'http://127.0.0.1/mcp/callback';
  /** The refresh token last handed out. */
  private tried: string | undefined;

  constructor(
    private readonly secrets: SecretStore,
    private readonly server: string,
    private readonly url: string,
  ) {}

  get redirectUrl(): string {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return metadata(this.redirect);
  }
  private async read(): Promise<SignInData | undefined> {
    const data = await readSignIn(this.secrets, this.server, this.url);
    if (data) this.redirect = data.redirectUrl;
    return data;
  }
  private async change(edit: (data: SignInData) => void): Promise<void> {
    const data = await this.read();
    if (!data) return; // signed out meanwhile
    edit(data);
    await this.secrets.set(entryOf(this.server), JSON.stringify(data));
  }
  async clientInformation(ctx?: OAuthClientInformationContext) {
    return ofIssuer((await this.read())?.client, ctx);
  }
  async tokens(ctx?: OAuthClientInformationContext) {
    const tokens = ofIssuer((await this.read())?.tokens, ctx);
    this.tried = tokens?.refresh_token;
    return tokens;
  }
  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    await this.change((d) => (d.tokens = tokens));
  }
  async discoveryState() {
    return (await this.read())?.discovery;
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if (scope === 'verifier') return;
    await this.change((d) => {
      // Another SF Agents process may have refreshed them meanwhile: those stay, and are tried next.
      if ((scope === 'all' || scope === 'tokens') && d.tokens?.refresh_token === this.tried) delete d.tokens;
      if (scope === 'all' || scope === 'client') delete d.client;
      if (scope === 'all' || scope === 'discovery') delete d.discovery;
    });
  }
  redirectToAuthorization(): never {
    throw new Error('sign-in needed');
  }
  saveCodeVerifier(): void {}
  codeVerifier(): never {
    throw new Error('sign-in needed');
  }
}

/** One sign-in in progress. */
class SignInFlow implements OAuthClientProvider {
  readonly sdkLogger = {};
  readonly id = randomBytes(32).toString('base64url');
  page: URL | undefined;
  private verifier = '';

  constructor(
    readonly server: string,
    readonly data: SignInData,
    readonly clientMetadataUrl?: string,
  ) {}

  get redirectUrl(): string {
    return this.data.redirectUrl;
  }
  get clientMetadata(): OAuthClientMetadata {
    return metadata(this.data.redirectUrl);
  }
  state(): string {
    return this.id;
  }
  clientInformation(ctx?: OAuthClientInformationContext) {
    return ofIssuer(this.data.client, ctx);
  }
  saveClientInformation(client: StoredOAuthClientInformation): void {
    this.data.client = client;
  }
  tokens(ctx?: OAuthClientInformationContext) {
    return ofIssuer(this.data.tokens, ctx);
  }
  saveTokens(tokens: StoredOAuthTokens): void {
    this.data.tokens = tokens;
  }
  redirectToAuthorization(url: URL): void {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('the sign-in page is not an http(s) address');
    this.page = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    return this.verifier;
  }
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.data.discovery = state;
  }
  discoveryState() {
    return this.data.discovery;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'tokens') delete this.data.tokens;
    if (scope === 'all' || scope === 'client') delete this.data.client;
    if (scope === 'all' || scope === 'discovery') delete this.data.discovery;
  }
}

/** The sign-ins in progress, by the one-time `state` their page returns with. */
export class McpSignIns {
  private readonly flows = new Map<string, { flow: SignInFlow; timer: NodeJS.Timeout }>();

  constructor(
    private readonly secrets: SecretStore,
    /** Public https address of a client metadata document; without one the client registers itself. */
    private readonly clientMetadataUrl?: string,
  ) {}

  /** Starts signing in to a server; returns the page to open. */
  async start(server: string, target: McpSignInTarget, redirectUrl: string): Promise<string> {
    await this.secrets.check();
    const before = await readSignIn(this.secrets, server, target.url);
    // A registered client is used again only with the return address it was registered with.
    const client: StoredOAuthClientInformation | undefined = target.client
      ? { client_id: target.client.clientId, ...(target.client.clientSecret ? { client_secret: target.client.clientSecret } : {}) }
      : before?.redirectUrl === redirectUrl
        ? before.client
        : undefined;
    // Asking for more keeps what was allowed before.
    const scope = target.more ? computeScopeUnion(before?.scope, before?.tokens?.scope, target.more.scope) : undefined;
    const flow = new SignInFlow(server, { url: target.url, redirectUrl, ...(client ? { client } : {}) }, this.clientMetadataUrl);
    // Connecting lets the server say which sign-in and scope it wants.
    const connecting = new Client({ name: 'sfagents', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
    const fetchFn = fetchWithOwnHeaders(target.url, target.headers);
    let failure: unknown;
    try {
      if (!target.more) await connecting.connect(new StreamableHTTPClientTransport(new URL(target.url), { authProvider: flow, fetch: fetchFn }), { timeout: CONNECT_MS });
    } catch (error) {
      failure = error;
    } finally {
      await connecting.close().catch(() => {});
    }
    // Some servers connect without a sign-in and only want one for their tools.
    if (!flow.page && !failure) {
      await auth(flow, { serverUrl: target.url, fetchFn, ...(scope ? { scope } : {}), ...(target.more?.resourceMetadataUrl ? { resourceMetadataUrl: target.more.resourceMetadataUrl } : {}) });
    }
    if (!flow.page) throw failure ?? new Error('the server gave no sign-in page');
    for (const [id, f] of this.flows) if (f.flow.server === server) this.drop(id);
    const timer = setTimeout(() => this.drop(flow.id), SIGN_IN_MS);
    timer.unref();
    this.flows.set(flow.id, { flow, timer });
    return flow.page.href;
  }

  /** Finishes the sign-in whose page returned with these parameters; returns the server's name. */
  async finish(params: URLSearchParams): Promise<string> {
    const id = params.get('state') ?? '';
    const flow = this.flows.get(id)?.flow;
    if (!flow) throw new Error('This sign-in is not known or has expired. Start it again in Settings.');
    this.drop(id); // a state works once
    await new StreamableHTTPClientTransport(new URL(flow.data.url), { authProvider: flow }).finishAuth(params);
    if (!flow.data.tokens) throw new Error('the server gave no access');
    // A server that names no scope allowed what was asked for.
    const scope = (flow.data.tokens as StoredOAuthTokens).scope ?? flow.page?.searchParams.get('scope');
    if (scope) flow.data.scope = scope;
    await inTurn(flow.server, () => this.secrets.set(entryOf(flow.server), JSON.stringify(flow.data)));
    return flow.server;
  }

  /** Ends a server's sign-in in progress (it was removed or signed out). */
  cancel(server: string): void {
    for (const [id, f] of this.flows) if (f.flow.server === server) this.drop(id);
  }

  private drop(id: string): void {
    clearTimeout(this.flows.get(id)?.timer);
    this.flows.delete(id);
  }
}

/**
 * Search (phase 4): lexical (SQLite FTS5, BM25) and semantic (embeddinggemma-2
 * vectors in sqlite-vec) over every thread a reader may see, merged with
 * reciprocal rank fusion. The message tool, `sfa-msg search`, the web
 * search sheet and `sfagents conversation search` all call `searchThreads`,
 * so they get the same results.
 *
 * Without the database (in-memory and incognito chats) it falls back to the
 * scan in sections.ts; incognito is never indexed because it never reaches
 * the database.
 */

import type { ConversationService } from './service.js';
import type { MessageRecord } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ConversationState } from './state.js';
import type { ConversationDatabase, IndexHit } from './sqlite-store.js';
import { excerptAround, ownerOfToolResult, searchConversation, sectionScope, SectionOperationError, UNASSIGNED, MAX_QUERY_CHARS, type SearchHit, type SearchResult } from './sections.js';
import { sfagentsHome } from '../settings/home.js';
import { getErrorMessage } from '../utils/errors.js';

/** The model and how its inputs are written (see the model card's task prefixes). */
export const EMBEDDING_MODEL = 'onnx-community/embeddinggemma-2-ONNX';
const QUERY_PREFIX = 'task: search result | query: ';
const DOC_PREFIX = 'title: none | text: ';
/** Characters of a message that are embedded (about 2k tokens; the model takes 8k). */
const DOC_CHARS = 8000;
const RRF_K = 60;
/** Cosine distance past which a vector hit is noise (see searchThreads). */
export const SEMANTIC_MAX_DISTANCE = 0.3;

export type SearchKind = 'message' | 'tool' | 'artifact';
export const SEARCH_KINDS: readonly SearchKind[] = ['message', 'tool', 'artifact'];

/** A date (2026-12-20) or time for `from` and `to`, as stored times are compared. Throws a readable error. */
export function searchDate(value: string): string {
  const v = value.trim();
  if (!/^\d{4}-\d{2}(-\d{2}(T.+)?)?$/.test(v) || Number.isNaN(Date.parse(v))) throw new SectionOperationError(`"${value}" is not a date: use 2026-12-20 or 2026-12-20T14:00.`);
  return v.includes('T') ? new Date(v).toISOString() : v;
}

function inTime(time: string, o: Pick<SearchOptions, 'from' | 'to'>): boolean {
  return !(o.from && time < o.from) && !(o.to && time.slice(0, o.to.length) > o.to);
}

/** The filters on one message. In the conversation with the person, their messages are by "user", not by the agent they wrote to. */
function accepts(o: SearchOptions, thread: SearchThread, m: MessageRecord): boolean {
  if (o.kinds && !o.kinds.includes(m.role === 'tool' ? 'tool' : 'message')) return false;
  if (m.role === 'user' && m.event) return false;
  const author = m.role === 'user' && thread.label === 'user' ? 'user' : m.agent;
  return (!o.agent || author === o.agent) && inTime(m.time, o);
}

export interface ArtifactHit {
  id: string;
  title: string;
  type: string;
  time: string;
  agent?: string;
  excerpt: string;
}

const MAX_ARTIFACT_BYTES = 2_000_000;

/** Artifacts whose title and text hold every word, newest first. Threads between agents are not listed as artifacts. */
export function searchArtifacts(service: Pick<ConversationService, 'state' | 'artifacts' | 'artifactFile' | 'artifactContent'>, query: string, o: Pick<SearchOptions, 'section' | 'agent' | 'from' | 'to'> = {}, limit = 30): ArtifactHit[] {
  const needles = words(query);
  const { state } = service;
  const scope = o.section ? sectionScope(state, o.section) : undefined;
  const out: ArtifactHit[] = [];
  for (const a of service.artifacts()) {
    if (a.type === 'agent_transcript') continue;
    const record = state.artifactById.get(a.id);
    const run = record?.run ? state.runs.get(record.run) : undefined;
    const agent = run?.start?.agent;
    const time = state.artifactViews.get(a.id)?.updatedTime ?? record?.time ?? '';
    if ((o.agent && agent !== o.agent) || !inTime(time, o)) continue;
    if (scope) {
      const message = record?.message ?? run?.requested.get(record?.callId ?? '')?.messageId;
      if (!scope.has((message && state.sectionOf(message)) || UNASSIGNED)) continue;
    }
    let text = '';
    // An MCP app's file holds its page's code: only its title counts.
    if (a.type !== 'app' && a.type !== 'image' && a.type !== 'mcp_app') {
      try {
        const file = service.artifactFile(a.id);
        if (!file || fs.statSync(file).size < MAX_ARTIFACT_BYTES) text = service.artifactContent(a.id).data.toString('utf8');
      } catch {
        // missing, a folder: the title still counts
      }
    }
    const lower = text.toLowerCase();
    const title = a.title.toLowerCase();
    if (!needles.every((w) => title.includes(w) || lower.includes(w))) continue;
    const at = needles.map((w) => lower.indexOf(w)).filter((i) => i >= 0).sort((x, y) => x - y)[0];
    const excerpt = at === undefined ? '' : `${at > 60 ? '…' : ''}${text.slice(Math.max(0, at - 60), at + 140).replace(/\s+/g, ' ').trim()}…`;
    out.push({ id: a.id, title: a.title, type: a.type, time, ...(agent ? { agent } : {}), excerpt });
  }
  return out.sort((x, y) => y.time.localeCompare(x.time)).slice(0, limit);
}

/** A thread the reader may search, with its state (to check sections, modes and owners). */
export interface SearchThread {
  /** The database thread id ("main", "agent/x", "a--b"). */
  id: string;
  /** How the reader names it ("user", "B#1"); shown on hits. */
  label: string;
  state: ConversationState;
}

export interface SearchOptions {
  section?: string;
  agent?: string;
  /** ISO dates (inclusive). */
  from?: string;
  to?: string;
  kinds?: readonly SearchKind[];
  page?: number;
  pageSize?: number;
  signal?: AbortSignal;
}

export interface ThreadSearchHit extends SearchHit {
  thread: string;
  threadLabel: string;
  /** Which lists found it. */
  via: Array<'words' | 'meaning'>;
}

export interface ThreadSearchResult extends Omit<SearchResult, 'hits'> {
  hits: ThreadSearchHit[];
  /** Semantic search took part (the model was ready). */
  semantic: boolean;
}

interface Extractor {
  (texts: string[], options: { pooling: 'mean'; normalize: boolean }): Promise<{ tolist(): number[][] }>;
}

/**
 * The local embedding model, loaded on first use (and downloaded into the SF
 * Agents folder the first time, about 175 MB). If transformers.js is not
 * installed or the model fails to load, `ready` stays false and search is
 * lexical only.
 */
export class Embedder {
  private loading: Promise<Extractor | undefined> | undefined;
  private failed: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: { cacheDir?: string; log?: (line: string) => void; model?: string } = {}) {}

  get error(): string | undefined {
    return this.failed;
  }

  private load(): Promise<Extractor | undefined> {
    this.loading ??= (async () => {
      try {
        // A file URL, not a path: import() of a bare Windows path (C:\...) fails.
        const require = createRequire(import.meta.url);
        const tf = (await import(pathToFileURL(require.resolve('@huggingface/transformers')).href)) as {
          pipeline(task: string, model: string, options: Record<string, unknown>): Promise<Extractor>;
          env: { cacheDir: string; allowLocalModels: boolean };
        };
        tf.env.cacheDir = this.options.cacheDir ?? path.join(sfagentsHome(), 'models');
        const started = Date.now();
        const ex = await tf.pipeline('feature-extraction', this.options.model ?? EMBEDDING_MODEL, { device: 'cpu', dtype: 'q4' });
        this.options.log?.(`search: embedding model ready in ${Date.now() - started} ms`);
        return ex;
      } catch (error) {
        this.failed = getErrorMessage(error);
        this.options.log?.(`search: the embedding model is not available (${this.failed}); search is lexical only`);
        return undefined;
      }
    })();
    return this.loading;
  }

  /** Starts loading in the background. */
  warm(): void {
    void this.load();
  }

  private async run(texts: string[]): Promise<Float32Array[] | undefined> {
    const ex = await this.load();
    if (!ex || !texts.length) return ex ? [] : undefined;
    // One inference at a time: the indexer and a query never compete for the CPU threads.
    const job = this.queue.then(() => ex(texts, { pooling: 'mean', normalize: true }));
    this.queue = job.catch(() => undefined);
    const out = await job;
    return out.tolist().map((v) => Float32Array.from(v));
  }

  async embedQuery(query: string): Promise<Float32Array | undefined> {
    return (await this.run([QUERY_PREFIX + query]))?.[0];
  }

  async embedDocuments(texts: readonly string[]): Promise<Float32Array[] | undefined> {
    return this.run(texts.map((t) => DOC_PREFIX + t.slice(0, DOC_CHARS)));
  }
}

/**
 * Embeds new and imported messages in the background, a few at a time, so
 * writing a message never waits for the model.
 */
export class SearchIndexer {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;

  constructor(
    private readonly db: ConversationDatabase,
    private readonly embedder: Embedder,
    private readonly options: { batch?: number; delayMs?: number; log?: (line: string) => void } = {},
  ) {
    if (!db.vectors) return;
    db.onMessage = () => this.kick();
    this.kick();
  }

  kick(): void {
    if (this.stopped || this.timer || this.running || !this.db.vectors) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.options.delayMs ?? 500);
    this.timer.unref?.();
  }

  /** Embeds everything pending; resolves when nothing is left (or the model is unavailable). */
  async drain(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      let after = 0;
      for (;;) {
        if (this.stopped) return;
        const rows = this.db.pendingEmbeddings(this.options.batch ?? 8, after);
        if (!rows.length) return;
        after = rows[rows.length - 1]!.rowid;
        const vectors = await this.embedder.embedDocuments(rows.map((r) => r.content));
        if (!vectors || this.stopped) return;
        this.db.putEmbeddings(rows.map((r, i) => ({ rowid: r.rowid, thread: r.thread, vector: vectors[i]! })));
        await new Promise((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      this.options.log?.(`search: embedding stopped: ${getErrorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.db.onMessage) this.db.onMessage = undefined;
  }
}

function words(query: string): string[] {
  const q = query.trim();
  if (!q) throw new SectionOperationError('The query must not be empty');
  if (q.length > MAX_QUERY_CHARS) throw new SectionOperationError(`Queries are limited to ${MAX_QUERY_CHARS} characters`);
  return [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))];
}

/**
 * Searches `threads` for `query`. With the database: FTS5 and (when the
 * embedder is ready) vectors, merged by reciprocal rank fusion. Without it:
 * the scan of the first thread's state.
 */
export async function searchThreads(
  threads: readonly SearchThread[],
  query: string,
  options: SearchOptions & { database?: ConversationDatabase; embedder?: Embedder } = {},
): Promise<ThreadSearchResult> {
  const needles = words(query);
  const pageSize = Math.max(1, Math.min(options.pageSize ?? 8, 50));
  const db = options.database;
  if (options.section && threads.length !== 1) throw new SectionOperationError('"section" narrows one thread: give the thread too');
  if (!db) {
    const t = threads[0];
    if (!t) return { hits: [], total: 0, page: 1, pages: 1, scannedMessages: 0, truncatedScan: false, semantic: false };
    const r = searchConversation(t.state, query, { accept: (m) => accepts(options, t, m), section: options.section, page: options.page, pageSize, signal: options.signal });
    return { ...r, hits: r.hits.map((h) => ({ ...h, thread: t.id, threadLabel: t.label, via: ['words'] })), semantic: false };
  }

  const byId = new Map(threads.map((t) => [t.id, t]));
  const ids = [...byId.keys()];
  const lexical = db.lexicalSearch(query, ids);
  let semantic: IndexHit[] = [];
  let usedVectors = false;
  if (db.vectors && options.embedder) {
    const v = await options.embedder.embedQuery(query.trim());
    if (options.signal?.aborted) throw new SectionOperationError('Search cancelled');
    if (v) {
      usedVectors = true;
      // Only close vectors count. Measured with embeddinggemma-2 (q4): related messages sit at 0.20-0.30 cosine distance, unrelated ones from about 0.31 up.
      semantic = db.vectorSearch(v, ids, options.agent || options.from || options.to || options.kinds || options.section ? 400 : 50).filter((h) => h.score <= SEMANTIC_MAX_DISTANCE);
    }
  }

  const scope = options.section ? sectionScope(threads[0]!.state, options.section) : undefined;
  const fused = new Map<string, { score: number; hit: IndexHit; via: Set<'words' | 'meaning'> }>();
  const add = (list: IndexHit[], via: 'words' | 'meaning') => {
    let rank = 0;
    for (const h of list) {
      const key = `${h.thread}\u0000${h.id}`;
      const e = fused.get(key) ?? { score: 0, hit: h, via: new Set() };
      e.score += 1 / (RRF_K + ++rank);
      e.via.add(via);
      fused.set(key, e);
    }
  };
  add(lexical, 'words');
  add(semantic, 'meaning');

  const hits: ThreadSearchHit[] = [];
  for (const { score, hit, via } of [...fused.values()].sort((a, b) => b.score - a.score)) {
    const t = byId.get(hit.thread);
    const m = t?.state.messageById.get(hit.id) ?? t?.state.sentAsMessage(hit.id);
    if (!t || !m) continue;
    const state = t.state;
    if (!accepts(options, t, m)) continue;
    const owner = m.role === 'tool' ? ownerOfToolResult(state, m) : m;
    // What was said in a temporary mode is not part of the thread (unless merged), except in the mode that is on now.
    if (owner && !state.countsAsMain(owner) && owner.mode !== state.activeMode?.id) continue;
    const section = owner ? state.sectionOf(owner.id) : undefined;
    if (scope && !(section ? scope.has(section) : scope.has(UNASSIGNED))) continue;
    const lower = m.content.toLowerCase();
    let matches = 0;
    for (const n of needles) matches += lower.split(n).length - 1;
    hits.push({
      thread: t.id,
      threadLabel: t.label,
      via: [...via],
      messageId: m.id,
      role: m.role === 'tool' ? `tool:${m.tool}` : m.role,
      agent: m.agent,
      section,
      sectionTitle: section ? state.sections.get(section)?.title : undefined,
      seq: m.seq,
      time: m.time,
      matches,
      excerpt: excerptAround(m.content, needles),
    });
    void score;
  }
  const pages = Math.max(1, Math.ceil(hits.length / pageSize));
  const page = Math.max(1, Math.min(options.page ?? 1, pages));
  return { hits: hits.slice((page - 1) * pageSize, page * pageSize), total: hits.length, page, pages, scannedMessages: fused.size, truncatedScan: false, semantic: usedVectors };
}

export function formatThreadSearch(query: string, r: ThreadSearchResult, multipleThreads: boolean): string {
  if (r.total === 0) return `No messages match "${query}".`;
  const lines = r.hits.map((h) => {
    const where = `${multipleThreads ? `thread ${h.threadLabel}, ` : ''}${h.sectionTitle ? `[${h.section}] ${h.sectionTitle}` : 'unassigned'}`;
    const how = h.via.includes('words') ? `${h.matches} match(es)${h.via.includes('meaning') ? ', similar meaning' : ''}` : 'similar meaning';
    return `- [${h.messageId}] ${h.role} in ${where} · ${h.time.slice(0, 16).replace('T', ' ')} · ${how}\n  ${h.excerpt}`;
  });
  return [
    `${r.total} message(s) match "${query}" (page ${r.page}/${r.pages}${r.semantic ? ', words and meaning' : ', words only'}):`,
    ...lines,
    ...(r.page < r.pages ? [`… more on page ${r.page + 1}.`] : []),
    'Use sections fetch to read a section in full.',
  ].join('\n');
}

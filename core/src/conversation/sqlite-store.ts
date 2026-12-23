/**
 * The SQLite conversation database (phase 1 of the storage plan): every
 * thread (the person ↔ an agent, agent ↔ agent, transcripts) lives in one
 * database file in WAL mode. The `events` table is the source of truth, one
 * row per record of docs/CONVERSATION-FORMAT.md, tagged with its thread and
 * still append-only. `threads` and `messages` are derived and written in the
 * same transaction, so listing threads or finding a message by id is a
 * single query. Message ids are global: one id names exactly one message.
 *
 * `SqliteConversationStore` implements the same ConversationStore interface
 * as the Markdown store, so the rest of SF Agents is unchanged: every append
 * is validated against the reconstructed state before the transaction runs.
 */

import { randomBytes } from 'node:crypto';
import type { WaitRow } from '../schedule/waits.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ConversationState, SemanticError } from './state.js';
import { ConversationStorageError, InvalidOperationError, newId, type ConversationStore, type HeaderInfo } from './store.js';
import { FORMAT_VERSION, type ConversationRecord, type MessageRecord, type NewRecord } from './types.js';
import { getErrorMessage } from '../utils/errors.js';

/** The parts of node:sqlite used here (its typings are newer than this project's @types/node). */
interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
  readonly isTransaction: boolean;
}

const SCHEMA_VERSION = 2;

/** Dimensions of the stored message vectors (embeddinggemma-2's native size). */
export const VECTOR_DIMS = 768;

/** A scheduled task as stored. Times are epoch milliseconds (UTC). */
export interface ScheduleRow {
  id: string;
  agent: string;
  cron: string;
  kind: 'note' | 'script';
  body: string;
  paused: boolean;
  created: number;
  lastRun: number | null;
  lastResult: string | null;
  nextRun: number | null;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID: the time (sortable), then 80 random bits. */
export function ulid(time: string | number = Date.now()): string {
  let ms = typeof time === 'number' ? time : Date.parse(time);
  if (!Number.isFinite(ms) || ms < 0) ms = Date.now();
  let head = '';
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[ms % 32]! + head;
    ms = Math.floor(ms / 32);
  }
  return head + [...randomBytes(16)].map((b) => CROCKFORD[b & 31]).join('');
}

/** Every message and thread has a global id (ULID); rows from before them get theirs once. */
function addGlobalIds(db: Database): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [table, time] of [['threads', 'created'], ['messages', 'time']] as const) {
      if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c['name'] === 'uid')) db.exec(`ALTER TABLE ${table} ADD COLUMN uid TEXT`);
      const set = db.prepare(`UPDATE ${table} SET uid = ? WHERE rowid = ?`);
      for (const r of db.prepare(`SELECT rowid AS n, ${time} AS time FROM ${table} WHERE uid IS NULL`).all()) set.run(ulid(String(r['time'])), r['n']);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_uid ON ${table}(uid)`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function openDatabase(file: string): Database {
  let sqlite: { DatabaseSync: new (file: string, options?: { allowExtension?: boolean }) => Database };
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch (error) {
    throw new ConversationStorageError(`SQLite is not available in this Node.js (${process.version}); SF Agents needs Node 22.13 or later.`, error);
  }
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file, { allowExtension: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      agent TEXT,
      run TEXT,
      parent_run TEXT,
      created TEXT NOT NULL,
      updated TEXT NOT NULL,
      next_seq INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS events (
      thread TEXT NOT NULL REFERENCES threads(id),
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      time TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (thread, seq)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread TEXT NOT NULL REFERENCES threads(id),
      seq INTEGER NOT NULL,
      run TEXT NOT NULL,
      role TEXT NOT NULL,
      agent TEXT NOT NULL,
      time TEXT NOT NULL,
      mode TEXT,
      content TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread, seq);
    CREATE TABLE IF NOT EXISTS model_lists (provider TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage_snapshots (provider TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      cron TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      last_run INTEGER,
      last_result TEXT,
      next_run INTEGER
    );
    CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, agent TEXT NOT NULL, thread TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL, fires_at INTEGER, baseline TEXT);
    CREATE TABLE IF NOT EXISTS agent_usage (agent TEXT NOT NULL, day TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, self_wakes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (agent, day));
    CREATE TABLE IF NOT EXISTS run_usage (run TEXT PRIMARY KEY, agent TEXT NOT NULL, started INTEGER NOT NULL, tokens INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS run_usage_agent ON run_usage(agent, started);
    CREATE TABLE IF NOT EXISTS plans (
      thread TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      plan TEXT,
      none_reason TEXT,
      updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plan_history (thread TEXT NOT NULL, revision INTEGER NOT NULL, plan TEXT NOT NULL, replaced TEXT NOT NULL, PRIMARY KEY (thread, revision));
    CREATE TABLE IF NOT EXISTS plan_files (sha TEXT PRIMARY KEY, data BLOB NOT NULL, saved TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reactions (thread TEXT NOT NULL REFERENCES threads(id), target TEXT NOT NULL, message TEXT NOT NULL REFERENCES messages(id), emoji TEXT NOT NULL, PRIMARY KEY (thread, target));
    CREATE TABLE IF NOT EXISTS read_state (thread TEXT PRIMARY KEY REFERENCES threads(id), message TEXT NOT NULL, time TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pending_calls (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS logs (n INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, time TEXT NOT NULL, agent TEXT, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS logs_time ON logs(kind, time);
    CREATE TABLE IF NOT EXISTS rollback_journals (id TEXT PRIMARY KEY, agent TEXT NOT NULL, started TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals (agent TEXT NOT NULL, tool TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY (agent, tool));
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, json TEXT NOT NULL, output TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS git_repos (name TEXT PRIMARY KEY, url TEXT NOT NULL, default_branch TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS git_tasks (repo TEXT NOT NULL REFERENCES git_repos(name), task TEXT NOT NULL, agent TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (repo, task));
    CREATE TABLE IF NOT EXISTS trash_log (trash_path TEXT PRIMARY KEY, original TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS model_windows (kind TEXT NOT NULL, model TEXT NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY (kind, model));
    CREATE TABLE IF NOT EXISTS web_auth (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id));
    CREATE TABLE IF NOT EXISTS event_queue (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, json TEXT NOT NULL);
  `);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
  if (row && Number(row['value']) > SCHEMA_VERSION) {
    db.close();
    throw new ConversationStorageError(`${file} was written by a newer SF Agents (schema ${String(row['value'])}); update SF Agents to open it.`);
  }
  // Schema 2 (search, phase 4): the full-text index over messages. A database
  // from schema 1 gets it filled from its messages once.
  const hadFts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message_fts'").get();
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(content, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')");
  if (!hadFts) db.exec("INSERT INTO message_fts(message_fts) VALUES ('rebuild')");
  addGlobalIds(db);
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(SCHEMA_VERSION));
  return db;
}

/**
 * Loads sqlite-vec and makes sure the vector table exists. Optional: without
 * the package (or on a platform it has no build for) search is lexical only.
 */
function loadVectors(db: Database & { enableLoadExtension?(on: boolean): void; loadExtension?(file: string): void }, log?: (line: string) => void): boolean {
  try {
    const require = createRequire(import.meta.url);
    const vec = require(require.resolve('sqlite-vec')) as { getLoadablePath(): string };
    db.enableLoadExtension?.(true);
    db.loadExtension!(vec.getLoadablePath());
    db.enableLoadExtension?.(false);
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS message_vec USING vec0(thread TEXT PARTITION KEY, embedding float[${VECTOR_DIMS}] distance_metric=cosine)`);
    return true;
  } catch (error) {
    try {
      db.enableLoadExtension?.(false);
    } catch {
      // already off
    }
    log?.(`search: vectors are not available (${getErrorMessage(error)}); search is lexical only`);
    return false;
  }
}

/** A message the full-text or vector index found. */
export interface IndexHit {
  thread: string;
  /** The message's id within its thread (m12). */
  id: string;
  /** Lower is better: BM25 rank, or cosine distance. */
  score: number;
}

/** Words → an FTS5 query: every word must appear, each as a prefix, quoted so no word is read as syntax. */
export function ftsQuery(query: string): string {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean);
  return [...new Set(words)].map((w) => `"${w.replace(/"/g, '""')}"*`).join(' ');
}

/** Log lines older than this are deleted. */
export const LOG_KEEP_DAYS = 14;

/** A line of the app's log or of the network log. */
export interface LogRow {
  kind: 'app' | 'network';
  time: string;
  agent?: string;
  data: unknown;
}

/**
 * One database file shared by every thread. Threads are opened from it as
 * stores; a thread is single-writer (the caller holds the lock, as with the
 * Markdown files).
 */
export class ConversationDatabase {
  private readonly db: Database;
  private readonly open = new Set<string>();
  private closed = false;
  /** sqlite-vec is loaded and message_vec exists. */
  readonly vectors: boolean;
  /** Called after a message is written (the background indexer listens). */
  onMessage: (() => void) | undefined;
  /** Called after a thread's plan changed (the pages show it live). */
  onPlan: ((thread: string) => void) | undefined;

  private constructor(readonly file: string, db: Database, log?: (line: string) => void) {
    this.db = db;
    this.vectors = loadVectors(db, log);
  }

  /** Opens (or creates) the database. ":memory:" keeps it in memory (tests, incognito). */
  static open(file: string, options: { log?: (line: string) => void } = {}): ConversationDatabase {
    return new ConversationDatabase(file, openDatabase(file), options.log);
  }

  /**
   * Full-text search (FTS5, BM25) over the messages of `threads`, best first.
   * Every word must appear (as a word or the start of one).
   */
  lexicalSearch(query: string, threads: readonly string[], limit = 400): IndexHit[] {
    const q = ftsQuery(query);
    if (!q || !threads.length) return [];
    const marks = threads.map(() => '?').join(', ');
    return this.db
      .prepare(`SELECT m.thread AS thread, m.id AS gid, bm25(message_fts) AS rank FROM message_fts JOIN messages m ON m.rowid = message_fts.rowid WHERE message_fts MATCH ? AND m.thread IN (${marks}) ORDER BY rank LIMIT ?`)
      .all(q, ...threads, limit)
      .map((r) => ({ thread: String(r['thread']), id: localMessageId(String(r['thread']), String(r['gid'])), score: Number(r['rank']) }));
  }

  /** The `k` nearest messages to `vector` in each of `threads` (cosine distance, best first). */
  vectorSearch(vector: Float32Array, threads: readonly string[], k = 50): IndexHit[] {
    if (!this.vectors || !threads.length) return [];
    const near = this.db.prepare('SELECT rowid, distance FROM message_vec WHERE embedding MATCH ? AND k = ? AND thread = ?');
    const byRow = this.db.prepare('SELECT thread, id FROM messages WHERE rowid = ?');
    const out: IndexHit[] = [];
    for (const t of threads) {
      for (const r of near.all(vector, k, t)) {
        const m = byRow.get(r['rowid']);
        if (m) out.push({ thread: String(m['thread']), id: localMessageId(String(m['thread']), String(m['id'])), score: Number(r['distance']) });
      }
    }
    return out.sort((a, b) => a.score - b.score);
  }

  /**
   * Messages that still need a vector: what the person and the agents wrote
   * (not tool output), oldest first. Messages of temporary modes are embedded
   * too; search leaves out the ones that are not part of their thread.
   */
  pendingEmbeddings(limit: number, after = 0): Array<{ rowid: number; thread: string; content: string }> {
    if (!this.vectors) return [];
    // `after`: the last rowid already looked at, so a long backlog is not rescanned from the start for every batch.
    return this.db
      .prepare(
        "SELECT m.rowid AS rowid, m.thread AS thread, m.content AS content FROM messages m WHERE m.rowid > ? AND m.role IN ('user', 'assistant', 'sent') AND length(trim(m.content)) > 0 AND NOT EXISTS (SELECT 1 FROM message_vec v WHERE v.rowid = m.rowid) ORDER BY m.rowid LIMIT ?",
      )
      .all(after, limit)
      .map((r) => ({ rowid: Number(r['rowid']), thread: String(r['thread']), content: String(r['content']) }));
  }

  /** How many messages have a vector, and how many could. */
  embeddingProgress(): { done: number; total: number } {
    if (!this.vectors) return { done: 0, total: 0 };
    const total = Number(this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role IN ('user', 'assistant', 'sent') AND length(trim(content)) > 0").get()?.['n'] ?? 0);
    const done = Number(this.db.prepare('SELECT COUNT(*) AS n FROM message_vec').get()?.['n'] ?? 0);
    return { done, total };
  }

  /** Stores message vectors (one transaction). */
  putEmbeddings(rows: ReadonlyArray<{ rowid: number; thread: string; vector: Float32Array }>): void {
    if (!this.vectors || !rows.length) return;
    const ins = this.db.prepare('INSERT OR REPLACE INTO message_vec (rowid, thread, embedding) VALUES (?, ?, ?)');
    this.transaction(() => {
      for (const r of rows) ins.run(BigInt(r.rowid), r.thread, r.vector);
    });
  }

  /** The threads in the database, newest first. */
  threads(): Array<{ id: string; kind: string; agent?: string; run?: string; created: string; updated: string; messages: number }> {
    return this.db
      .prepare('SELECT t.id, t.kind, t.agent, t.run, t.created, t.updated, (SELECT COUNT(*) FROM messages m WHERE m.thread = t.id) AS messages FROM threads t ORDER BY t.updated DESC')
      .all()
      .map((r) => ({
        id: String(r['id']),
        kind: String(r['kind']),
        ...(r['agent'] != null ? { agent: String(r['agent']) } : {}),
        ...(r['run'] != null ? { run: String(r['run']) } : {}),
        created: String(r['created']),
        updated: String(r['updated']),
        messages: Number(r['messages']),
      }));
  }

  /** A provider's stored model list: when it was fetched, and the models as JSON. */
  modelList(provider: string): { at: number; json: string } | undefined {
    const r = this.db.prepare('SELECT at, json FROM model_lists WHERE provider = ?').get(provider);
    return r ? { at: Number(r['at']), json: String(r['json']) } : undefined;
  }

  putModelList(provider: string, at: number, json: string): void {
    this.db.prepare('INSERT INTO model_lists (provider, at, json) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET at = excluded.at, json = excluded.json').run(provider, at, json);
  }

  /** The latest usage snapshot of a provider (JSON), kept so it survives a restart. */
  usageSnapshot(provider: string): { at: number; json: string } | undefined {
    const r = this.db.prepare('SELECT at, json FROM usage_snapshots WHERE provider = ?').get(provider);
    return r ? { at: Number(r['at']), json: String(r['json']) } : undefined;
  }

  putUsageSnapshot(provider: string, at: number, json: string): void {
    this.db.prepare('INSERT INTO usage_snapshots (provider, at, json) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET at = excluded.at, json = excluded.json').run(provider, at, json);
  }

  /** Registered waits (sfa-msg wait --until), all or one agent's, oldest first. */
  waits(agent?: string): WaitRow[] {
    const rows = agent === undefined ? this.db.prepare('SELECT * FROM waits ORDER BY created').all() : this.db.prepare('SELECT * FROM waits WHERE agent = ? ORDER BY created').all(agent);
    return rows.map((r) => ({
      id: String(r['id']),
      agent: String(r['agent']),
      thread: String(r['thread']),
      kind: String(r['kind']) as WaitRow['kind'],
      target: String(r['target']),
      note: String(r['note']),
      created: Number(r['created']),
      firesAt: r['fires_at'] == null ? null : Number(r['fires_at']),
      baseline: r['baseline'] == null ? null : String(r['baseline']),
    }));
  }

  putWait(w: WaitRow): void {
    this.db
      .prepare('INSERT INTO waits (id, agent, thread, kind, target, note, created, fires_at, baseline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET fires_at = excluded.fires_at, baseline = excluded.baseline')
      .run(w.id, w.agent, w.thread, w.kind, w.target, w.note, w.created, w.firesAt, w.baseline);
  }

  deleteWait(id: string): void {
    this.db.prepare('DELETE FROM waits WHERE id = ?').run(id);
  }

  /** An agent's tokens and self-wakes on one day (local date, YYYY-MM-DD). */
  agentUsage(agent: string, day: string): { tokens: number; selfWakes: number } {
    const r = this.db.prepare('SELECT tokens, self_wakes FROM agent_usage WHERE agent = ? AND day = ?').get(agent, day);
    return { tokens: Number(r?.['tokens'] ?? 0), selfWakes: Number(r?.['self_wakes'] ?? 0) };
  }

  addAgentUsage(agent: string, day: string, tokens: number, selfWakes = 0): void {
    this.db
      .prepare('INSERT INTO agent_usage (agent, day, tokens, self_wakes) VALUES (?, ?, ?, ?) ON CONFLICT(agent, day) DO UPDATE SET tokens = tokens + excluded.tokens, self_wakes = self_wakes + excluded.self_wakes')
      .run(agent, day, tokens, selfWakes);
  }

  /** What a run (one wake) has used so far: its total for the budgets, and the provider's own figures. */
  putRunUsage(run: string, agent: string, started: number, tokens: number, usage: object): void {
    this.db
      .prepare('INSERT INTO run_usage (run, agent, started, tokens, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(run) DO UPDATE SET tokens = excluded.tokens, json = excluded.json')
      .run(run, agent, started, tokens, JSON.stringify(usage));
  }

  /** An agent's runs with what each used, newest first. */
  runUsage(agent: string, limit = 50): Array<{ run: string; started: number; tokens: number; usage: Record<string, number> }> {
    return this.db
      .prepare('SELECT run, started, tokens, json FROM run_usage WHERE agent = ? ORDER BY started DESC LIMIT ?')
      .all(agent, limit)
      .map((r) => ({ run: String(r['run']), started: Number(r['started']), tokens: Number(r['tokens']), usage: JSON.parse(String(r['json'])) as Record<string, number> }));
  }

  /** Every stored schedule, or those of one agent (oldest first). */
  schedules(agent?: string): ScheduleRow[] {
    const rows = agent === undefined ? this.db.prepare('SELECT * FROM schedules ORDER BY created').all() : this.db.prepare('SELECT * FROM schedules WHERE agent = ? ORDER BY created').all(agent);
    return rows.map((r) => ({
      id: String(r['id']),
      agent: String(r['agent']),
      cron: String(r['cron']),
      kind: String(r['kind']) as ScheduleRow['kind'],
      body: String(r['body']),
      paused: Number(r['paused']) === 1,
      created: Number(r['created']),
      lastRun: r['last_run'] == null ? null : Number(r['last_run']),
      lastResult: r['last_result'] == null ? null : String(r['last_result']),
      nextRun: r['next_run'] == null ? null : Number(r['next_run']),
    }));
  }

  /** Writes a schedule row (insert, or update of the same id). */
  putSchedule(row: ScheduleRow): void {
    this.db
      .prepare(
        'INSERT INTO schedules (id, agent, cron, kind, body, paused, created, last_run, last_result, next_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET agent = excluded.agent, cron = excluded.cron, kind = excluded.kind, body = excluded.body, paused = excluded.paused, last_run = excluded.last_run, last_result = excluded.last_result, next_run = excluded.next_run',
      )
      .run(row.id, row.agent, row.cron, row.kind, row.body, row.paused ? 1 : 0, row.created, row.lastRun, row.lastResult, row.nextRun);
  }

  deleteSchedule(id: string): void {
    this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  }

  /** A thread's plan row: the revision, the active plan (JSON) or the reason none is needed. */
  planRecord(thread: string): { revision: number; plan?: string; noneReason?: string; updated: string } | undefined {
    const r = this.db.prepare('SELECT revision, plan, none_reason, updated FROM plans WHERE thread = ?').get(thread);
    if (!r) return undefined;
    return {
      revision: Number(r['revision']),
      ...(r['plan'] != null ? { plan: String(r['plan']) } : {}),
      ...(r['none_reason'] != null ? { noneReason: String(r['none_reason']) } : {}),
      updated: String(r['updated']),
    };
  }

  /** @internal Replaces a thread's plan row in one transaction; `archive` keeps the plan it replaces in the history (see PlanStore). */
  savePlanRecord(thread: string, rec: { revision: number; plan?: string; noneReason?: string; updated: string }, archive = false): void {
    this.transaction(() => {
      if (archive) this.db.prepare('INSERT OR REPLACE INTO plan_history (thread, revision, plan, replaced) SELECT thread, revision, plan, ? FROM plans WHERE thread = ? AND plan IS NOT NULL').run(rec.updated, thread);
      this.db
        .prepare(
          'INSERT INTO plans (thread, revision, plan, none_reason, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread) DO UPDATE SET revision = excluded.revision, plan = excluded.plan, none_reason = excluded.none_reason, updated = excluded.updated',
        )
        .run(thread, rec.revision, rec.plan ?? null, rec.noneReason ?? null, rec.updated);
    });
    this.onPlan?.(thread);
  }

  /** SF Agents' copy of a plan file, by its SHA-256 (the same file is kept once). */
  putPlanFile(sha: string, data: Buffer, saved: string): void {
    this.db.prepare('INSERT OR IGNORE INTO plan_files (sha, data, saved) VALUES (?, ?, ?)').run(sha, data, saved);
  }

  planFile(sha: string): Buffer | undefined {
    const r = this.db.prepare('SELECT data FROM plan_files WHERE sha = ?').get(sha);
    return r ? Buffer.from(r['data'] as Uint8Array) : undefined;
  }

  /** Plans a thread had before its current one, newest first. */
  planHistory(thread: string): Array<{ revision: number; plan: string; replaced: string }> {
    return this.db
      .prepare('SELECT revision, plan, replaced FROM plan_history WHERE thread = ? ORDER BY revision DESC')
      .all(thread)
      .map((r) => ({ revision: Number(r['revision']), plan: String(r['plan']), replaced: String(r['replaced']) }));
  }

  /** The person's reactions in a thread, by the id the chat gives the message. */
  reactions(thread: string): Record<string, string> {
    return Object.fromEntries(this.db.prepare('SELECT target, emoji FROM reactions WHERE thread = ?').all(thread).map((r) => [String(r['target']), String(r['emoji'])]));
  }

  /** Sets (null: removes) a reaction. A message that is not in the thread is refused by the database. */
  putReaction(thread: string, target: string, emoji: string | null): void {
    if (emoji === null) {
      this.db.prepare('DELETE FROM reactions WHERE thread = ? AND target = ?').run(thread, target);
      return;
    }
    // "<message id>:<call id>" (older conversations) belongs to that message.
    const message = globalMessageId(thread, target.split(':')[0]!);
    this.db.prepare('INSERT INTO reactions (thread, target, message, emoji) VALUES (?, ?, ?, ?) ON CONFLICT(thread, target) DO UPDATE SET emoji = excluded.emoji').run(thread, target, message, emoji);
  }

  /** The agent's newest message the person has seen in a thread. */
  readState(thread: string): { id: string; time: string } | undefined {
    const r = this.db.prepare('SELECT message, time FROM read_state WHERE thread = ?').get(thread);
    return r ? { id: String(r['message']), time: String(r['time']) } : undefined;
  }

  putReadState(thread: string, seen: { id: string; time: string }): void {
    this.db.prepare('INSERT INTO read_state (thread, message, time) VALUES (?, ?, ?) ON CONFLICT(thread) DO UPDATE SET message = excluded.message, time = excluded.time').run(thread, seen.id, seen.time);
  }

  /** A small JSON value kept under a name (page settings). */
  appState(key: string): unknown {
    const r = this.db.prepare('SELECT json FROM app_state WHERE key = ?').get(key);
    return r ? (JSON.parse(String(r['json'])) as unknown) : undefined;
  }

  putAppState(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO app_state (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json').run(key, JSON.stringify(value));
  }

  /** Web sign-in rows (devices with their session, passkeys, the user handle), oldest first. */
  authRows(kind: string): unknown[] {
    return this.db
      .prepare('SELECT json FROM web_auth WHERE kind = ? ORDER BY rowid')
      .all(kind)
      .map((r) => JSON.parse(String(r['json'])) as unknown);
  }

  putAuthRow(kind: string, id: string, value: unknown): void {
    this.db.prepare('INSERT INTO web_auth (kind, id, json) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET json = excluded.json').run(kind, id, JSON.stringify(value));
  }

  deleteAuthRow(kind: string, id: string): void {
    this.db.prepare('DELETE FROM web_auth WHERE kind = ? AND id = ?').run(kind, id);
  }

  /** Signs every device out and removes every passkey (the access token was replaced). */
  clearAuth(): void {
    this.db.prepare("DELETE FROM web_auth WHERE kind IN ('device', 'passkey')").run();
  }

  /** Where trashed items came from, oldest first. */
  trashLog(): Array<{ trashPath: string; original: string; at: number }> {
    return this.db
      .prepare('SELECT trash_path, original, at FROM trash_log ORDER BY at')
      .all()
      .map((r) => ({ trashPath: String(r['trash_path']), original: String(r['original']), at: Number(r['at']) }));
  }

  putTrashEntry(e: { trashPath: string; original: string; at: number }): void {
    this.db.prepare('INSERT INTO trash_log (trash_path, original, at) VALUES (?, ?, ?) ON CONFLICT(trash_path) DO UPDATE SET original = excluded.original, at = excluded.at').run(e.trashPath, e.original, e.at);
  }

  deleteTrashEntry(trashPath: string): void {
    this.db.prepare('DELETE FROM trash_log WHERE trash_path = ?').run(trashPath);
  }

  /** The context windows providers reported, per provider kind and model. */
  modelWindows(): Array<{ kind: string; model: string; tokens: number }> {
    return this.db
      .prepare('SELECT kind, model, tokens FROM model_windows')
      .all()
      .map((r) => ({ kind: String(r['kind']), model: String(r['model']), tokens: Number(r['tokens']) }));
  }

  putModelWindow(kind: string, model: string, tokens: number): void {
    this.db.prepare('INSERT INTO model_windows (kind, model, tokens) VALUES (?, ?, ?) ON CONFLICT(kind, model) DO UPDATE SET tokens = excluded.tokens').run(kind, model, tokens);
  }

  /** The repositories cloned into /workspaces. */
  gitRepos(): Array<{ name: string; url: string; defaultBranch: string }> {
    return this.db
      .prepare('SELECT name, url, default_branch FROM git_repos ORDER BY rowid')
      .all()
      .map((r) => ({ name: String(r['name']), url: String(r['url']), defaultBranch: String(r['default_branch']) }));
  }

  putGitRepo(r: { name: string; url: string; defaultBranch: string }): void {
    this.db.prepare('INSERT INTO git_repos (name, url, default_branch) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET url = excluded.url, default_branch = excluded.default_branch').run(r.name, r.url, r.defaultBranch);
  }

  /** The task worktrees, with the agent that last used each. */
  gitTasks(): unknown[] {
    return this.db
      .prepare('SELECT json FROM git_tasks ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r['json'])) as unknown);
  }

  putGitTask(t: { repo: string; task: string; agent: string }): void {
    this.db.prepare('INSERT INTO git_tasks (repo, task, agent, json) VALUES (?, ?, ?, ?) ON CONFLICT(repo, task) DO UPDATE SET agent = excluded.agent, json = excluded.json').run(t.repo, t.task, t.agent, JSON.stringify(t));
  }

  deleteGitTask(repo: string, task: string): void {
    this.db.prepare('DELETE FROM git_tasks WHERE repo = ? AND task = ?').run(repo, task);
  }

  /** Background jobs with the end of their output; `pid` is the SF Agents process that ran each. */
  jobs(): Array<{ id: string; pid: number; job: unknown; output: string }> {
    return this.db
      .prepare('SELECT id, pid, json, output FROM jobs ORDER BY rowid')
      .all()
      .map((r) => ({ id: String(r['id']), pid: Number(r['pid']), job: JSON.parse(String(r['json'])) as unknown, output: String(r['output']) }));
  }

  putJob(id: string, owner: string, pid: number, job: unknown, output: string): void {
    this.db.prepare('INSERT INTO jobs (id, owner, pid, json, output) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, json = excluded.json, output = excluded.output').run(id, owner, pid, JSON.stringify(job), output);
  }

  deleteJob(id: string): void {
    this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
  }

  /** The highest job number stored ("job-12" is 12), 0 without any. */
  lastJobNumber(): number {
    return Number(this.db.prepare('SELECT MAX(CAST(SUBSTR(id, 5) AS INTEGER)) AS n FROM jobs').get()?.['n'] ?? 0);
  }

  /** Tools the person chose "Always Allow" for, per agent. */
  approvals(agent: string): string[] {
    return this.db.prepare('SELECT tool FROM approvals WHERE agent = ? ORDER BY rowid').all(agent).map((r) => String(r['tool']));
  }

  putApproval(agent: string, tool: string): void {
    this.db.prepare('INSERT OR IGNORE INTO approvals (agent, tool, created) VALUES (?, ?, ?)').run(agent, tool, new Date().toISOString());
  }

  deleteApproval(agent: string, tool: string): void {
    this.db.prepare('DELETE FROM approvals WHERE agent = ? AND tool = ?').run(agent, tool);
  }

  private logBuffer: LogRow[] = [];
  private logTimer: NodeJS.Timeout | undefined;
  private logsPruned = 0;

  /** Adds a log line. Lines are written together, about once a second. */
  addLog(row: LogRow): void {
    if (this.closed) return;
    this.logBuffer.push(row);
    if (this.logTimer) return;
    this.logTimer = setTimeout(() => this.flushLogs(), 1000);
    this.logTimer.unref();
  }

  /** @internal Writes log rows at once (inside importOnce, or from flushLogs). */
  putLogs(rows: readonly LogRow[]): void {
    const insert = this.db.prepare('INSERT INTO logs (kind, time, agent, json) VALUES (?, ?, ?, ?)');
    for (const r of rows) insert.run(r.kind, r.time, r.agent ?? null, JSON.stringify(r.data));
  }

  /** Writes the waiting lines, and now and then drops the ones past their time. Logging never throws. */
  flushLogs(): void {
    clearTimeout(this.logTimer);
    this.logTimer = undefined;
    const rows = this.logBuffer.splice(0);
    if (this.closed) return;
    try {
      this.transaction(() => {
        this.putLogs(rows);
        if (Date.now() - this.logsPruned < 3_600_000) return;
        this.logsPruned = Date.now();
        this.db.prepare('DELETE FROM logs WHERE time < ?').run(new Date(Date.now() - LOG_KEEP_DAYS * 86_400_000).toISOString());
      });
    } catch {
      // a full disk must not stop SF Agents
    }
  }

  /** Log lines of one kind, oldest first: the newest `limit` that match. `from` and `to` are ISO times. */
  logs(kind: LogRow['kind'], o: { agent?: string; from?: string; to?: string; limit?: number } = {}): Array<LogRow & { n: number }> {
    this.flushLogs();
    const where = ['kind = ?'];
    const args: Array<string | number> = [kind];
    for (const [sql, value] of [['agent = ?', o.agent], ['time >= ?', o.from], ['time <= ?', o.to]] as const) {
      if (!value) continue;
      where.push(sql);
      args.push(value);
    }
    return this.db
      .prepare(`SELECT n, time, agent, json FROM logs WHERE ${where.join(' AND ')} ORDER BY n DESC LIMIT ?`)
      .all(...args, o.limit ?? 5000)
      .reverse()
      .map((r) => ({ n: Number(r['n']), kind, time: String(r['time']), ...(r['agent'] != null ? { agent: String(r['agent']) } : {}), data: JSON.parse(String(r['json'])) as unknown }));
  }

  /** The full-control sessions' rollback journals, newest first (their snapshots are files). */
  rollbackJournals(): unknown[] {
    return this.db
      .prepare('SELECT json FROM rollback_journals ORDER BY started DESC')
      .all()
      .map((r) => JSON.parse(String(r['json'])) as unknown);
  }

  putRollbackJournal(j: { id: string; agent: string; started: string }): void {
    this.db.prepare('INSERT INTO rollback_journals (id, agent, started, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(j.id, j.agent, j.started, JSON.stringify(j));
  }

  /** Requests that wait for the person's approval (see PendingCall in runtime.ts), oldest first. */
  pendingCalls(): unknown[] {
    return this.db
      .prepare('SELECT json FROM pending_calls ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r['json'])) as unknown);
  }

  putPendingCall(id: string, call: unknown): void {
    this.db.prepare('INSERT INTO pending_calls (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(id, JSON.stringify(call));
  }

  deletePendingCall(id: string): void {
    this.db.prepare('DELETE FROM pending_calls WHERE id = ?').run(id);
  }

  /** Messages and events waiting for an agent, oldest first. They stay until the agent's conversation has them. */
  queued(): Array<{ id: string; agent: string; event: unknown }> {
    return this.db
      .prepare('SELECT id, agent, json FROM event_queue ORDER BY n')
      .all()
      .map((r) => ({ id: String(r['id']), agent: String(r['agent']), event: JSON.parse(String(r['json'])) as unknown }));
  }

  enqueue(id: string, agent: string, event: unknown): void {
    this.db.prepare('INSERT OR IGNORE INTO event_queue (id, agent, json) VALUES (?, ?, ?)').run(id, agent, JSON.stringify(event));
  }

  dequeue(id: string): void {
    this.db.prepare('DELETE FROM event_queue WHERE id = ?').run(id);
  }

  /** Runs `fn` the first time only (moving older files in), in one transaction with the note that it ran. */
  importOnce(name: string, fn: () => void): void {
    const key = `import:${name}`;
    if (this.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)) return;
    this.transaction(() => {
      fn();
      this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, new Date().toISOString());
    });
  }

  hasThread(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id);
  }

  /** The global id (ULID) of a thread, or of a message in it. */
  globalId(thread: string, message?: string): string | undefined {
    const r = message === undefined ? this.db.prepare('SELECT uid FROM threads WHERE id = ?').get(thread) : this.db.prepare('SELECT uid FROM messages WHERE id = ?').get(globalMessageId(thread, message));
    return r?.['uid'] != null ? String(r['uid']) : undefined;
  }

  /** What a global id points to: a thread, or one message in it. */
  locate(uid: string): { thread: string; message?: string } | undefined {
    const m = this.db.prepare('SELECT thread, id FROM messages WHERE uid = ?').get(uid);
    if (m) return { thread: String(m['thread']), message: localMessageId(String(m['thread']), String(m['id'])) };
    const t = this.db.prepare('SELECT id FROM threads WHERE uid = ?').get(uid);
    return t ? { thread: String(t['id']) } : undefined;
  }

  /** The thread that holds a message, by its key in the messages table. */
  threadOfMessage(messageId: string): string | undefined {
    const r = this.db.prepare('SELECT thread FROM messages WHERE id = ?').get(messageId);
    return r ? String(r['thread']) : undefined;
  }

  /** Opens a thread for writing, creating it with `header` if it is new. */
  thread(id: string, header: HeaderInfo): SqliteConversationStore {
    if (this.closed) throw new ConversationStorageError(`${this.file} is closed`);
    if (this.open.has(id)) throw new ConversationStorageError(`Thread ${id} is already open`);
    const records = this.db
      .prepare('SELECT data FROM events WHERE thread = ? ORDER BY seq')
      .all(id)
      .map((r) => JSON.parse(String(r['data'])) as ConversationRecord);
    const state = ConversationState.from(records, records.map((r) => r.seq), `${this.file}#${id}`);
    const store = new SqliteConversationStore(this, id, state, () => this.open.delete(id));
    this.open.add(id);
    if (records.length === 0) {
      store.append({ kind: 'conversation', v: FORMAT_VERSION, id: newId('c_'), ...header });
    } else if (state.header && state.header.conversationKind !== header.conversationKind) {
      store.close();
      throw new ConversationStorageError(`Thread ${id} is a ${state.header.conversationKind}, not a ${header.conversationKind}`);
    }
    return store;
  }

  /** Every record of a thread, in order (export, inspection). */
  records(id: string): ConversationRecord[] {
    return this.db
      .prepare('SELECT data FROM events WHERE thread = ? ORDER BY seq')
      .all(id)
      .map((r) => JSON.parse(String(r['data'])) as ConversationRecord);
  }

  /** @internal Writes one record and its derived rows in one transaction. */
  write(thread: string, record: ConversationRecord): void {
    this.transaction(() => this.writeRow(thread, record));
    if (record.kind === 'message' || (record.kind === 'sent' && record.text)) this.onMessage?.();
  }

  /**
   * One-time import of a whole Markdown conversation (or thread file) into a
   * new thread, in one transaction. The records are validated by rebuilding
   * their state first, so a damaged file is refused and nothing is written.
   */
  importRecords(thread: string, records: readonly ConversationRecord[]): void {
    if (this.hasThread(thread)) throw new ConversationStorageError(`Thread ${thread} already exists`);
    if (records[0]?.kind !== 'conversation') throw new ConversationStorageError(`Import into ${thread}: the first record is not a conversation header`);
    ConversationState.from(records, records.map((r) => r.seq), `import ${thread}`);
    this.transaction(() => {
      for (const r of records) this.writeRow(thread, r);
    });
    this.onMessage?.();
  }

  private transaction(fn: () => void): void {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  private writeRow(thread: string, record: ConversationRecord): void {
    const db = this.db;
    {
      if (record.kind === 'conversation') {
        db.prepare('INSERT INTO threads (id, kind, agent, run, parent_run, created, updated, next_seq, uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          thread,
          record.conversationKind,
          record.agent ?? null,
          record.run ?? null,
          record.parentRun ?? null,
          record.time,
          record.time,
          record.seq + 1,
          ulid(record.time),
        );
      } else {
        const r = db.prepare('UPDATE threads SET updated = ?, next_seq = ? WHERE id = ? AND next_seq = ?').run(record.time, record.seq + 1, thread, record.seq);
        if (Number(r.changes) !== 1) throw new ConversationStorageError(`Thread ${thread} was changed by another writer (expected record ${record.seq}). Writing stopped to avoid corrupting history.`);
      }
      db.prepare('INSERT INTO events (thread, seq, kind, time, data) VALUES (?, ?, ?, ?, ?)').run(thread, record.seq, record.kind, record.time, JSON.stringify(record));
      if (record.kind === 'message') {
        const m = record as MessageRecord;
        db.prepare('INSERT INTO messages (id, thread, seq, run, role, agent, time, mode, content, uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          globalMessageId(thread, m.id),
          thread,
          m.seq,
          m.run,
          m.role,
          m.agent,
          m.time,
          m.mode ?? null,
          m.content,
          ulid(m.time),
        );
        // The full-text index is written in the same transaction as the message.
        db.prepare("INSERT INTO message_fts (rowid, content) SELECT rowid, content FROM messages WHERE id = ?").run(globalMessageId(thread, m.id));
      } else if (record.kind === 'sent' && record.text) {
        // What the agent said is searchable like any message (role "sent").
        const id = globalMessageId(thread, record.id);
        db.prepare('INSERT INTO messages (id, thread, seq, run, role, agent, time, mode, content, uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id,
          thread,
          record.seq,
          record.run,
          'sent',
          record.agent,
          record.time,
          record.mode ?? null,
          record.text,
          ulid(record.time),
        );
        db.prepare('INSERT INTO message_fts (rowid, content) SELECT rowid, content FROM messages WHERE id = ?').run(id);
      }
    }
  }

  close(): void {
    this.flushLogs();
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/**
 * The key a message has in the database's messages table. Today's records
 * keep their per-thread `m<seq>` ids (the model and the chat use them), so
 * the table key adds the thread. Each row also has a ULID (globalId, locate).
 */
export function globalMessageId(thread: string, id: string): string {
  return `${thread}/${id}`;
}

/** The thread-local id (m12) of a messages-table key. */
export function localMessageId(thread: string, key: string): string {
  return key.startsWith(`${thread}/`) ? key.slice(thread.length + 1) : key;
}

export class SqliteConversationStore implements ConversationStore {
  readonly file: string;
  private failed: ConversationStorageError | undefined;
  private closed = false;

  constructor(
    private readonly database: ConversationDatabase,
    readonly thread: string,
    readonly state: ConversationState,
    private readonly onClose: () => void,
  ) {
    this.file = `${database.file}#${thread}`;
  }

  append(record: NewRecord): ConversationRecord {
    if (this.failed) throw this.failed;
    if (this.closed) throw new ConversationStorageError(`${this.file} is closed`);
    const full = { ...record, seq: this.state.nextSeq, time: record.time ?? new Date().toISOString() } as ConversationRecord;
    try {
      this.state.check(full);
    } catch (error) {
      if (error instanceof SemanticError) throw new InvalidOperationError(error.message);
      throw error;
    }
    try {
      this.database.write(this.thread, full);
    } catch (error) {
      this.failed = error instanceof ConversationStorageError ? error : new ConversationStorageError(`failed to write ${this.file}: ${getErrorMessage(error)}`, error);
      throw this.failed;
    }
    this.state.apply(full);
    return full;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }
}

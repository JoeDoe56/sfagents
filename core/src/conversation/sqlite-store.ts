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

const SCHEMA_VERSION = 1;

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

function openDatabase(file: string): Database {
  let sqlite: { DatabaseSync: new (file: string) => Database };
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch (error) {
    throw new ConversationStorageError(`SQLite is not available in this Node.js (${process.version}); SF Agents needs Node 22.13 or later.`, error);
  }
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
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
    CREATE TABLE IF NOT EXISTS plans (
      thread TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      plan TEXT,
      none_reason TEXT,
      updated TEXT NOT NULL
    );
  `);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
  if (!row) db.prepare("INSERT INTO meta (key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
  else if (Number(row['value']) > SCHEMA_VERSION) {
    db.close();
    throw new ConversationStorageError(`${file} was written by a newer SF Agents (schema ${String(row['value'])}); update SF Agents to open it.`);
  }
  return db;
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

  private constructor(readonly file: string, db: Database) {
    this.db = db;
  }

  /** Opens (or creates) the database. ":memory:" keeps it in memory (tests, incognito). */
  static open(file: string): ConversationDatabase {
    return new ConversationDatabase(file, openDatabase(file));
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

  /** @internal Replaces a thread's plan row in one write (see PlanStore). */
  savePlanRecord(thread: string, rec: { revision: number; plan?: string; noneReason?: string; updated: string }): void {
    this.db
      .prepare(
        'INSERT INTO plans (thread, revision, plan, none_reason, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread) DO UPDATE SET revision = excluded.revision, plan = excluded.plan, none_reason = excluded.none_reason, updated = excluded.updated',
      )
      .run(thread, rec.revision, rec.plan ?? null, rec.noneReason ?? null, rec.updated);
  }

  hasThread(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id);
  }

  /** The thread that holds a message (ids are global). */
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
        db.prepare('INSERT INTO threads (id, kind, agent, run, parent_run, created, updated, next_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          thread,
          record.conversationKind,
          record.agent ?? null,
          record.run ?? null,
          record.parentRun ?? null,
          record.time,
          record.time,
          record.seq + 1,
        );
      } else {
        const r = db.prepare('UPDATE threads SET updated = ?, next_seq = ? WHERE id = ? AND next_seq = ?').run(record.time, record.seq + 1, thread, record.seq);
        if (Number(r.changes) !== 1) throw new ConversationStorageError(`Thread ${thread} was changed by another writer (expected record ${record.seq}). Writing stopped to avoid corrupting history.`);
      }
      db.prepare('INSERT INTO events (thread, seq, kind, time, data) VALUES (?, ?, ?, ?, ?)').run(thread, record.seq, record.kind, record.time, JSON.stringify(record));
      if (record.kind === 'message') {
        const m = record as MessageRecord;
        db.prepare('INSERT INTO messages (id, thread, seq, run, role, agent, time, mode, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          globalMessageId(thread, m.id),
          thread,
          m.seq,
          m.run,
          m.role,
          m.agent,
          m.time,
          m.mode ?? null,
          m.content,
        );
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/**
 * The key a message has in the database's messages table. Today's records
 * keep their per-thread `m<seq>` ids (the model and the chat use them), so
 * the table key adds the thread; new records will carry global ids.
 */
export function globalMessageId(thread: string, id: string): string {
  return `${thread}/${id}`;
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

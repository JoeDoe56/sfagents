/**
 * ConversationService: the only writer of a conversation. Every runtime,
 * CLI and future graphical-client mutation goes through it.
 *
 * Responsibilities: open with the writer lock and conservative recovery,
 * record runs (main conversation and child transcripts), reset the working
 * context, and build the provider-facing working context from stored
 * history. Section operations and retrieval live in sections.ts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isAgentName } from '../agents/definition.js';
import type { AgentNode } from '../agents/loader.js';
import type { AssistantMessage, ChatMessage, ToolMessage } from '../providers/types.js';
import type { AgentRunResult } from '../runtime/events.js';
import type { RunRecorder, ViewSource } from '../runtime/recorder.js';
import { ConversationLock } from './lock.js';
import { chatMessage } from './chat-tools.js';
import { FileConversationStore, MemoryConversationStore, readConversation, type ConversationStore, type HeaderInfo, type StoreIO } from './store.js';
import { ConversationDatabase, SqliteConversationStore } from './sqlite-store.js';
import type { Embedder } from './search.js';
import { ConversationState as StateClass } from './state.js';
import type { ConversationState } from './state.js';
import type { AttachmentRef, MessageRecord, ModeKind, ModeResolution, ToolMessageStatus, SentFields } from './types.js';
import type { ArtifactView } from './state.js';
import type { ToolImage } from '../tools/tools.js';
import { toolImagesMessage, userMessageFor, type ShownImage } from './attachments.js';
import { ArtifactError, artifactTypeFor, mimeForFilename, safeFilename } from './artifacts.js';

export const STATE_DIR_NAME = '.sfagents';
export const CONVERSATION_FILE_NAME = 'conversation.md';
/** The SQLite conversation database (every thread), next to the conversation file. */
export const CONVERSATION_DB_NAME = 'sfagents.db';

export function defaultConversationFile(configDir: string): string {
  // In the project's data folder (userdata/), once it has one.
  return path.join(path.dirname(genuiDirFor(configDir)), STATE_DIR_NAME, CONVERSATION_FILE_NAME);
}

/** The database thread of the main conversation. */
export const MAIN_THREAD = 'main';
/** Folder (in the state directory) of each agent's own conversation files: artifacts, uploads, lock. */
export const AGENT_THREADS_DIR = 'agents';

/** The database thread of an agent's own conversation with the person. */
export function agentThread(agent: string): string {
  return `agent/${agent}`;
}

/**
 * The database that holds a conversation file's threads, next to it: the
 * default conversation.md uses sfagents.db; another file (--conversation
 * chat.md) gets its own (chat.db), so two conversations never share a thread.
 */
export function conversationDatabaseFor(file: string): string {
  const abs = path.resolve(file);
  const base = path.basename(abs, '.md');
  return path.join(path.dirname(abs), base === 'conversation' ? CONVERSATION_DB_NAME : `${base}.db`);
}

/**
 * Reads a stored conversation without locking (inspection): from its
 * database when it has been moved there, else the Markdown file. Undefined
 * when neither exists.
 */
export function readStoredConversation(file: string): { state: ConversationState; damagedTail?: string; source: string } | undefined {
  const dbFile = conversationDatabaseFor(file);
  if (fs.existsSync(dbFile)) {
    const db = ConversationDatabase.open(dbFile);
    try {
      if (db.hasThread(MAIN_THREAD)) {
        const records = db.records(MAIN_THREAD);
        const source = `${dbFile}#${MAIN_THREAD}`;
        return { state: StateClass.from(records, records.map((r) => r.seq), source), source };
      }
    } finally {
      db.close();
    }
  }
  if (!fs.existsSync(file)) return undefined;
  const { state, damagedTail } = readConversation(file);
  return { state, ...(damagedTail ? { damagedTail } : {}), source: file };
}

/** The database thread of a child transcript, from its path (`transcripts/<run>.md`). */
export function transcriptThread(relPath: string): string {
  return relPath.replace(/\.md$/, '');
}

export function newRunId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = randomBytes(10);
  return `r${[...bytes].map((b) => alphabet[b % 36]).join('')}`;
}

export interface OpenNotice {
  kind: 'created' | 'resumed' | 'recovered' | 'interrupted';
  message: string;
}

export interface ServiceOptions {
  /** Directory holding agent.json; definition paths are recorded relative to it. */
  configDir: string;
  io?: Partial<StoreIO>;
  /**
   * Keep the conversation and its child transcripts in this database instead
   * of Markdown files. An existing conversation file (and transcripts) is
   * imported once; artifacts and uploads stay files next to it.
   */
  database?: ConversationDatabase;
  /** Close `database` when the service closes (it was opened for this service). */
  ownsDatabase?: boolean;
  /**
   * An agent's own conversation (a conversation per agent): database thread
   * `agent/<id>`, with its own lock, artifacts and uploads under
   * `<state dir>/agents/<id>/`. Needs `database`. Without it: the main
   * conversation (the default agent's, and every conversation from before).
   */
  agent?: string;
}

/** What the runtime needs to know to replay stored provider data safely. */
export interface ReplayTarget {
  provider: string;
  model: string;
}

function hashDefinition(node: AgentNode): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(node.definition)).digest('hex').slice(0, 16)}`;
}

/** Synthetic results for calls that never produced an observed result. */
export const INTERRUPTED_NOT_STARTED =
  '[SF Agents: interrupted] This tool call was requested but never started, because the previous session ended first. It had no effect. Re-issue it only if it is still needed.';
export const INTERRUPTED_UNKNOWN =
  '[SF Agents: interrupted] This tool call was started, but the session ended before its result was recorded. Its outcome is UNKNOWN: it may or may not have taken effect. Check the current state before retrying.';

export interface CreateArtifactInput {
  title: string;
  filename: string;
  content: string | Buffer;
  /** Defaults from the file name. */
  type?: string;
  mime?: string;
  run?: string;
  callId?: string;
}

/** An artifact that is a user's file, or an application on this computer. */
/** The media type recorded for a folder artifact. */
export const FOLDER_MIME = 'inode/directory';

export interface LinkArtifactInput {
  title: string;
  /** Absolute path of the file (file artifacts). */
  file?: string;
  /** The application's address (application artifacts). */
  url?: string;
  /** Defaults from the file (document, code, image, …; "genui" in the GenUI folder) or "app"; "folder" for a folder. */
  type?: string;
  run?: string;
  callId?: string;
}

/** The folder (in the project's data folder) whose files are GenUI views, rendered inline in the chat. */
export const GENUI_DIR_NAME = 'genui';

/** The GenUI folder of a project: userdata/genui, or genui/ in a project whose data has not moved yet. */
export function genuiDirFor(projectDir: string): string {
  const data = path.join(projectDir, 'userdata');
  return path.join(fs.existsSync(data) ? data : projectDir, GENUI_DIR_NAME);
}

export interface UpdateArtifactInput {
  content: string | Buffer;
  title?: string;
  filename?: string;
  run?: string;
  callId?: string;
}

export interface ArtifactContent {
  view: ArtifactView;
  rev: number;
  filename: string;
  mime: string;
  data: Buffer;
}

/** Reads an attached file's bytes (undefined when it is missing). */
export type AttachmentResolver = (ref: AttachmentRef) => Buffer | undefined;

export class ConversationService {
  private readonly transcriptStores = new Map<string, ConversationStore>();
  /** Managed files of an in-memory conversation (artifacts, uploads). */
  private readonly memoryFiles = new Map<string, Buffer>();
  private closed = false;
  private ownsDatabase = false;
  /** Run ID of the root turn in progress (for "current_exchange"). */
  activeRootRun: string | undefined;
  readonly notices: OpenNotice[] = [];

  private constructor(
    readonly main: ConversationStore,
    /** Directory holding the conversation file (undefined for memory). */
    readonly dir: string | undefined,
    readonly configDir: string,
    private readonly lock: ConversationLock | undefined,
    private readonly io: Partial<StoreIO> | undefined,
    readonly database?: ConversationDatabase,
  ) {}

  /**
   * Opens a stored thread: from the database (importing its Markdown file
   * once, if one exists at `file`), or the Markdown file itself.
   */
  private openStore(file: string, threadId: string, header: HeaderInfo): ConversationStore {
    const db = this.database;
    if (!db) return FileConversationStore.open(file, { header, io: this.io });
    if (!db.hasThread(threadId) && fs.existsSync(file)) db.importRecords(threadId, readConversation(file).state.records);
    return db.thread(threadId, header);
  }

  /** An ephemeral conversation that lives only in memory. */
  static memory(configDir: string): ConversationService {
    return new ConversationService(new MemoryConversationStore(), undefined, configDir, undefined, undefined);
  }

  /** Opens (or creates) a persistent conversation, taking the writer lock. */
  static open(file: string, options: ServiceOptions): ConversationService {
    if (options.agent !== undefined) return ConversationService.openAgent(file, options);
    const absolute = path.resolve(file);
    const dir = path.dirname(absolute);
    fs.mkdirSync(dir, { recursive: true });
    const ignore = path.join(dir, '.gitignore');
    if (path.basename(dir) === STATE_DIR_NAME && !fs.existsSync(ignore)) {
      fs.writeFileSync(ignore, '# SF Agents local state: never commit.\n*\n');
    }
    const lockPath = path.join(dir, `${path.basename(absolute, '.md')}.lock`);
    const lock = ConversationLock.acquire(lockPath, absolute);
    let main: ConversationStore;
    const db = options.database;
    let imported = false;
    try {
      if (db) {
        imported = !db.hasThread(MAIN_THREAD) && fs.existsSync(absolute);
        if (imported) db.importRecords(MAIN_THREAD, readConversation(absolute).state.records);
        main = db.thread(MAIN_THREAD, { conversationKind: 'main' });
      } else {
        main = FileConversationStore.open(absolute, { header: { conversationKind: 'main' }, io: options.io });
      }
    } catch (error) {
      lock.release();
      throw error;
    }
    const service = new ConversationService(main, dir, options.configDir, lock, options.io, db);
    service.ownsDatabase = !!options.ownsDatabase;
    if (imported) service.notices.push({ kind: 'resumed', message: `Imported ${absolute} into ${db!.file} (the Markdown file is kept as it was)` });
    try {
      service.noteOpen(main);
      service.recover(main, 'main conversation');
    } catch (error) {
      service.close();
      throw error;
    }
    return service;
  }

  /** An agent's own conversation in the database (see ServiceOptions.agent). */
  private static openAgent(file: string, options: ServiceOptions): ConversationService {
    const agent = options.agent!;
    if (!isAgentName(agent)) throw new Error(`"${agent}" is not a valid agent name for a conversation`);
    const db = options.database;
    if (!db) throw new Error('A conversation per agent needs the conversation database');
    const dir = path.join(path.dirname(path.resolve(file)), AGENT_THREADS_DIR, agent);
    fs.mkdirSync(dir, { recursive: true });
    const lock = ConversationLock.acquire(path.join(dir, 'conversation.lock'), `${db.file}#${agentThread(agent)}`);
    let main: ConversationStore;
    try {
      main = db.thread(agentThread(agent), { conversationKind: 'main', agent });
    } catch (error) {
      lock.release();
      throw error;
    }
    const service = new ConversationService(main, dir, options.configDir, lock, options.io, db);
    service.ownsDatabase = !!options.ownsDatabase;
    try {
      service.noteOpen(main);
      service.recover(main, `conversation with ${agent}`);
    } catch (error) {
      service.close();
      throw error;
    }
    return service;
  }

  get file(): string | undefined {
    return this.main.file;
  }

  /** The database thread this conversation is stored in (undefined for files and memory). */
  get threadId(): string | undefined {
    return this.main instanceof SqliteConversationStore ? this.main.thread : undefined;
  }

  /** The local embedding model for semantic search (set by whoever runs the indexer). */
  embedder: Embedder | undefined;
  /** The background indexer for this conversation's database, stopped on close. */
  indexer: { stop(): void } | undefined;

  get state(): ConversationState {
    return this.main.state;
  }

  private noteOpen(store: ConversationStore): void {
    const n = store.state.messages.length;
    if (!(store instanceof FileConversationStore)) {
      this.notices.push(n ? { kind: 'resumed', message: `Resumed ${store.file} (${n} message${n === 1 ? '' : 's'})` } : { kind: 'created', message: `Started a new conversation at ${store.file}` });
      return;
    }
    this.notices.push(
      store.report.created
        ? { kind: 'created', message: `Started a new conversation at ${store.file}` }
        : { kind: 'resumed', message: `Resumed ${store.file} (${n} message${n === 1 ? '' : 's'})` },
    );
    if (store.report.recoveredTo) {
      this.notices.push({
        kind: 'recovered',
        message: `Recovered from a damaged ending (${store.report.recoveredReason}); the unreadable bytes were saved to ${path.join(path.dirname(store.file), store.report.recoveredTo)}`,
      });
    }
  }

  /**
   * Marks runs that never ended as interrupted and classifies their tool
   * calls. Nothing is retried. Recurses into child transcripts whose
   * invoking call has no recorded result.
   */
  private recover(store: ConversationStore, label: string): void {
    const state = store.state;
    for (const run of state.unfinishedRuns()) {
      const notStarted: string[] = [];
      const unknown: string[] = [];
      for (const callId of run.requested.keys()) {
        if (run.results.has(callId)) continue;
        (run.started.has(callId) ? unknown : notStarted).push(callId);
      }
      store.append({ kind: 'interrupted', run: run.id, notStarted, unknown });
      const parts = [
        unknown.length ? `${unknown.length} tool call${unknown.length === 1 ? '' : 's'} with unknown outcome (${unknown.map((c) => run.requested.get(c)?.name).join(', ')})` : '',
        notStarted.length ? `${notStarted.length} never started` : '',
      ].filter(Boolean);
      this.notices.push({
        kind: 'interrupted',
        message: `A previous run of ${run.start?.agent ?? 'an agent'} in the ${label} was interrupted${parts.length ? `: ${parts.join('; ')}` : ''}. Nothing was retried automatically.`,
      });
    }
    if (!this.dir) return;
    for (const artifact of state.artifacts) {
      if (artifact.type !== 'agent_transcript' || !artifact.run || !artifact.path) continue;
      const parentRun = artifact.message ? state.messageById.get(artifact.message)?.run : undefined;
      const answered = artifact.callId && parentRun ? state.runs.get(parentRun)?.results.has(artifact.callId) : false;
      if (answered) continue;
      const file = path.join(this.dir, artifact.path);
      if (!fs.existsSync(file) && !this.database?.hasThread(transcriptThread(artifact.path))) continue;
      const child = this.openStore(file, transcriptThread(artifact.path), { conversationKind: 'transcript', run: artifact.run });
      try {
        this.recover(child, `transcript ${artifact.path}`);
      } finally {
        child.close();
      }
    }
  }

  /** Starts recording a root-agent run in the main conversation. */
  beginRootRun(node: AgentNode): RunRecorder {
    this.assertOpen();
    const recorder = new StoreRunRecorder(this, this.main, newRunId(), node.id, undefined, undefined);
    this.activeRootRun = recorder.runId;
    return recorder;
  }

  /**
   * Lists a thread between agents among this conversation's artifacts (once
   * per thread file): the interface shows it, and opens it as a conversation.
   */
  noteThread(relPath: string, title: string): void {
    if (this.closed) return;
    if (this.state.artifacts.some((a) => a.type === 'agent_transcript' && a.path === relPath)) return;
    this.main.append({ kind: 'artifact', id: `a${this.main.state.nextSeq}`, type: 'agent_transcript', title, path: relPath });
  }

  /** /clear: later working contexts start after this point; history stays searchable. */
  resetContext(): void {
    this.assertOpen();
    this.main.append({ kind: 'context_reset' });
  }

  /** Starts a temporary mode: what is said until it ends is kept out of the thread (see ModeRecord). Returns its id. */
  startMode(mode: ModeKind): string {
    this.assertOpen();
    if (this.main.state.activeMode) throw new Error('A temporary mode is already on');
    const id = `x${this.main.state.nextSeq}`;
    this.main.append({ kind: 'mode', op: 'start', id, mode });
    return id;
  }

  /** Ends the temporary mode that is on; `summary` is what the agent keeps of it when `resolution` is "summary". */
  endMode(resolution: ModeResolution, summary?: string): void {
    this.assertOpen();
    const active = this.main.state.activeMode;
    if (!active) throw new Error('No temporary mode is on');
    if (resolution === 'summary' && !summary?.trim()) throw new Error('A summary needs text');
    this.main.append({ kind: 'mode', op: 'end', id: active.id, resolution, ...(resolution === 'summary' ? { summary: summary!.trim() } : {}) });
  }

  /** @internal Creates the transcript store for a child run. */
  openTranscript(run: string, parentRun: string, agent: string): { store: ConversationStore; relPath: string | undefined } {
    if (!this.dir) {
      const store = new MemoryConversationStore({ conversationKind: 'transcript', run, parentRun, agent });
      this.transcriptStores.set(run, store);
      return { store, relPath: undefined };
    }
    const relPath = `transcripts/${run}.md`;
    const store = this.openStore(path.join(this.dir, relPath), transcriptThread(relPath), { conversationKind: 'transcript', run, parentRun, agent });
    this.transcriptStores.set(run, store);
    return { store, relPath };
  }

  /** @internal */
  closeTranscript(run: string): void {
    const store = this.transcriptStores.get(run);
    if (store && this.dir) {
      store.close();
      this.transcriptStores.delete(run);
    }
  }

  /** Reads a child transcript (memory transcripts stay available for inspection). */
  transcript(run: string): ConversationState | undefined {
    const live = this.transcriptStores.get(run);
    if (live) return live.state;
    if (!this.dir) return undefined;
    const id = transcriptThread(`transcripts/${run}.md`);
    if (this.database?.hasThread(id)) {
      const records = this.database.records(id);
      return StateClass.from(records, records.map((r) => r.seq), `${this.database.file}#${id}`);
    }
    const file = path.join(this.dir, 'transcripts', `${run}.md`);
    if (!fs.existsSync(file)) return undefined;
    return readConversation(file).state;
  }

  // -------------------------------------------------------------------------
  // Managed files (artifacts and uploads), relative to the state directory.

  /** Absolute path of a managed file, refusing anything outside the state directory. */
  managedPath(rel: string): string | undefined {
    if (!this.dir) return undefined;
    const abs = path.resolve(this.dir, rel);
    const relCheck = path.relative(this.dir, abs);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return undefined;
    return abs;
  }

  private writeManaged(rel: string, data: Buffer): void {
    if (!this.dir) {
      this.memoryFiles.set(rel, data);
      return;
    }
    const abs = this.managedPath(rel);
    if (!abs) throw new ArtifactError(`Refusing to write outside the state directory: ${rel}`);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const fd = fs.openSync(abs, 'wx');
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Reads a managed file; undefined when missing or outside the state directory. */
  readManaged(rel: string): Buffer | undefined {
    if (!this.dir) return this.memoryFiles.get(rel);
    const abs = this.managedPath(rel);
    if (!abs) return undefined;
    try {
      return fs.readFileSync(abs);
    } catch {
      return undefined;
    }
  }

  /** Reads a user attachment's bytes. */
  readAttachment(ref: AttachmentRef): Buffer | undefined {
    if (!ref.path.startsWith('uploads/')) return undefined;
    return this.readManaged(ref.path);
  }

  /** Stores an attachment directly (in-memory conversations and tests; the web server uses up2k). */
  addUpload(name: string, mime: string, data: Buffer): AttachmentRef {
    this.assertOpen();
    const id = `u${randomBytes(8).toString('hex')}`;
    const rel = `uploads/${id}/${safeFilename(name, 'upload')}`;
    this.writeManaged(rel, data);
    return { id, name, mime, path: rel, size: data.length };
  }

  // -------------------------------------------------------------------------
  // Artifacts

  /** Artifacts, newest updated first. */
  artifacts(): ArtifactView[] {
    return [...this.state.artifactViews.values()].sort((a, b) => b.updatedSeq - a.updatedSeq);
  }

  private requireArtifact(id: string): ArtifactView {
    const view = this.state.artifactViews.get(id);
    if (!view) throw new ArtifactError(`There is no artifact "${id}". The <artifacts> index lists the IDs.`);
    return view;
  }

  /** Creates a model artifact: writes revision 1, then records it. */
  createArtifact(input: CreateArtifactInput): ArtifactView {
    this.assertOpen();
    const title = input.title.trim().slice(0, 200) || 'Untitled';
    const filename = safeFilename(input.filename);
    const id = `a${this.state.nextSeq}`;
    const rel = `artifacts/${id}/r1/${filename}`;
    this.writeManaged(rel, Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content, 'utf8'));
    const run = input.run;
    const message = run && input.callId ? this.state.runs.get(run)?.requested.get(input.callId)?.messageId : undefined;
    this.main.append({
      kind: 'artifact',
      id,
      type: input.type ?? artifactTypeFor(filename),
      title,
      path: rel,
      mime: input.mime ?? mimeForFilename(filename),
      ...(run ? { run } : {}),
      ...(message ? { message } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
    });
    return this.state.artifactViews.get(id)!;
  }

  /** Where a file artifact's path is recorded: relative to the project when inside it. */
  private recordedPath(abs: string): string {
    const rel = path.relative(this.configDir, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
    return abs;
  }

  /** Resolves a recorded file path. */
  resolveArtifactFile(recorded: string): string {
    if (path.isAbsolute(recorded)) return recorded;
    const parts = recorded.split('/');
    const file = path.join(this.configDir, ...parts);
    // A view recorded as genui/… before the project's data moved into userdata/ is there now.
    if (parts[0] === GENUI_DIR_NAME && !fs.existsSync(file)) {
      const moved = path.join(path.dirname(this.genuiDir), ...parts);
      if (fs.existsSync(moved)) return moved;
    }
    return file;
  }

  /** The folder GenUI views are written in (userdata/genui). */
  get genuiDir(): string {
    return genuiDirFor(this.configDir);
  }

  /** Where sfa-artifact keeps files an agent made but has no workspace folder for (userdata/artifacts). */
  get artifactsDir(): string {
    return path.join(path.dirname(this.genuiDir), 'artifacts');
  }

  /** The display type of a file artifact: by its folder (GenUI), else by its extension. */
  fileArtifactType(abs: string): string {
    const rel = path.relative(this.genuiDir, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return 'genui';
    return artifactTypeFor(abs);
  }

  /** Records an artifact that is a user's file (shown as it is on disk) or an app on this computer. Nothing is copied. */
  linkArtifact(input: LinkArtifactInput): ArtifactView {
    this.assertOpen();
    if (!input.file === !input.url) throw new ArtifactError('An artifact is either a file or an application address.');
    const title = input.title.trim().slice(0, 200) || 'Untitled';
    const id = `a${this.state.nextSeq}`;
    const run = input.run;
    const message = run && input.callId ? this.state.runs.get(run)?.requested.get(input.callId)?.messageId : undefined;
    this.main.append({
      kind: 'artifact',
      id,
      type: input.type ?? (input.file ? this.fileArtifactType(input.file) : 'app'),
      title,
      ...(input.file ? { file: this.recordedPath(input.file), mime: input.type === 'folder' ? FOLDER_MIME : mimeForFilename(input.file) } : { url: input.url }),
      ...(run ? { run } : {}),
      ...(message ? { message } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
    });
    return this.state.artifactViews.get(id)!;
  }

  /** Retitles or repoints a linked artifact. */
  relinkArtifact(id: string, input: { title?: string; file?: string; url?: string; run?: string; callId?: string }): ArtifactView {
    this.assertOpen();
    const view = this.requireArtifact(id);
    if (view.type === 'agent_transcript') throw new ArtifactError(`Artifact ${id} is a thread between agents and cannot be changed.`);
    const title = input.title?.trim().slice(0, 200);
    const file = input.file ? this.recordedPath(input.file) : undefined;
    this.main.append({
      kind: 'artifact_update',
      artifact: id,
      rev: view.rev + 1,
      ...(title ? { title } : {}),
      ...(file ? { file, mime: view.type === 'folder' ? FOLDER_MIME : mimeForFilename(input.file!) } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.run ? { run: input.run } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
    });
    return this.state.artifactViews.get(id)!;
  }

  /** Writes a new revision of a model artifact and records it. */
  updateArtifact(id: string, input: UpdateArtifactInput): ArtifactView {
    this.assertOpen();
    const view = this.requireArtifact(id);
    if (view.type === 'agent_transcript') throw new ArtifactError(`Artifact ${id} is an agent transcript and cannot be edited.`);
    const rev = view.rev + 1;
    const filename = safeFilename(input.filename ?? (view.path ? path.posix.basename(view.path) : 'artifact.txt'));
    const rel = `artifacts/${id}/r${rev}/${filename}`;
    this.writeManaged(rel, Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content, 'utf8'));
    const title = input.title?.trim().slice(0, 200);
    const mime = mimeForFilename(filename);
    this.main.append({
      kind: 'artifact_update',
      artifact: id,
      rev,
      path: rel,
      ...(title ? { title } : {}),
      ...(mime !== view.mime ? { mime } : {}),
      ...(input.run ? { run: input.run } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
    });
    return this.state.artifactViews.get(id)!;
  }

  /** Pins or unpins an artifact (a user action). No record when nothing changes. */
  setArtifactPinned(id: string, pinned: boolean): ArtifactView {
    this.assertOpen();
    const view = this.requireArtifact(id);
    if (view.pinned !== pinned) this.main.append({ kind: 'artifact_pin', artifact: id, pinned, ...(view.type === 'genui' && pinned && !view.saved ? { saved: true } : {}) });
    return this.state.artifactViews.get(id)!;
  }

  /** Saves a GenUI view to the artifacts or takes it out (unsaving also unpins). No record when nothing changes. */
  setArtifactSaved(id: string, saved: boolean): ArtifactView {
    this.assertOpen();
    const view = this.requireArtifact(id);
    if (view.type !== 'genui') throw new ArtifactError(`Artifact ${id} is not a GenUI view; only views are saved.`);
    if (view.saved !== saved) this.main.append({ kind: 'artifact_pin', artifact: id, pinned: saved ? view.pinned : false, saved });
    return this.state.artifactViews.get(id)!;
  }

  /** Path (relative to the state directory) of a given revision. */
  artifactRevisionPath(id: string, rev?: number): string | undefined {
    const view = this.requireArtifact(id);
    const wanted = rev ?? view.rev;
    if (wanted === view.rev) return view.path;
    if (wanted < 1 || wanted > view.rev) throw new ArtifactError(`Artifact ${id} has revisions 1 to ${view.rev}.`);
    if (wanted === 1) return this.state.artifactById.get(id)?.path;
    let found: string | undefined;
    for (const r of this.state.records) {
      if (r.kind === 'artifact_update' && r.artifact === id && r.rev <= wanted && r.path) found = r.path;
    }
    return found ?? this.state.artifactById.get(id)?.path;
  }

  /** The bytes of an artifact revision (latest by default). */
  artifactContent(id: string, rev?: number): ArtifactContent {
    const view = this.requireArtifact(id);
    if (view.url && !view.file) throw new ArtifactError(`Artifact ${id} is an application (${view.url}), not a file.`);
    if (view.type === 'folder') throw new ArtifactError(`Artifact ${id} is a folder (${view.file ? this.resolveArtifactFile(view.file) : ''}); list it with the shell.`);
    if (view.file) {
      const abs = this.resolveArtifactFile(view.file);
      let data: Buffer;
      try {
        data = fs.readFileSync(abs);
      } catch {
        throw new ArtifactError(`The file of artifact ${id} is missing: ${abs}`);
      }
      return { view, rev: view.rev, filename: path.basename(abs), mime: mimeForFilename(abs), data };
    }
    const rel = this.artifactRevisionPath(id, rev);
    if (!rel) throw new ArtifactError(`Artifact ${id} has no stored content.`);
    const data = this.readManaged(rel);
    if (!data) throw new ArtifactError(`The file for artifact ${id} is missing (${rel}).`);
    const filename = path.posix.basename(rel);
    return { view, rev: rev ?? view.rev, filename, mime: view.type === 'agent_transcript' ? 'text/markdown' : mimeForFilename(filename), data };
  }

  /** Where an artifact's latest revision is stored on disk (undefined for in-memory conversations). */
  artifactFile(id: string): string | undefined {
    const view = this.requireArtifact(id);
    if (view.file) return this.resolveArtifactFile(view.file);
    if (view.url) return undefined;
    if (!this.dir) return undefined;
    const rel = this.artifactRevisionPath(id);
    return rel ? this.managedPath(rel) ?? undefined : undefined;
  }

  /** Paths that agent file tools must never read or write. */
  protectedPaths(): string[] {
    if (!this.main.file || !this.dir) return [];
    const base = path.basename(this.main.file.replace(/#.*$/, ''), path.extname(this.main.file.replace(/#.*$/, '')));
    if (path.basename(this.dir) === STATE_DIR_NAME) return [this.dir];
    return [
      this.main.file,
      path.join(this.dir, `${base}.lock`),
      path.join(this.dir, 'transcripts'),
      path.join(this.dir, 'recovered'),
      path.join(this.dir, 'artifacts'),
      path.join(this.dir, 'uploads'),
      ...(this.database ? [this.database.file, `${this.database.file}-wal`, `${this.database.file}-shm`] : []),
    ];
  }

  /**
   * Converts stored history after the last context reset into provider
   * messages. Tool results are placed directly after the assistant message
   * that requested them; calls without an observed result get a labelled
   * synthetic result so the request stays protocol-valid. Opaque reasoning
   * continuation data is replayed only to the provider and model that
   * produced it.
   */
  history(target: ReplayTarget, fromSeq = this.state.lastResetSeq): ChatMessage[] {
    return toChatMessages(this.state, target, fromSeq, undefined, (ref) => this.readAttachment(ref));
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('The conversation is closed');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.indexer?.stop();
    for (const store of this.transcriptStores.values()) store.close();
    this.transcriptStores.clear();
    this.main.close();
    if (this.ownsDatabase) this.database?.close();
    this.lock?.release();
  }
}

/** Converts stored messages (from `fromSeq` on) into a protocol-valid provider history. */
/** Tool results (and call arguments) longer than this are left out of earlier replies when stubbed. */
export const STUB_MIN_CHARS = 1200;

/**
 * What replaces a long tool result from an earlier reply: the first line or
 * so, its size, and how to get the rest back.
 */
export function stubToolResult(name: string, callId: string, content: string): string {
  const head = content.slice(0, 200).replace(/\s+/g, ' ').trim();
  return `[Output of ${name} from an earlier reply, ${content.length} chars, left out here to save context. It began: "${head}…" sfa-msg output ${callId} shows all of it.]`;
}

/** Long call arguments from an earlier reply, as valid JSON. */
function stubArguments(callId: string, args: string): string {
  return JSON.stringify({ left_out: `${args.length} chars of arguments from an earlier reply; sfa-msg output ${callId} shows them.` });
}

/** A stored tool call and its result, by call id (newest run first). */
export function findToolCall(state: ConversationState, callId: string): { name: string; arguments: string; result?: string } | undefined {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i]!;
    const call = m.role === 'assistant' ? m.toolCalls?.find((c) => c.id === callId) : undefined;
    if (call) return { name: call.name, arguments: call.arguments, result: state.runs.get(m.run)?.results.get(callId)?.content };
  }
  return undefined;
}

export function toChatMessages(
  state: ConversationState,
  target: ReplayTarget,
  fromSeq = 0,
  messages?: readonly MessageRecord[],
  resolveAttachment?: AttachmentResolver,
  /** Earlier replies: long tool results and arguments become short stubs (see stubToolResult). */
  stub = false,
): ChatMessage[] {
  const out: ChatMessage[] = [];
  const list = messages ?? state.messages.filter((m) => m.seq > fromSeq);
  for (const m of list) {
    if (m.role === 'user') {
      const quoted = m.replyTo ? chatMessage(state, m.replyTo)?.text : undefined;
      const msg = userMessageFor(m, resolveAttachment, quoted, m.view ? state.artifactViews.get(m.view) : undefined);
      // In the main conversation the model sees each message's id, for react_to_message and reply_inline.
      if (state.header?.conversationKind === 'main' && !m.event) {
        if (typeof msg.content === 'string') msg.content = `[${m.id}] ${msg.content}`;
        else if (msg.content[0]?.type === 'text') msg.content[0] = { type: 'text', text: `[${m.id}] ${msg.content[0].text}` };
      }
      if (m.note) {
        if (typeof msg.content === 'string') msg.content = `${msg.content}\n\n${m.note}`;
        else msg.content = [...msg.content, { type: 'text', text: m.note }];
      }
      out.push(msg);
    } else if (m.role === 'assistant') {
      const run = state.runs.get(m.run);
      const sameModel = run?.start?.provider === target.provider && run?.start?.model === target.model;
      const msg: AssistantMessage = { role: 'assistant', content: m.content.length > 0 ? m.content : null };
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: stub && c.arguments.length > STUB_MIN_CHARS ? stubArguments(c.id, c.arguments) : c.arguments } }));
      }
      if (sameModel && m.reasoningDetails) msg.reasoning_details = m.reasoningDetails;
      else if (sameModel && m.reasoning) msg.reasoning = m.reasoning;
      out.push(msg);
      const shown: Array<{ callId: string; images: ShownImage[] }> = [];
      for (const call of m.toolCalls ?? []) {
        const result = run?.results.get(call.id);
        if (result) {
          out.push({ role: 'tool', tool_call_id: call.id, content: stub && result.content.length > STUB_MIN_CHARS ? stubToolResult(call.name, call.id, result.content) : result.content });
          if (result.attachments?.length) shown.push({ callId: call.id, images: result.attachments.map((a) => ({ label: a.name, mime: a.mime, data: resolveAttachment?.(a) })) });
        } else {
          const started = run?.started.has(call.id) ?? false;
          out.push({ role: 'tool', tool_call_id: call.id, content: started ? INTERRUPTED_UNKNOWN : INTERRUPTED_NOT_STARTED });
        }
      }
      // Images the calls showed follow their results, as when they ran.
      if (shown.length) out.push(toolImagesMessage(shown));
    }
    // Tool messages are emitted with their assistant message above.
  }
  return out;
}

/** RunRecorder writing to one store (main conversation or a transcript). */
class StoreRunRecorder implements RunRecorder {
  /** callId → assistant message id that requested it. */
  private readonly callMessage = new Map<string, string>();

  constructor(
    private readonly service: ConversationService,
    private readonly store: ConversationStore,
    readonly runId: string,
    private readonly agent: string,
    private readonly parentRun: string | undefined,
    private readonly parentCallId: string | undefined,
  ) {}

  private message(fields: Omit<MessageRecord, 'kind' | 'seq' | 'time' | 'id' | 'run' | 'agent' | 'section'> & { agent?: string }): MessageRecord {
    const state = this.store.state;
    const mode = this.store === this.service.main ? state.activeMode?.id : undefined;
    const section = this.store === this.service.main && fields.role !== 'tool' && !mode ? (state.currentSection ?? undefined) : undefined;
    return this.store.append({
      kind: 'message',
      id: `m${state.nextSeq}`,
      run: this.runId,
      agent: this.agent,
      ...(section ? { section } : {}),
      ...(mode ? { mode } : {}),
      ...fields,
    }) as MessageRecord;
  }

  user(content: string, attachments?: AttachmentRef[], replyTo?: string, event?: 'reaction' | 'resume' | 'schedule' | 'agent', from?: ViewSource, note?: string): string {
    return this.message({
      role: 'user',
      content,
      ...(note ? { note } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(from ? { view: from.view, ...(from.state ? { viewState: from.state } : {}) } : {}),
      ...(event ? { event } : {}),
    }).id;
  }

  boundary(content: string): void {
    this.message({ role: 'user', content, event: 'boundary' });
  }

  note(from: string, content: string): void {
    this.message({ role: 'user', content, event: 'agent', agent: from });
  }

  sent(message: SentFields): string {
    const state = this.store.state;
    const main = this.store === this.service.main;
    const mode = main ? state.activeMode?.id : undefined;
    const section = message.section ?? (main ? (state.currentSection ?? undefined) : undefined);
    const { section: _filed, ...fields } = message;
    const id = `m${state.nextSeq}`;
    this.store.append({
      kind: 'sent',
      id,
      run: this.runId,
      agent: this.agent,
      ...fields,
      ...(section && !mode ? { section } : {}),
      ...(mode ? { mode } : {}),
    });
    return id;
  }

  start(node: AgentNode): void {
    const d = node.definition;
    this.store.append({
      kind: 'run_start',
      run: this.runId,
      agent: this.agent,
      ...(this.parentRun ? { parentRun: this.parentRun, callId: this.parentCallId } : {}),
      provider: d.provider === 'openai-compatible' ? `openai-compatible:${d.providerOptions?.baseUrl}` : d.provider,
      model: d.model,
      ...(d.reasoning ? { reasoning: d.reasoning } : {}),
      config: path.relative(this.service.configDir, node.file).split(path.sep).join('/'),
      configHash: hashDefinition(node),
    });
  }

  assistant(message: AssistantMessage, finishReason: string | null): void {
    const record = this.message({
      role: 'assistant',
      content: message.content ?? '',
      ...(message.tool_calls?.length
        ? { toolCalls: message.tool_calls.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })) }
        : {}),
      ...(message.reasoning_details ? { reasoningDetails: message.reasoning_details } : {}),
      ...(message.reasoning ? { reasoning: message.reasoning } : {}),
      ...(finishReason ? { finish: finishReason } : {}),
    });
    for (const c of message.tool_calls ?? []) this.callMessage.set(c.id, record.id);
  }

  toolStart(callId: string, tool: string): void {
    this.store.append({ kind: 'tool_start', run: this.runId, callId, tool });
  }

  toolResult(message: ToolMessage, tool: string, status: ToolMessageStatus, images?: readonly ToolImage[]): void {
    // Shown images are kept like uploads, so later turns can send them again.
    const attachments = images?.map((i, n) => this.service.addUpload(i.label ?? `image-${n + 1}`, i.mime, i.data));
    this.message({ role: 'tool', content: message.content, callId: message.tool_call_id, tool, status, ...(attachments?.length ? { attachments } : {}) });
  }

  end(result: AgentRunResult): void {
    const usage: Record<string, number> = {};
    for (const [k, v] of Object.entries(result.usage)) if (typeof v === 'number') usage[k] = v;
    this.store.append({
      kind: 'run_end',
      run: this.runId,
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      turns: result.turns,
      ...(Object.keys(usage).length ? { usage } : {}),
    });
    if (this.parentRun) this.service.closeTranscript(this.runId);
  }

}

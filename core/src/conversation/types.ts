/**
 * Types for the SF Agents conversation format, version 1
 * (docs/CONVERSATION-FORMAT.md). Provider-independent: assistant tool calls
 * and reasoning continuation data are stored as opaque values.
 */

export const FORMAT_VERSION = 1;

/** A thread is the persistent conversation between two agents (see agents/threads.ts). */
export type ConversationKind = 'main' | 'transcript' | 'thread';
export type MessageRole = 'user' | 'assistant' | 'tool';
/** 'boundary': SF Agents' own mark in a long run, where a new exchange starts. */
export type MessageEvent = 'reaction' | 'agent' | 'resume' | 'schedule' | 'boundary';
export type ToolMessageStatus = 'ok' | 'error' | 'denied' | 'cancelled' | 'not_started';
export type RunStatus = 'GOAL' | 'ERROR' | 'MAX_TURNS' | 'TIMEOUT' | 'CANCELLED';

export interface StoredToolCall {
  id: string;
  name: string;
  /** Exact argument JSON string sent to the provider. */
  arguments: string;
}

interface RecordBase {
  seq: number;
  time: string;
  /** Unknown fields, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

export interface ConversationHeader extends RecordBase {
  kind: 'conversation';
  v: number;
  id: string;
  conversationKind: ConversationKind;
  run?: string;
  parentRun?: string;
  agent?: string;
}

/** A file the user attached to a message, stored under the state directory. */
export interface AttachmentRef {
  /** `u` + random characters; unique within the conversation directory. */
  id: string;
  /** File name as given by the user (display only). */
  name: string;
  /** Media type, e.g. "image/png" or "text/plain". */
  mime: string;
  /** Path relative to the state directory, e.g. "uploads/u1a2b3c/photo.png". */
  path: string;
  size: number;
}

export interface MessageRecord extends RecordBase {
  kind: 'message';
  id: string;
  run: string;
  role: MessageRole;
  agent: string;
  section?: string;
  /** Written while a temporary mode was on (see ModeRecord): the mode's id. */
  mode?: string;
  content: string;
  toolCalls?: StoredToolCall[];
  reasoning?: string;
  reasoningDetails?: Array<Record<string, unknown>>;
  finish?: string;
  callId?: string;
  tool?: string;
  status?: ToolMessageStatus;
  /** User messages: attached files. */
  attachments?: AttachmentRef[];
  /** User messages: an inline reply to this message (by id). */
  replyTo?: string;
  /** User messages: sent from this GenUI view (an artifact id) by one of its buttons. */
  view?: string;
  /** User messages from a view: its state (JSON) when the message was sent. */
  viewState?: string;
  /**
   * User messages SF Agents wrote, not typed by the person: "reaction" (they
   * reacted to a message), "agent" (another agent's message that reached the
   * agent while it worked; `agent` is the one it is from).
   */
  event?: MessageEvent;
  /**
   * User messages: what SF Agents added when the model first saw the message
   * (read receipts, the current section). Replayed with it every time, so
   * the message stays the same for the provider's prompt cache.
   */
  note?: string;
}

export interface RunStartRecord extends RecordBase {
  kind: 'run_start';
  run: string;
  agent: string;
  parentRun?: string;
  callId?: string;
  provider: string;
  model: string;
  reasoning?: string;
  config: string;
  configHash: string;
}

export interface ToolStartRecord extends RecordBase {
  kind: 'tool_start';
  run: string;
  callId: string;
  tool: string;
}

export interface RunEndRecord extends RecordBase {
  kind: 'run_end';
  run: string;
  status: RunStatus;
  error?: string;
  turns: number;
  usage?: Record<string, number>;
}

export interface SectionRecord extends RecordBase {
  kind: 'section';
  op: 'add' | 'edit';
  section: string;
  rev: number;
  expected: number;
  title?: string;
  /** For edit: null moves to top level; undefined leaves unchanged. */
  parent?: string | null;
  assign?: string[];
  unassign?: string[];
  /**
   * For edit: sections merged into this one. Their messages and subsections
   * move here and they are gone; messages filed under them read as this one.
   */
  merge?: string[];
  current?: boolean;
  /** The agent's summary of the section: what was decided and done, where it stands. */
  summary?: string;
  /** The last message seq the summary covers. */
  summarizedSeq?: number;
}

export interface ArtifactRecord extends RecordBase {
  kind: 'artifact';
  id: string;
  type: string;
  title: string;
  path?: string;
  run?: string;
  message?: string;
  callId?: string;
  /** Media type of the backing file (model-created artifacts). */
  mime?: string;
  /**
   * The user's file the artifact shows (relative to the project directory
   * with "/" separators, or absolute outside it). The artifact is the file:
   * it changes when the file changes.
   */
  file?: string;
  /** Application artifacts: the address of the app (served on this computer). */
  url?: string;
}

/** A new revision of a model-created artifact (the old file is kept). */
export interface ArtifactUpdateRecord extends RecordBase {
  kind: 'artifact_update';
  artifact: string;
  /** Revision number; the artifact record itself is revision 1. */
  rev: number;
  path?: string;
  title?: string;
  mime?: string;
  run?: string;
  callId?: string;
  file?: string;
  url?: string;
}

/** The user pinned or unpinned an artifact, or saved or unsaved a GenUI view (`saved`). */
export interface ArtifactPinRecord extends RecordBase {
  kind: 'artifact_pin';
  artifact: string;
  pinned: boolean;
  /** GenUI views: kept in the artifacts (true) or shown only in the chat (false). */
  saved?: boolean;
}

export interface ContextResetRecord extends RecordBase {
  kind: 'context_reset';
}

/** "aside": the agent sees the thread but nothing said in the mode is kept in it. "fresh": a blank slate (the agent's own instructions and tools only). */
export type ModeKind = 'aside' | 'fresh';
/** What became of a mode's messages: kept in the chat but out of the agent's context, merged into it in full or as a summary, or removed from the chat. */
export type ModeResolution = 'keep' | 'discard' | 'merge' | 'summary';

/** A temporary mode started or ended. Messages written in between carry its id (MessageRecord.mode). */
export interface ModeRecord extends RecordBase {
  kind: 'mode';
  op: 'start' | 'end';
  id: string;
  /** start: which mode. */
  mode?: ModeKind;
  /** end: what became of the messages. */
  resolution?: ModeResolution;
  /** end, "summary": the text the agent sees in place of the messages. */
  summary?: string;
}

/** A question on the card a message to the person shows. */
export interface SentQuestion {
  question: string;
  options?: string[];
  multiple?: boolean;
}

/**
 * Something the agent said with sfa-msg, written when it went through: a
 * message (to the person or another agent), an inline reply, questions, or a
 * reaction. The chat shows these; what the model itself sees of them is the
 * shell call that sent them, so they are not replayed in its context. One
 * shell call can send several.
 */
export interface SentRecord extends RecordBase {
  kind: 'sent';
  /** Shares the numbering of messages ("m12"). */
  id: string;
  op: 'send' | 'react';
  run: string;
  /** The shell call that sent it. */
  callId?: string;
  /** The agent that said it. */
  agent: string;
  /** "user" (the person) or an agent's name. */
  to: string;
  /** To an agent: the key of the thread it went through. */
  thread?: string;
  section?: string;
  /** Sent while a temporary mode was on (see ModeRecord): the mode's id. */
  mode?: string;
  text?: string;
  questions?: SentQuestion[];
  /** An inline reply: the message it answers. A reaction: the message it is on. */
  target?: string;
  /** In a thread between agents: this is the answer (sfa-msg reply), not a question or note on the way. */
  answer?: boolean;
  /** A reaction: the emoji, or null when it was taken back. */
  emoji?: string | null;
}

/** What the runtime gives a recorder for a SentRecord; the recorder fills in the rest. */
export type SentFields = Omit<SentRecord, 'kind' | 'seq' | 'time' | 'id' | 'run' | 'agent' | 'mode'>;

export interface InterruptedRecord extends RecordBase {
  kind: 'interrupted';
  run: string;
  notStarted: string[];
  unknown: string[];
}

export interface RecoveryRecord extends RecordBase {
  kind: 'recovery';
  reason: string;
  savedTo: string;
  bytes: number;
}

export type ConversationRecord =
  | ConversationHeader
  | MessageRecord
  | RunStartRecord
  | ToolStartRecord
  | RunEndRecord
  | SectionRecord
  | ArtifactRecord
  | ArtifactUpdateRecord
  | ArtifactPinRecord
  | ContextResetRecord
  | ModeRecord
  | SentRecord
  | InterruptedRecord
  | RecoveryRecord;

export type RecordKind = ConversationRecord['kind'];

/** A record without the fields the store assigns (seq, time). */
export type NewRecord = ConversationRecord extends infer R
  ? R extends ConversationRecord
    ? Omit<R, 'seq' | 'time'> & { time?: string }
    : never
  : never;

export interface Diagnostic {
  line: number;
  message: string;
}

export class ConversationFormatError extends Error {
  constructor(
    readonly file: string,
    readonly diagnostics: Diagnostic[],
  ) {
    super(`${file}: ${diagnostics.map((d) => `line ${d.line}: ${d.message}`).join('; ')}`);
    this.name = 'ConversationFormatError';
  }
}

/** Result of parsing: complete records plus any unfinished trailing bytes. */
export interface ParsedConversation {
  records: ConversationRecord[];
  /** Byte offset just after the last complete record (and its newline). */
  completeBytes: number;
  /** Present when the file ends inside a record. */
  damagedTail?: { offset: number; line: number; reason: string };
}

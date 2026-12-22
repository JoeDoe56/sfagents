/**
 * In-memory state reconstructed from conversation records, with the
 * semantic validation rules from docs/CONVERSATION-FORMAT.md. Records are
 * applied in order; an invalid record throws and leaves the state unchanged.
 */

import type {
  ArtifactRecord,
  ConversationHeader,
  ConversationRecord,
  InterruptedRecord,
  MessageRecord,
  ModeKind,
  ModeResolution,
  RunEndRecord,
  RunStartRecord,
  SectionRecord,
  SentRecord,
} from './types.js';
import { ConversationFormatError } from './types.js';

export interface SectionState {
  id: string;
  title: string;
  parent: string | null;
  createdSeq: number;
  summary?: string;
  summarizedSeq?: number;
}

/** A temporary mode (see ModeRecord). */
export interface ModeState {
  id: string;
  mode: ModeKind;
  startSeq: number;
  endSeq?: number;
  endTime?: string;
  resolution?: ModeResolution;
  summary?: string;
  startTime: string;
}

export interface RunState {
  id: string;
  start?: RunStartRecord;
  end?: RunEndRecord;
  /** callId → requesting assistant message. */
  requested: Map<string, { name: string; messageId: string }>;
  started: Set<string>;
  results: Map<string, MessageRecord>;
  interrupted?: InterruptedRecord;
}

/** Current view of an artifact: its latest revision and pin state. */
export interface ArtifactView {
  id: string;
  type: string;
  title: string;
  /** Latest revision's path (relative to the state directory or the config directory). */
  path?: string;
  mime?: string;
  rev: number;
  pinned: boolean;
  /** GenUI views only: kept in the artifacts (they otherwise show only in the chat). */
  saved: boolean;
  createdSeq: number;
  createdTime: string;
  updatedSeq: number;
  updatedTime: string;
  run?: string;
  message?: string;
  callId?: string;
  /** A user file the artifact shows (see ArtifactRecord.file). */
  file?: string;
  /** An application's address (application artifacts). */
  url?: string;
}

export class SemanticError extends Error {}

export class ConversationState {
  header?: ConversationHeader;
  readonly records: ConversationRecord[] = [];
  readonly messages: MessageRecord[] = [];
  readonly messageById = new Map<string, MessageRecord>();
  /** What the agent said with sfa-msg, by message id (they share the numbering). */
  readonly sentById = new Map<string, SentRecord>();
  /** The same, by the shell call that sent them (`<run>:<call id>`); one call can send several. */
  readonly sentByCall = new Map<string, SentRecord[]>();
  readonly sections = new Map<string, SectionState>();
  /** Explicit (re)assignments: message ID → section ID, or null for unassigned. */
  readonly assignment = new Map<string, string | null>();
  currentSection: string | null = null;
  structureRevision = 0;
  /** Sections merged into another: merged ID → the section it went into. */
  readonly merged = new Map<string, string>();
  /** Sections ever added (IDs are never reused, even after a merge). */
  private sectionsAdded = 0;
  readonly runs = new Map<string, RunState>();
  readonly artifacts: ArtifactRecord[] = [];
  readonly artifactById = new Map<string, ArtifactRecord>();
  /** Latest revision and pin state per artifact, in creation order. */
  readonly artifactViews = new Map<string, ArtifactView>();
  /** seq of the last context_reset (0 when none). */
  lastResetSeq = 0;
  /** Temporary modes, by id, and the one that is on now. */
  readonly modes = new Map<string, ModeState>();
  activeMode: ModeState | null = null;

  get nextSeq(): number {
    return this.records.length + 1;
  }

  /** The section a message belongs to, or undefined when unassigned. */
  sectionOf(messageId: string): string | undefined {
    const filed = this.assignment.has(messageId) ? (this.assignment.get(messageId) ?? undefined) : (this.messageById.get(messageId) ?? this.sentById.get(messageId))?.section;
    return filed === undefined ? undefined : this.liveSection(filed);
  }

  /** A section ID, followed through merges to the section that holds it now. */
  liveSection(id: string): string {
    let cur = id;
    for (let i = 0; i < 10_000 && this.merged.has(cur); i++) cur = this.merged.get(cur)!;
    return cur;
  }

  /** True for messages that are part of the main thread: not written in a mode, or in one that was merged. */
  countsAsMain(m: MessageRecord): boolean {
    if (!m.mode) return true;
    const mode = this.modes.get(m.mode);
    return mode?.resolution === 'merge';
  }

  /**
   * The messages after `fromSeq` that the agent sees. Normally the main thread; in "aside" that and
   * what was said in the aside; in "fresh" only what was said in it. A mode ended with a summary
   * leaves a short note where it was.
   */
  contextMessages(fromSeq: number): MessageRecord[] {
    const active = this.activeMode;
    if (active?.mode === 'fresh') return this.messages.filter((m) => m.seq > fromSeq && m.mode === active.id);
    const out = this.messages.filter((m) => m.seq > fromSeq && (this.countsAsMain(m) || (active !== null && m.mode === active.id)));
    const notes: MessageRecord[] = [];
    for (const mode of this.modes.values()) {
      if (mode.resolution !== 'summary' || !mode.summary || (mode.endSeq ?? 0) <= fromSeq) continue;
      notes.push({
        kind: 'message',
        seq: mode.endSeq!,
        time: mode.endTime ?? mode.startTime,
        id: `mode-${mode.id}`,
        run: '',
        role: 'user',
        agent: 'sfagents',
        event: 'agent',
        content: `[A side conversation (${mode.mode}) was held and ended. It was not added to the thread; this is its summary: ${mode.summary}]`,
      });
    }
    return notes.length ? [...out, ...notes].sort((a, b) => a.seq - b.seq) : out;
  }

  /** What the agent said with sfa-msg, in the shape of a message (search, listings). */
  sentAsMessage(id: string): MessageRecord | undefined {
    const s = this.sentById.get(id);
    const content = s?.op !== 'send' ? undefined : s.text?.trim() ? s.text : s.questions?.map((q) => q.question).join('\n');
    if (!s || !content) return undefined;
    return {
      kind: 'message',
      seq: s.seq,
      time: s.time,
      id: s.id,
      run: s.run,
      agent: s.agent,
      role: 'assistant',
      content,
      ...(s.section ? { section: s.section } : {}),
      ...(s.mode ? { mode: s.mode } : {}),
    };
  }

  nextSectionId(): string {
    return `s${this.sectionsAdded + 1}`;
  }

  /** Ancestors from the root down to (not including) the section. */
  ancestors(sectionId: string): SectionState[] {
    const chain: SectionState[] = [];
    let cur = this.sections.get(sectionId)?.parent ?? null;
    while (cur) {
      const s = this.sections.get(cur);
      if (!s) break;
      chain.unshift(s);
      cur = s.parent;
    }
    return chain;
  }

  private run(id: string): RunState {
    let r = this.runs.get(id);
    if (!r) {
      r = { id, requested: new Map(), started: new Set(), results: new Map() };
      this.runs.set(id, r);
    }
    return r;
  }

  /** Validates a record against the current state without applying it. */
  check(record: ConversationRecord): void {
    const fail = (message: string): never => {
      throw new SemanticError(message);
    };
    if (record.kind === 'conversation') {
      if (this.records.length > 0) fail('only the first record may be a conversation header');
      return;
    }
    if (!this.header) fail('the first record must be a conversation header');
    switch (record.kind) {
      case 'message': {
        if (this.messageById.has(record.id)) fail(`duplicate message id ${record.id}`);
        if (record.section !== undefined && !this.sections.has(record.section)) fail(`message ${record.id} names unknown section ${record.section}`);
        if (record.role === 'tool') {
          const run = this.runs.get(record.run);
          const requested = run?.requested.get(record.callId!);
          if (!requested) fail(`tool result ${record.id} answers call ${record.callId}, which no assistant message in run ${record.run} requested`);
          if (run!.results.has(record.callId!)) fail(`call ${record.callId} already has a result`);
        }
        if (record.role === 'assistant') {
          const ids = new Set<string>();
          for (const c of record.toolCalls ?? []) {
            if (ids.has(c.id) || this.runs.get(record.run)?.requested.has(c.id)) fail(`duplicate tool call id ${c.id} in run ${record.run}`);
            ids.add(c.id);
          }
        }
        return;
      }
      case 'run_start':
        if (this.runs.get(record.run)?.start) fail(`run ${record.run} started twice`);
        return;
      case 'tool_start': {
        const run = this.runs.get(record.run);
        if (!run?.start) fail(`tool_start for unknown run ${record.run}`);
        if (!run!.requested.has(record.callId)) fail(`tool_start for call ${record.callId}, which run ${record.run} never requested`);
        if (run!.started.has(record.callId)) fail(`call ${record.callId} started twice`);
        return;
      }
      case 'run_end': {
        const run = this.runs.get(record.run);
        if (!run?.start) fail(`run_end for unknown run ${record.run}`);
        if (run!.end) fail(`run ${record.run} ended twice`);
        return;
      }
      case 'sent':
        if (this.messageById.has(record.id) || this.sentById.has(record.id)) fail(`duplicate message id ${record.id}`);
        if (!this.runs.get(record.run)?.start) fail(`sent record for unknown run ${record.run}`);
        if (record.section !== undefined && !this.sections.has(record.section)) fail(`message ${record.id} names unknown section ${record.section}`);
        return;
      case 'interrupted':
        if (!this.runs.get(record.run)?.start) fail(`interrupted record for unknown run ${record.run}`);
        return;
      case 'artifact_update': {
        const view = this.artifactViews.get(record.artifact);
        if (!view) fail(`artifact_update for unknown artifact ${record.artifact}`);
        if (record.rev !== view!.rev + 1) fail(`artifact ${record.artifact} revision ${record.rev} does not follow revision ${view!.rev}`);
        return;
      }
      case 'artifact_pin':
        if (!this.artifactViews.has(record.artifact)) fail(`artifact_pin for unknown artifact ${record.artifact}`);
        return;
      case 'mode':
        if (record.op === 'start') {
          if (this.activeMode) fail(`mode ${record.id} started while ${this.activeMode.id} is on`);
          if (this.modes.has(record.id)) fail(`duplicate mode id ${record.id}`);
          if (record.mode !== 'aside' && record.mode !== 'fresh') fail(`mode ${record.id} needs a mode of "aside" or "fresh"`);
        } else {
          if (this.activeMode?.id !== record.id) fail(`mode ${record.id} ended but it is not on`);
          if (!record.resolution) fail(`mode ${record.id} ended without a resolution`);
        }
        return;
      case 'section':
        this.checkSection(record);
        return;
      case 'artifact':
        if (this.artifactById.has(record.id)) fail(`duplicate artifact id ${record.id}`);
        if (record.message !== undefined && !this.messageById.has(record.message)) fail(`artifact ${record.id} names unknown message ${record.message}`);
        return;
      default:
        return;
    }
  }

  private checkSection(record: SectionRecord): void {
    const fail = (message: string): never => {
      throw new SemanticError(message);
    };
    if (record.rev !== this.structureRevision + 1) fail(`section record revision ${record.rev} does not follow ${this.structureRevision}`);
    if (record.op === 'add') {
      if (this.sections.has(record.section)) fail(`section ${record.section} already exists`);
      if (!/^s[0-9]+$/.test(record.section)) fail(`section ids look like s<number>, got ${record.section}`);
    } else if (!this.sections.has(record.section)) {
      fail(`edit of unknown section ${record.section}`);
    }
    if (record.title !== undefined && record.title.trim() === '') fail('section titles must not be empty');
    if (record.parent !== undefined && record.parent !== null) {
      if (!this.sections.has(record.parent)) fail(`unknown parent section ${record.parent}`);
      // Cycle check: the new parent must not be the section or one of its descendants.
      let cur: string | null = record.parent;
      while (cur) {
        if (cur === record.section) fail(`moving ${record.section} under ${record.parent} would create a cycle`);
        cur = this.sections.get(cur)?.parent ?? null;
      }
    }
    if (record.merge?.length) {
      if (record.op !== 'edit') fail('only an edit can merge sections');
      for (const id of record.merge) {
        if (id === record.section) fail(`section ${id} cannot be merged into itself`);
        if (!this.sections.has(id)) fail(`cannot merge unknown section ${id}`);
        // The target must not sit inside a section merged into it.
        let cur: string | null = record.parent !== undefined ? record.parent : (this.sections.get(record.section)?.parent ?? null);
        for (let c: string | null = record.section; c; c = this.sections.get(c)?.parent ?? null) if (c === id) fail(`${record.section} is inside ${id}; merge ${record.section} into ${id} instead`);
        while (cur) {
          if (cur === id) fail(`${record.section} would end up inside ${id}, which is merged into it`);
          cur = this.sections.get(cur)?.parent ?? null;
        }
      }
    }
    for (const id of [...(record.assign ?? []), ...(record.unassign ?? [])]) {
      if (this.sentById.has(id)) continue;
      const m = this.messageById.get(id);
      if (!m) fail(`unknown message ${id}`);
      if (m!.role === 'tool') fail(`${id} is a tool result; assign the assistant message that requested it`);
    }
  }

  /** Validates and applies a record. */
  apply(record: ConversationRecord): void {
    this.check(record);
    this.records.push(record);
    switch (record.kind) {
      case 'conversation':
        this.header = record;
        break;
      case 'message': {
        this.messages.push(record);
        this.messageById.set(record.id, record);
        const run = this.run(record.run);
        if (record.role === 'assistant') {
          for (const c of record.toolCalls ?? []) run.requested.set(c.id, { name: c.name, messageId: record.id });
        }
        if (record.role === 'tool') run.results.set(record.callId!, record);
        break;
      }
      case 'sent':
        this.sentById.set(record.id, record);
        if (record.callId) {
          const key = `${record.run}:${record.callId}`;
          const list = this.sentByCall.get(key);
          if (list) list.push(record);
          else this.sentByCall.set(key, [record]);
        }
        break;
      case 'run_start':
        this.run(record.run).start = record;
        break;
      case 'tool_start':
        this.run(record.run).started.add(record.callId);
        break;
      case 'run_end':
        this.run(record.run).end = record;
        break;
      case 'interrupted':
        this.run(record.run).interrupted = record;
        break;
      case 'section': {
        if (record.op === 'add') {
          this.sections.set(record.section, {
            id: record.section,
            title: record.title!,
            parent: record.parent ?? null,
            createdSeq: record.seq,
          });
        } else {
          const s = this.sections.get(record.section)!;
          if (record.title !== undefined) s.title = record.title;
          if (record.summary !== undefined) {
            s.summary = record.summary;
            s.summarizedSeq = record.summarizedSeq;
          }
          if (record.parent !== undefined) s.parent = record.parent;
          // Merged sections hand their messages and subsections to this one.
          for (const id of record.merge ?? []) {
            for (const child of this.sections.values()) if (child.parent === id) child.parent = record.section;
            this.sections.delete(id);
            this.merged.set(id, record.section);
            if (this.currentSection === id) this.currentSection = record.section;
          }
        }
        if (record.op === 'add') this.sectionsAdded++;
        for (const id of record.assign ?? []) this.assignment.set(id, record.section);
        for (const id of record.unassign ?? []) {
          if (this.sectionOf(id) === record.section) this.assignment.set(id, null);
        }
        if (record.current === true || (record.op === 'add' && record.current !== false)) this.currentSection = record.section;
        this.structureRevision = record.rev;
        break;
      }
      case 'artifact':
        this.artifacts.push(record);
        this.artifactById.set(record.id, record);
        this.artifactViews.set(record.id, {
          id: record.id,
          type: record.type,
          title: record.title,
          path: record.path,
          mime: record.mime,
          rev: 1,
          pinned: false,
          saved: false,
          createdSeq: record.seq,
          createdTime: record.time,
          updatedSeq: record.seq,
          updatedTime: record.time,
          run: record.run,
          message: record.message,
          callId: record.callId,
          ...(record.file ? { file: record.file } : {}),
          ...(record.url ? { url: record.url } : {}),
        });
        break;
      case 'artifact_update': {
        const view = this.artifactViews.get(record.artifact)!;
        view.rev = record.rev;
        if (record.path !== undefined) view.path = record.path;
        if (record.title !== undefined) view.title = record.title;
        if (record.mime !== undefined) view.mime = record.mime;
        if (record.file !== undefined) view.file = record.file;
        if (record.url !== undefined) view.url = record.url;
        view.updatedSeq = record.seq;
        view.updatedTime = record.time;
        break;
      }
      case 'artifact_pin': {
        const view = this.artifactViews.get(record.artifact)!;
        view.pinned = record.pinned;
        if (record.saved !== undefined) view.saved = record.saved;
        break;
      }
      case 'context_reset':
        this.lastResetSeq = record.seq;
        break;
      case 'mode':
        if (record.op === 'start') {
          const mode: ModeState = { id: record.id, mode: record.mode!, startSeq: record.seq, startTime: record.time };
          this.modes.set(record.id, mode);
          this.activeMode = mode;
        } else {
          const mode = this.modes.get(record.id)!;
          mode.endSeq = record.seq;
          mode.endTime = record.time;
          mode.resolution = record.resolution;
          if (record.summary) mode.summary = record.summary;
          this.activeMode = null;
        }
        break;
      default:
        break;
    }
  }

  /** Builds state from parsed records, converting semantic errors to line diagnostics. */
  static from(records: readonly ConversationRecord[], lines: readonly number[], file: string): ConversationState {
    const state = new ConversationState();
    const diagnostics: Array<{ line: number; message: string }> = [];
    records.forEach((r, i) => {
      try {
        state.apply(r);
      } catch (error) {
        if (!(error instanceof SemanticError)) throw error;
        diagnostics.push({ line: lines[i] ?? 0, message: error.message });
        // Keep going so every problem is reported; skip the invalid record.
      }
    });
    if (diagnostics.length) throw new ConversationFormatError(file, diagnostics);
    return state;
  }

  /** Runs that started but never ended and were not already marked interrupted. */
  unfinishedRuns(): RunState[] {
    return [...this.runs.values()].filter((r) => r.start && !r.end && !r.interrupted);
  }
}

/**
 * An agent's long-term memory: one plain-text file per agent, shared by all
 * of its copies, kept in the project's data folder as memory/<agent>.txt.
 * Writes carry a revision: a write made against a stale revision is refused,
 * so two copies writing at once can't lose each other's changes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isAgentName } from '../agents/definition.js';
import { writeFileAtomic } from '../settings/home.js';

export const MEMORY_DIR_NAME = 'memory';
/** About 8 KB to start; near the cap the agent is told to condense it. */
export const MEMORY_CAP_BYTES = 8 * 1024;

export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
}

export interface MemorySnapshot {
  text: string;
  revision: number;
  bytes: number;
  capBytes: number;
}

function agentFile(dataDir: string, agent: string): string {
  if (!isAgentName(agent)) throw new MemoryError(`Not an agent id: ${agent}`);
  return path.join(dataDir, MEMORY_DIR_NAME, `${agent}.txt`);
}

/** The revision is kept beside the text, in a small sidecar file. */
function revisionFile(file: string): string {
  return `${file}.rev`;
}

export class AgentMemory {
  private readonly file: string;

  constructor(dataDir: string, readonly agent: string) {
    this.file = agentFile(dataDir, agent);
  }

  /** The text and its revision (0 and empty when nothing was written yet). */
  show(): MemorySnapshot {
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { text, revision: this.revision(), bytes: Buffer.byteLength(text, 'utf8'), capBytes: MEMORY_CAP_BYTES };
  }

  /** Appends a passage (a new line after the existing text). */
  add(text: string, expectedRevision?: number): MemorySnapshot {
    const current = this.show();
    const addition = text.replace(/\s+$/, '');
    if (!addition) throw new MemoryError('Nothing to add.');
    const next = current.text && !current.text.endsWith('\n') ? `${current.text}\n${addition}\n` : `${current.text}${addition}\n`;
    return this.write(next, expectedRevision ?? current.revision);
  }

  /** Replaces exactly one occurrence of `oldText`; zero or several matches are an error. */
  edit(oldText: string, newText: string, expectedRevision?: number): MemorySnapshot {
    if (!oldText) throw new MemoryError('Give the passage to replace.');
    const current = this.show();
    const count = current.text.split(oldText).length - 1;
    if (count !== 1) throw new MemoryError(count === 0 ? 'The passage was not found in memory.' : `The passage matches ${count} places; give a longer one that matches once.`);
    return this.write(current.text.replace(oldText, () => newText), expectedRevision ?? current.revision);
  }

  /** Rewrites the whole file. The revision must be the one last read. */
  write(text: string, expectedRevision: number): MemorySnapshot {
    const current = this.revision();
    if (expectedRevision !== current) throw new MemoryError(`Memory changed (revision ${current}, you had ${expectedRevision}). Read it again and retry.`);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MEMORY_CAP_BYTES) throw new MemoryError(`Memory is ${bytes} bytes; the cap is ${MEMORY_CAP_BYTES}. Condense it first.`);
    writeFileAtomic(this.file, text);
    const revision = current + 1;
    writeFileAtomic(revisionFile(this.file), String(revision));
    return { text, revision, bytes, capBytes: MEMORY_CAP_BYTES };
  }

  private revision(): number {
    try {
      const n = Number(fs.readFileSync(revisionFile(this.file), 'utf8'));
      return Number.isInteger(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }
}

/** The "Memory" block for a request, or '' when there is nothing in memory. */
export function memoryBlock(dataDir: string, agent: string): string {
  const { text } = new AgentMemory(dataDir, agent).show();
  const near = Buffer.byteLength(text, 'utf8') > MEMORY_CAP_BYTES * 0.9 ? '\nMemory is near its size cap: condense it with sfa-msg memory write.' : '';
  return [
    '<memory>',
    'Your long-term memory, shared by every copy of you and kept across conversations. Add to it with sfa-msg memory add when you learn something that will matter later: lasting facts, the person\'s preferences, project conventions, lessons from mistakes. Not the current task (that goes in the plan), and never secrets.' + near,
    text.trimEnd() || '(empty so far)',
    '</memory>',
  ].join('\n');
}

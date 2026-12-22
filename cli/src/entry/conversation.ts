/**
 * Conversation selection for `start` and `run`, and the
 * `sfagents conversation …` inspection commands.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  formatThreadSearch,
  searchThreads,
  Embedder,
  SearchIndexer,
  ConversationFormatError,
  ConversationLockedError,
  ConversationDatabase,
  conversationDatabaseFor,
  readStoredConversation,
  serializeConversation,
  ConversationService,
  ConversationStorageError,
  defaultConversationFile,
  fetchSection,
  forceUnlock,
  formatSectionPage,
  listSections,
  getErrorMessage,
  readLock,
  stripAnsiAndControl,
  type AgentTree,
  type ConversationState,
} from '@sfagents/core';
import { createStyle } from '../terminal/style.js';

export interface ConversationFlags {
  conversation?: string;
  ephemeral?: boolean;
  persist?: boolean;
}

export class ConversationSelectionError extends Error {}

/**
 * `start` uses the project's persistent conversation unless --ephemeral;
 * `run` is ephemeral unless --persist or --conversation is given.
 */
export function selectConversationFile(mode: 'start' | 'run', flags: ConversationFlags, configDir: string, cwd = process.cwd()): string | undefined {
  if (flags.ephemeral && (flags.conversation || flags.persist)) {
    throw new ConversationSelectionError('--ephemeral cannot be combined with --conversation or --persist.');
  }
  if (flags.conversation) return path.resolve(cwd, flags.conversation);
  if (flags.ephemeral) return undefined;
  if (mode === 'start' || flags.persist) return defaultConversationFile(configDir);
  return undefined;
}

/** Opens the selected conversation or returns a printable error. */
export function openConversation(file: string, tree: AgentTree): ConversationService | Error {
  try {
    // The conversation database sits next to the conversation file (imported from it once).
    // Phase 1's per-user-folder step moves both to the SF Agents home.
    const db = ConversationDatabase.open(conversationDatabaseFor(file));
    try {
      const service = ConversationService.open(file, { configDir: tree.configDir, database: db, ownsDatabase: true });
      // Semantic search: messages are embedded in the background (SFAGENTS_SEMANTIC_SEARCH=0 turns it off).
      if (db.vectors && process.env['SFAGENTS_SEMANTIC_SEARCH'] !== '0') {
        const embedder = new Embedder();
        service.embedder = embedder;
        service.indexer = new SearchIndexer(db, embedder);
      }
      return service;
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof ConversationLockedError || error instanceof ConversationFormatError || error instanceof ConversationStorageError) return error;
    return new Error(`Could not open the conversation ${file}: ${getErrorMessage(error)}`);
  }
}

export function conversationFileFor(flags: ConversationFlags, configDir: string): string {
  return flags.conversation ? path.resolve(flags.conversation) : defaultConversationFile(configDir);
}

function lockPathFor(file: string): string {
  return path.join(path.dirname(file), `${path.basename(file, '.md')}.lock`);
}

export async function conversationCommand(
  sub: string | undefined,
  args: string[],
  tree: AgentTree,
  flags: ConversationFlags & { yes?: boolean; page?: string },
  streams: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream },
): Promise<number> {
  const file = conversationFileFor(flags, tree.configDir);
  const style = createStyle(streams.stdout as NodeJS.WriteStream);
  if (sub === 'unlock') {
    const lockPath = lockPathFor(file);
    if (!fs.existsSync(lockPath)) {
      streams.stdout.write(`No lock at ${lockPath}.\n`);
      return 0;
    }
    const holder = readLock(lockPath);
    streams.stdout.write(`Lock ${lockPath}\n  held by: ${holder ? `process ${holder.pid} on ${holder.host} since ${holder.started}` : '(unreadable)'}\n`);
    let confirmed = flags.yes === true;
    if (!confirmed && process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: streams.stdout as NodeJS.WritableStream });
      const answer = await new Promise<string>((resolve) => rl.question('Remove it? Only do this if that SF Agents session is no longer running. Type "yes": ', resolve));
      rl.close();
      confirmed = answer.trim().toLowerCase() === 'yes';
    }
    if (!confirmed) {
      streams.stderr.write('Not removed. Re-run with --yes to remove without a prompt.\n');
      return 1;
    }
    forceUnlock(lockPath);
    streams.stdout.write('Lock removed.\n');
    return 0;
  }

  let state: ConversationState;
  let damagedTail: string | undefined;
  let source: string;
  try {
    const stored = readStoredConversation(file);
    if (!stored) {
      streams.stderr.write(`No conversation at ${file} yet. "sfagents start" creates it.\n`);
      return 1;
    }
    ({ state, damagedTail, source } = stored);
  } catch (error) {
    streams.stderr.write(`${getErrorMessage(error)}\n`);
    return 2;
  }

  switch (sub) {
    case undefined:
    case 'info': {
      const userMsgs = state.messages.filter((m) => m.role === 'user').length;
      const runs = [...state.runs.values()];
      const missing = [...state.artifactViews.values()].filter((a) => a.path && !fs.existsSync(path.resolve(path.dirname(file), a.path)));
      const holder = readLock(lockPathFor(file));
      const lines = [
        `${style.bold('Conversation')} ${source}`,
        `  id: ${state.header?.id}   records: ${state.records.length}   last activity: ${state.records[state.records.length - 1]?.time ?? '-'}`,
        `  messages: ${state.messages.length} (${userMsgs} from the user)   sections: ${state.sections.size}   artifacts: ${state.artifacts.length}${missing.length ? style.yellow(` (${missing.length} missing)`) : ''}`,
        `  runs: ${runs.length}   interrupted: ${runs.filter((r) => r.interrupted).length}   unfinished: ${runs.filter((r) => r.start && !r.end && !r.interrupted).length}`,
        `  lock: ${holder ? `held by process ${holder.pid} on ${holder.host}` : 'free'}`,
      ];
      if (damagedTail) lines.push(style.yellow(`  damaged ending: ${damagedTail} (recovered automatically when the conversation is next opened)`));
      streams.stdout.write(lines.join('\n') + '\n');
      return 0;
    }
    case 'sections': {
      const page = flags.page ? Number(flags.page) : undefined;
      streams.stdout.write(`${stripAnsiAndControl(formatSectionPage(listSections(state, { page, pageSize: 200 })))}\n`);
      return 0;
    }
    case 'show': {
      const target = args[0];
      if (!target) {
        streams.stderr.write('Usage: sfagents conversation show <section id|unassigned|message id> [--page N]\n');
        return 2;
      }
      const message = state.messageById.get(target);
      if (message) {
        streams.stdout.write(`[${message.id}] ${message.role}${message.tool ? `:${message.tool}` : ''} · ${message.agent} · ${message.time}\n${stripAnsiAndControl(message.content)}\n`);
        return 0;
      }
      try {
        const r = fetchSection(state, target, { page: flags.page ? Number(flags.page) : undefined, pageChars: 30_000 });
        streams.stdout.write(`${stripAnsiAndControl(r.text)}\n`);
        return 0;
      } catch (error) {
        streams.stderr.write(`${getErrorMessage(error)}\n`);
        return 1;
      }
    }
    case 'search': {
      const query = args.join(' ');
      if (!query.trim()) {
        streams.stderr.write('Usage: sfagents conversation search <words…> [--page N]\n');
        return 2;
      }
      try {
        // The same search the agents run: the database's word index (and vectors when the model is here).
        const dbFile = conversationDatabaseFor(file);
        const db = fs.existsSync(dbFile) && source.startsWith(dbFile) ? ConversationDatabase.open(dbFile) : undefined;
        const embedder = db?.vectors && process.env['SFAGENTS_SEMANTIC_SEARCH'] !== '0' ? new Embedder() : undefined;
        try {
          const r = await searchThreads([{ id: 'main', label: 'user', state }], query, { page: flags.page ? Number(flags.page) : undefined, pageSize: 20, database: db, embedder });
          streams.stdout.write(`${stripAnsiAndControl(formatThreadSearch(query, r, false))}\n`);
        } finally {
          db?.close();
        }
        return 0;
      } catch (error) {
        streams.stderr.write(`${getErrorMessage(error)}\n`);
        return 1;
      }
    }
    case 'artifacts': {
      if (state.artifacts.length === 0) {
        streams.stdout.write('No artifacts.\n');
        return 0;
      }
      for (const a of state.artifactViews.values()) {
        const exists = a.path ? fs.existsSync(path.resolve(path.dirname(file), a.path)) : true;
        const extra = `${a.rev > 1 ? `  rev ${a.rev}` : ''}${a.pinned ? '  pinned' : ''}`;
        streams.stdout.write(`${a.id}  ${a.type}  ${stripAnsiAndControl(a.title)}${extra}${a.path ? `  ${a.path}${exists ? '' : style.yellow(' (missing)')}` : ''}\n`);
      }
      return 0;
    }
    case 'export': {
      // Markdown for reading and debugging; the database stays the source of truth.
      if (!args[0]) {
        streams.stdout.write(serializeConversation(state.records));
        return 0;
      }
      const folder = path.resolve(args[0]);
      const dbFile = conversationDatabaseFor(file);
      let db: ConversationDatabase | undefined;
      try {
        if (fs.existsSync(folder) && (!fs.statSync(folder).isDirectory() || fs.readdirSync(folder).length)) {
          streams.stderr.write(`${folder} already exists and is not an empty folder. Give a new one.\n`);
          return 1;
        }
        db = fs.existsSync(dbFile) && source.startsWith(dbFile) ? ConversationDatabase.open(dbFile) : undefined;
        const threads = db ? db.threads().map((t) => ({ id: t.id, records: db!.records(t.id) })) : [{ id: 'main', records: state.records }];
        fs.mkdirSync(folder, { recursive: true });
        const used = new Set<string>();
        for (const t of threads) {
          const base = t.id.replace(/[^A-Za-z0-9_.-]+/g, '_');
          let name = `${base}.md`;
          for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}.md`;
          used.add(name.toLowerCase());
          fs.writeFileSync(path.join(folder, name), serializeConversation(t.records), { flag: 'wx' });
        }
        streams.stdout.write(`Exported ${threads.length} conversation${threads.length === 1 ? '' : 's'} to ${folder}\n`);
        return 0;
      } catch (error) {
        streams.stderr.write(`${getErrorMessage(error)}\n`);
        return 1;
      } finally {
        db?.close();
      }
    }
    default:
      streams.stderr.write(`Unknown command "conversation ${sub}". Commands: info, sections, show, search, artifacts, export, unlock.\n`);
      return 2;
  }
}

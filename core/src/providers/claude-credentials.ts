/**
 * A full Claude sign-in (`claude auth login`) kept in the OS keyring.
 *
 * Claude Code on Windows and Linux keeps its sign-in only in a file,
 * <config dir>/.credentials.json, and refreshes it there (the refresh token
 * changes at each refresh). SF Agents keeps the file's contents in the
 * keyring instead and writes the file into the provider's private config
 * folder only while a Claude Code process runs:
 *
 * - the first run that starts writes it from the keyring;
 * - runs that overlap share it (a count per folder, for the whole process);
 * - when the last one ends, the file is read back (Claude Code may have
 *   refreshed it), stored in the keyring when it is newer, and deleted;
 * - a file left behind by a crash is taken back the same way the next time.
 *
 * The folder is inside SF Agents' own folder, which no agent container can
 * see (it is hidden from every container's mounts).
 *
 * A sign-in made with `claude setup-token` has the inference scope only, so
 * the plan usage that Claude Code reads with the profile scope never comes;
 * this sign-in has every scope Claude Code asks for.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../settings/home.js';

export const CLAUDE_CREDENTIALS_FILE = '.credentials.json';

/** Reads and writes the stored contents of the credentials file (the keyring). */
export interface ClaudeCredentialStore {
  get(): Promise<string | null>;
  set(credentials: string): Promise<void>;
}

/** What `claudeAiOauth` holds; only the fields SF Agents looks at. */
interface OAuthFields {
  accessToken?: unknown;
  refreshToken?: unknown;
  expiresAt?: unknown;
  scopes?: unknown;
  subscriptionType?: unknown;
}

function oauth(text: string | null | undefined): OAuthFields | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { claudeAiOauth?: OAuthFields };
    const o = parsed?.claudeAiOauth;
    return o && typeof o === 'object' && typeof o.accessToken === 'string' && o.accessToken ? o : null;
  } catch {
    return null;
  }
}

/** True when `text` is a credentials file with a Claude sign-in in it. */
export function isClaudeCredentials(text: string | null | undefined): text is string {
  return oauth(text) !== null;
}

/** The plan the sign-in is for ("max", "pro"…), when the file says. */
export function claudeCredentialsPlan(text: string): string | undefined {
  const t = oauth(text)?.subscriptionType;
  return typeof t === 'string' && t ? t : undefined;
}

function expiresAt(text: string | null | undefined): number {
  const n = Number(oauth(text)?.expiresAt);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Whether `file` (read back from Claude Code) should replace `stored`: it
 * holds a sign-in, differs, and does not expire earlier. A refresh moves the
 * expiry forward, so an older copy never overwrites a newer refresh token.
 */
export function newerClaudeCredentials(file: string | null | undefined, stored: string | null | undefined): boolean {
  if (!isClaudeCredentials(file) || file === stored) return false;
  if (!isClaudeCredentials(stored)) return true;
  return expiresAt(file) >= expiresAt(stored);
}

interface FolderState {
  count: number;
  /** Operations on the file run one after another. */
  queue: Promise<void>;
}

// One count per folder for the whole process, whichever provider object asks.
const folders = new Map<string, FolderState>();

function folderState(dir: string): FolderState {
  const key = path.resolve(dir).toLowerCase();
  let s = folders.get(key);
  if (!s) {
    s = { count: 0, queue: Promise.resolve() };
    folders.set(key, s);
  }
  return s;
}

function serial<T>(state: FolderState, fn: () => Promise<T>): Promise<T> {
  const result = state.queue.then(fn);
  state.queue = result.then(
    () => {},
    () => {},
  );
  return result;
}

function readFile(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function removeFile(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // a process that just stopped may hold it for a moment: taken back next time
  }
}

/** Stores a file Claude Code left (newer than the keyring's copy) and deletes it. */
async function takeBack(file: string, store: ClaudeCredentialStore): Promise<void> {
  const text = readFile(file);
  if (text === null) return;
  if (isClaudeCredentials(text)) {
    const stored = await store.get();
    if (newerClaudeCredentials(text, stored)) await store.set(text);
  }
  removeFile(file);
}

/**
 * Makes the sign-in available to Claude Code in `dir` until the returned
 * function is called. Every call must be matched by one release.
 */
export async function acquireClaudeCredentials(dir: string, store: ClaudeCredentialStore): Promise<() => Promise<void>> {
  const state = folderState(dir);
  const file = path.join(dir, CLAUDE_CREDENTIALS_FILE);
  await serial(state, async () => {
    if (state.count === 0) {
      // A file from a run that never ended (SF Agents stopped mid-run) is taken back first.
      await takeBack(file, store);
      const text = await store.get();
      if (!isClaudeCredentials(text)) throw new Error('The Claude sign-in is missing from the keyring. Sign in again in Settings → Providers.');
      ensureDir(dir);
      fs.writeFileSync(file, text, { mode: 0o600 });
    }
    state.count++;
  });
  let released = false;
  return () => {
    if (released) return Promise.resolve();
    released = true;
    return serial(state, async () => {
      state.count = Math.max(0, state.count - 1);
      if (state.count === 0) await takeBack(file, store);
    });
  };
}

/** At start-up: takes back a file a crashed run left in `dir` (when no run holds it). */
export async function recoverClaudeCredentials(dir: string, store: ClaudeCredentialStore): Promise<void> {
  const state = folderState(dir);
  await serial(state, async () => {
    if (state.count === 0) await takeBack(path.join(dir, CLAUDE_CREDENTIALS_FILE), store);
  });
}

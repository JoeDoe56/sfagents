/**
 * Waits (Plan.md, "Agent loop and context redesign"): `sfa-msg wait --until …`
 * registers what should wake the agent (a time, a background job ending, a
 * file changing, a reply from an agent it started, or a request to a one-time
 * address), and returns at once.
 * The agent ends its turn and sleeps; the watcher wakes it when the wait
 * fires. Waits are stored in the conversation database, so they survive a
 * restart. What "waking" means is up to the caller (onFire).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ConversationDatabase } from '../conversation/sqlite-store.js';

export type WaitKind = 'time' | 'job' | 'file' | 'reply' | 'webhook';

export interface WaitRow {
  id: string;
  agent: string;
  /** The conversation thread the agent wakes in. */
  thread: string;
  kind: WaitKind;
  /** time: ISO time; job: job id; file: path in the container; reply: agent name; webhook: what the agent calls it. */
  target: string;
  note: string;
  created: number;
  /** time: when it fires; others: the deadline after which it fires anyway (null: none). */
  firesAt: number | null;
  /** What the target looked like when the wait was registered (file stamp, reply count); webhook: the hash of its secret. */
  baseline: string | null;
}

export class WaitError extends Error {}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * Reads a `--until` spec: "+30m", "+2h", "09:00" (the next 09:00, local time),
 * an ISO time, "job:<id>", "file:<path>" or "reply:<agent>".
 */
export function parseUntil(spec: string, now: Date = new Date()): { kind: WaitKind; target: string; firesAt?: number } {
  const s = spec.trim();
  const m = /^(job|file|reply):(.+)$/.exec(s);
  if (m) return { kind: m[1] as WaitKind, target: m[2]!.trim() };
  const hook = /^webhook(?::([\w .-]{1,60}))?$/.exec(s);
  if (hook) return { kind: 'webhook', target: hook[1]?.trim() || 'webhook' };
  const rel = /^\+(\d+(?:\.\d+)?)\s*([smhd])$/.exec(s);
  if (rel) {
    const ms = Number(rel[1]) * UNITS[rel[2]!]!;
    if (ms < 1000 || ms > 30 * UNITS['d']!) throw new WaitError('A relative time must be between 1 second and 30 days (+30s, +10m, +2h, +1d).');
    const at = now.getTime() + ms;
    return { kind: 'time', target: new Date(at).toISOString(), firesAt: at };
  }
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) {
    const h = Number(hm[1]);
    const min = Number(hm[2]);
    if (h > 23 || min > 59) throw new WaitError(`"${s}" is not a time of day.`);
    const at = new Date(now);
    at.setHours(h, min, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return { kind: 'time', target: at.toISOString(), firesAt: at.getTime() };
  }
  const t = Date.parse(s);
  if (Number.isFinite(t) && /\d{4}-\d{2}-\d{2}/.test(s)) {
    if (t <= now.getTime()) throw new WaitError(`${s} is in the past.`);
    if (t - now.getTime() > 30 * UNITS['d']!) throw new WaitError('A wait can be at most 30 days away.');
    return { kind: 'time', target: new Date(t).toISOString(), firesAt: t };
  }
  throw new WaitError(`Not a wait: "${s}". Use +30m, 09:00, 2026-12-22T09:00, job:<id>, file:<path>, reply:<agent> or webhook.`);
}

/** One line for the agent and the status line: "until 09:00", "for job-3". */
export function describeWait(w: Pick<WaitRow, 'kind' | 'target' | 'firesAt'>): string {
  if (w.kind === 'time') return `until ${new Date(w.target).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const what = w.kind === 'job' ? `job ${w.target} to end` : w.kind === 'file' ? `${w.target} to change` : w.kind === 'webhook' ? (w.target === 'webhook' ? 'a webhook' : `the webhook "${w.target}"`) : `a reply from ${w.target}`;
  return `for ${what}${w.firesAt ? ` (at most until ${new Date(w.firesAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : ''}`;
}

export interface WaitChecks {
  /** The job has ended (or no longer exists): the reason, else undefined. */
  jobEnded(agent: string, id: string): string | undefined;
  /** A stamp of the file (size and modification time), 'missing' when absent. */
  fileStamp(agent: string, path: string): string;
  /** How many replies `from` has given in its thread with `agent`. */
  replyCount(agent: string, from: string): number;
}

export interface WaitWatcherOptions {
  database: ConversationDatabase;
  checks: WaitChecks;
  /** A wait fired: wake the agent. `why` says what happened; `data` is what a webhook's request carried. */
  onFire: (wait: WaitRow, why: string, data?: string) => void;
  /** The address that reaches a webhook wait with this secret; without it there are no webhook waits. */
  webhookUrl?: (secret: string) => string;
  onError?: (error: unknown) => void;
  now?: () => number;
  /** How often non-time waits are checked (default 2 s). */
  pollMs?: number;
}

const MAX_WAITS_PER_AGENT = 20;
const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');

export class WaitWatcher {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: WaitWatcherOptions) {}

  private get now(): number {
    return this.options.now?.() ?? Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.options.pollMs ?? 2000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Registers a wait from a `--until` spec. `timeoutSeconds` bounds a job, file or reply wait. */
  add(agent: string, thread: string, spec: string, note: string, timeoutSeconds?: number): WaitRow & { address?: string } {
    const parsed = parseUntil(spec, new Date(this.now));
    if (this.list(agent).length >= MAX_WAITS_PER_AGENT) throw new WaitError(`${agent} already has ${MAX_WAITS_PER_AGENT} waits; remove one with sfa-msg unwait <id>.`);
    const c = this.options.checks;
    let baseline: string | null = null;
    if (parsed.kind === 'file') baseline = c.fileStamp(agent, parsed.target);
    if (parsed.kind === 'reply') baseline = String(c.replyCount(agent, parsed.target));
    if (parsed.kind === 'job') {
      const ended = c.jobEnded(agent, parsed.target);
      if (ended) throw new WaitError(`${parsed.target}: ${ended}; nothing to wait for.`);
    }
    let address: string | undefined;
    if (parsed.kind === 'webhook') {
      if (!this.options.webhookUrl) throw new WaitError('Webhook waits need the web app.');
      const secret = randomBytes(32).toString('base64url');
      address = this.options.webhookUrl(secret);
      baseline = hashOf(secret);
    }
    const row: WaitRow = {
      id: `w_${randomUUID().slice(0, 8)}`,
      agent,
      thread,
      kind: parsed.kind,
      target: parsed.target,
      note: note.trim(),
      created: this.now,
      firesAt: parsed.firesAt ?? (timeoutSeconds ? this.now + timeoutSeconds * 1000 : null),
      baseline,
    };
    this.options.database.putWait(row);
    return { ...row, ...(address ? { address } : {}) };
  }

  list(agent?: string): WaitRow[] {
    return this.options.database.waits(agent);
  }

  remove(id: string, agent?: string): void {
    const row = this.list(agent).find((w) => w.id === id);
    if (!row) throw new WaitError(`No wait ${id}${agent ? ` for ${agent}` : ''}.`);
    this.options.database.deleteWait(id);
  }

  /** A request reached a webhook address: fires its wait, once. False when no wait has that secret. */
  fireWebhook(secret: string, data: string): boolean {
    const hash = hashOf(secret);
    const w = this.list().find((x) => x.kind === 'webhook' && x.baseline === hash);
    if (!w) return false;
    this.options.database.deleteWait(w.id);
    this.options.onFire(w, `${w.target === 'webhook' ? 'its webhook' : `the webhook "${w.target}"`} was called`, data);
    return true;
  }

  /** Checks every wait once; fired waits are removed, then handed to onFire. */
  tick(): void {
    const now = this.now;
    const c = this.options.checks;
    for (const w of this.list()) {
      let why: string | undefined;
      try {
        if (w.kind === 'job') {
          const ended = c.jobEnded(w.agent, w.target);
          if (ended) why = `${w.target} ${ended}`;
        } else if (w.kind === 'file') {
          if (c.fileStamp(w.agent, w.target) !== w.baseline) why = `${w.target} changed`;
        } else if (w.kind === 'reply') {
          if (c.replyCount(w.agent, w.target) > Number(w.baseline ?? 0)) why = `${w.target} replied`;
        }
        if (!why && w.firesAt !== null && now >= w.firesAt) why = w.kind === 'time' ? `it is ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC` : `the wait timed out (${describeWait(w)})`;
      } catch (error) {
        this.options.onError?.(error);
        continue;
      }
      if (!why) continue;
      this.options.database.deleteWait(w.id);
      try {
        this.options.onFire(w, why);
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }
}

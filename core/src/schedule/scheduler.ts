/**
 * The scheduler: runs the agents' scheduled tasks (cron expressions) inside the
 * SF Agents process. Schedules are kept in the database, so they survive a
 * restart. A run missed while SF Agents was closed fires once at startup, not
 * once per missed tick. What a tick does is up to the caller (onTick).
 */
import { randomUUID } from 'node:crypto';
import { CronError, nextCronRun, parseCron } from './cron.js';
import type { ConversationDatabase, ScheduleRow } from '../conversation/sqlite-store.js';

export interface ScheduleInput {
  agent: string;
  cron: string;
  note?: string;
  script?: string;
}

export interface SchedulerOptions {
  database: ConversationDatabase;
  /** Called once for each due schedule. A throw is reported to onError, not fatal. */
  onTick: (schedule: ScheduleRow) => void;
  onError?: (error: unknown) => void;
  now?: () => number;
}

/** A readable problem with a schedule (bad cron, missing note or script, unknown id). */
export class ScheduleError extends Error {}

const MAX_TIMER_MS = 2_147_483_647;

function cronOrThrow(text: string) {
  try {
    return parseCron(text);
  } catch (error) {
    if (error instanceof CronError) throw new ScheduleError(error.message);
    throw error;
  }
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly options: SchedulerOptions) {}

  private get now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Starts ticking. Schedules that came due while closed fire once each, now. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.runDue();
    this.arm();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Adds a schedule: a note (the agent wakes with it) or a script (run at each tick). */
  add(input: ScheduleInput): ScheduleRow {
    const agent = String(input.agent ?? '').trim();
    if (!agent) throw new ScheduleError('A schedule needs an agent.');
    if ((input.note === undefined) === (input.script === undefined)) throw new ScheduleError('A schedule needs either a note or a script, not both.');
    const kind = input.note !== undefined ? 'note' : 'script';
    const body = String((kind === 'note' ? input.note : input.script) ?? '').trim();
    if (!body) throw new ScheduleError(`The ${kind} is empty.`);
    const cron = cronOrThrow(input.cron);
    const now = this.now;
    const next = nextCronRun(cron, new Date(now));
    if (!next) throw new ScheduleError(`"${cron.source}" never runs.`);
    const row: ScheduleRow = {
      id: `s_${randomUUID().slice(0, 8)}`,
      agent,
      cron: cron.source,
      kind,
      body,
      paused: false,
      created: now,
      lastRun: null,
      lastResult: null,
      nextRun: next.getTime(),
    };
    this.options.database.putSchedule(row);
    this.arm();
    return row;
  }

  /** Removes a schedule. With `agent`, only that agent's schedule matches. */
  remove(id: string, agent?: string): void {
    this.find(id, agent);
    this.options.database.deleteSchedule(id);
    this.arm();
  }

  pause(id: string, agent?: string): ScheduleRow {
    return this.setPaused(id, agent, true);
  }

  /** Resumes a schedule from the next tick after now (a paused run is not made up). */
  resume(id: string, agent?: string): ScheduleRow {
    return this.setPaused(id, agent, false);
  }

  list(agent?: string): ScheduleRow[] {
    return this.options.database.schedules(agent);
  }

  /** Records what the last tick did, shown as the schedule's last result. */
  recordResult(id: string, result: string): void {
    const row = this.options.database.schedules().find((r) => r.id === id);
    if (row) this.options.database.putSchedule({ ...row, lastResult: result });
  }

  private find(id: string, agent?: string): ScheduleRow {
    const row = this.options.database.schedules().find((r) => r.id === id);
    if (!row || (agent !== undefined && row.agent !== agent)) throw new ScheduleError(`No schedule ${id}${agent ? ` for ${agent}` : ''}.`);
    return row;
  }

  private setPaused(id: string, agent: string | undefined, paused: boolean): ScheduleRow {
    const row = this.find(id, agent);
    const nextRun = paused ? row.nextRun : (nextCronRun(cronOrThrow(row.cron), new Date(this.now))?.getTime() ?? null);
    const updated = { ...row, paused, nextRun };
    this.options.database.putSchedule(updated);
    this.arm();
    return updated;
  }

  /** Fires every unpaused schedule that is due now, once each, and moves it to its next run. */
  private runDue(): void {
    const now = this.now;
    for (const row of this.options.database.schedules()) {
      if (row.paused || row.nextRun === null || row.nextRun > now) continue;
      const nextRun = nextCronRun(cronOrThrow(row.cron), new Date(now))?.getTime() ?? null;
      const updated = { ...row, lastRun: now, nextRun };
      this.options.database.putSchedule(updated);
      try {
        this.options.onTick(updated);
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  /** Sets the timer for the earliest unpaused next run. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.running) return;
    const due = this.options.database
      .schedules()
      .filter((r) => !r.paused && r.nextRun !== null)
      .map((r) => r.nextRun as number);
    if (!due.length) return;
    const delay = Math.min(Math.max(0, Math.min(...due) - this.now), MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.running) {
        this.runDue();
        this.arm();
      }
    }, delay);
    this.timer.unref?.();
  }
}

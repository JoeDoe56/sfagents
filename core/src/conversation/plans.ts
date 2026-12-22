/**
 * Plans and goals (Plan.md, "Plans and goals"): one active plan per thread,
 * stored with the thread in the conversation database. The last top-level
 * step is the check: the exact command `sfa-msg done --verify` runs. Plans
 * that were replaced stay in the thread's plan history. Nothing here runs a command; the runtime and sfa-msg call these functions.
 */

import type { ConversationDatabase } from './sqlite-store.js';

/** What runs the check. Older plans have this as the check step's command, which names no real check. */
export const CHECK_COMMAND = 'sfa-msg done --verify';
const MAX_GOAL = 600;
const STATES = ['todo', 'doing', 'done', 'skipped'] as const;
export type StepState = (typeof STATES)[number];
const MARKS: Record<StepState, string> = { todo: '[ ]', doing: '[>]', done: '[x]', skipped: '[-]' };

export interface PlanStep {
  title: string;
  state: StepState;
  notes?: string;
  /** Why the step was skipped. */
  reason?: string;
  /** Only on the check step: the command it runs. */
  command?: string;
  steps?: PlanStep[];
}

export interface Plan {
  goal: string;
  steps: PlanStep[];
}

export interface PlanView {
  thread: string;
  /** 0 before anything was written; +1 on every change. */
  revision: number;
  plan?: Plan;
  /** Why no plan or check is needed (`plan none`). */
  none?: string;
}

export class PlanError extends Error {}

export class PlanRevisionError extends PlanError {
  constructor(
    readonly expected: number,
    readonly current: number,
  ) {
    super(`The plan changed (revision ${current}, you had ${expected}). Read it with sfa-msg plan show and try again.`);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseStep(raw: unknown, where: string, allowCommand: boolean): PlanStep {
  if (!isObject(raw)) throw new PlanError(`${where} must be an object with a title and a state`);
  const title = typeof raw['title'] === 'string' ? raw['title'].trim() : '';
  if (!title) throw new PlanError(`${where} needs a title`);
  const state = raw['state'] ?? 'todo';
  if (typeof state !== 'string' || !(STATES as readonly string[]).includes(state)) {
    throw new PlanError(`${where} has an unknown state (use todo, doing, done or skipped)`);
  }
  const step: PlanStep = { title, state: state as StepState };
  if (raw['notes'] !== undefined) {
    if (typeof raw['notes'] !== 'string') throw new PlanError(`${where}: notes must be text`);
    if (raw['notes'].trim()) step.notes = raw['notes'].trim();
  }
  if (step.state === 'skipped') {
    const reason = typeof raw['reason'] === 'string' ? raw['reason'].trim() : '';
    if (!reason) throw new PlanError(`${where} is skipped: give a reason`);
    step.reason = reason;
  }
  if (raw['command'] !== undefined) {
    if (!allowCommand) throw new PlanError(`${where}: only the last top-level step is the check and can have a command`);
    const command = typeof raw['command'] === 'string' ? raw['command'].trim() : '';
    if (!command) throw new PlanError(`${where}: the check command must be text`);
    if (/^sfa-msg\s+done\b/.test(command)) throw new PlanError(`${where}: name the command that checks the work (for example "npm test"); ${CHECK_COMMAND} runs it`);
    step.command = command;
  }
  if (raw['steps'] !== undefined) {
    if (!Array.isArray(raw['steps'])) throw new PlanError(`${where}: steps must be a list`);
    if (raw['steps'].length) step.steps = raw['steps'].map((s: unknown, i: number) => parseStep(s, `${where}.${i + 1}`, false));
  }
  return step;
}

/** Checks a plan's shape and returns it normalised. Throws PlanError with the reason. */
export function parsePlan(input: unknown): Plan {
  if (!isObject(input)) throw new PlanError('The plan must be an object with goal and steps');
  const goal = typeof input['goal'] === 'string' ? input['goal'].trim() : '';
  if (!goal) throw new PlanError('The plan needs a goal (one or two sentences)');
  if (goal.length > MAX_GOAL) throw new PlanError(`The goal is longer than ${MAX_GOAL} characters`);
  if (!Array.isArray(input['steps']) || input['steps'].length === 0) throw new PlanError('The plan needs steps; the last one is the check');
  const last = input['steps'].length - 1;
  const steps = input['steps'].map((s: unknown, i: number) => parseStep(s, `step ${i + 1}`, i === last));
  const check = steps[last]!;
  if (!check.command) throw new PlanError(`The last step must be the check, with the command that ${CHECK_COMMAND} runs (for example "npm test")`);
  return { goal, steps };
}

/** What changed between two versions of a plan, as removed (-) and added (+) lines; '' when nothing did. */
export function planChanges(before: Plan, after: Plan): string {
  const lines = (plan: Plan) => showPlan({ thread: '', revision: 0, plan }).split('\n').filter((l) => !l.startsWith('Plan (revision'));
  const a = lines(before);
  const b = lines(after);
  return [...a.filter((l) => !b.includes(l)).map((l) => `- ${l}`), ...b.filter((l) => !a.includes(l)).map((l) => `+ ${l}`)].join('\n');
}

/** The plan as text for the agent (sfa-msg plan show). */
export function showPlan(view: PlanView): string {
  if (view.plan) {
    const out = [`Goal: ${view.plan.goal}`, `Plan (revision ${view.revision}):`];
    const walk = (steps: PlanStep[], depth: number, prefix: string): void => {
      steps.forEach((s, i) => {
        const n = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
        const pad = '  '.repeat(depth);
        const skipped = s.state === 'skipped' && s.reason ? ` (skipped: ${s.reason})` : '';
        out.push(`${pad}${n}. ${MARKS[s.state]} ${s.title}${skipped}`);
        if (s.notes) out.push(`${pad}   notes: ${s.notes}`);
        if (s.command) out.push(`${pad}   command: ${s.command}`);
        if (s.steps) walk(s.steps, depth + 1, n);
      });
    };
    walk(view.plan.steps, 0, '');
    return out.join('\n');
  }
  if (view.none) return `No plan: ${view.none}`;
  return 'No plan yet. Write one with sfa-msg plan set, or sfa-msg plan none --reason "…".';
}

/**
 * Commands allowed before a thread has a plan or a `plan none`: talking,
 * reading the conversation and memory, and the plan commands. Everything else
 * is refused with the reason.
 */
export function allowedBeforePlan(argv: readonly string[]): { allowed: true } | { allowed: false; reason: string } {
  const [program, sub, arg] = argv;
  const refuse = (why: string) => ({ allowed: false as const, reason: why });
  const hint = 'Nothing in this command ran. Write the plan first, in a command of its own: sfa-msg plan set (JSON on stdin), or sfa-msg plan none --reason "…".';
  if (program !== 'sfa-msg') return refuse(`Refused until the task has a plan. ${hint}`);
  if (sub === 'plan') return { allowed: true };
  if (sub === 'memory') return arg === 'show' ? { allowed: true } : refuse(`Only sfa-msg memory show is allowed until the task has a plan. ${hint}`);
  if (['send', 'ask', 'reply', 'react', 'search', 'history', 'sections', 'output', 'status', 'usage', 'waits'].includes(sub ?? '')) return { allowed: true };
  return refuse(`sfa-msg ${sub ?? ''} is not allowed until the task has a plan. ${hint}`);
}

/**
 * The plan-first rule for a whole shell command line: allowed only when every
 * part (split on ;, &&, ||, | and newlines outside a heredoc body) is an
 * allowed sfa-msg command. Heredoc bodies (stdin text) are not commands.
 */
export function commandAllowedBeforePlan(command: string): { allowed: true } | { allowed: false; reason: string } {
  const lines = command.split('\n');
  const kept: string[] = [];
  let heredoc: string | undefined;
  for (const line of lines) {
    if (heredoc !== undefined) {
      if (line.trim() === heredoc) heredoc = undefined;
      continue;
    }
    kept.push(line);
    const m = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line);
    if (m) heredoc = m[1];
  }
  const parts = kept.join('\n').split(/&&|\|\||;|\||\n/).map((p) => p.replace(/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/, '').trim()).filter(Boolean);
  if (!parts.length) return allowedBeforePlan([]);
  for (const raw of parts) {
    // Harmless redirections: stderr into stdout, output thrown away.
    const part = raw.replace(/\d*>&\d/g, '').replace(/\d*>\s*\/dev\/null/g, '').trim();
    // Any other redirection (outside quotes) writes a file: not allowed before a plan.
    if (/[<>]/.test(part.replace(/'[^']*'|"[^"]*"/g, ''))) return { allowed: false, reason: 'Refused until the task has a plan (this command writes or reads a file). Nothing in this command ran. Write the plan first, in a command of its own: sfa-msg plan set (JSON on stdin), or sfa-msg plan none --reason "…".' };
    const argv = part.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ''));
    // Printing status around an allowed command (echo "exit=$?", true) is fine.
    // Harmless helpers around an allowed command: printing, changing folder, looking a command up.
    if (['echo', 'printf', 'true', ':', 'cd', 'pwd', 'which', 'head', 'tail'].includes(argv[0] ?? '')) continue;
    // Help for sfa-msg or one of its subcommands.
    if (argv[0] === 'sfa-msg' && (argv.includes('--help') || argv.includes('-h'))) continue;
    const r = allowedBeforePlan(argv);
    if (!r.allowed) return r;
  }
  return { allowed: true };
}

/** Plans of a conversation database, one per thread. */
export class PlanStore {
  constructor(
    private readonly db: ConversationDatabase,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  view(thread: string): PlanView {
    const rec = this.db.planRecord(thread);
    if (!rec) return { thread, revision: 0 };
    return {
      thread,
      revision: rec.revision,
      ...(rec.plan !== undefined ? { plan: JSON.parse(rec.plan) as Plan } : {}),
      ...(rec.noneReason !== undefined ? { none: rec.noneReason } : {}),
    };
  }

  /** Writes the thread's plan (JSON text or an object). Replaces the active plan. */
  set(thread: string, input: string | unknown, expectedRevision?: number): PlanView {
    let raw: unknown = input;
    if (typeof input === 'string') {
      try {
        raw = JSON.parse(input);
      } catch (error) {
        throw new PlanError(`The plan is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const plan = parsePlan(raw);
    const cur = this.view(thread);
    if (expectedRevision !== undefined && expectedRevision !== cur.revision) throw new PlanRevisionError(expectedRevision, cur.revision);
    return this.save(thread, cur.revision + 1, plan, undefined, true);
  }

  /** Changes the goal and/or the steps. Refused when the revision is not the current one. */
  update(thread: string, patch: { goal?: string; steps?: unknown }, expectedRevision: number): PlanView {
    const cur = this.view(thread);
    if (!cur.plan) throw new PlanError('There is no plan to update. Write one with sfa-msg plan set.');
    if (expectedRevision !== cur.revision) throw new PlanRevisionError(expectedRevision, cur.revision);
    const plan = parsePlan({ goal: patch.goal ?? cur.plan.goal, steps: patch.steps ?? cur.plan.steps });
    return this.save(thread, cur.revision + 1, plan);
  }

  /** The thread needs no plan or check (a question, a lookup, a reply). Clears any plan. */
  none(thread: string, reason: string): PlanView {
    const why = reason.trim();
    if (!why) throw new PlanError('plan none needs a reason');
    return this.save(thread, this.view(thread).revision + 1, undefined, why, true);
  }

  /** The command the check step runs. Undefined without a plan, or when an older plan names no real command. */
  checkCommand(thread: string): string | undefined {
    const plan = this.view(thread).plan;
    const command = plan?.steps[plan.steps.length - 1]?.command;
    return command === CHECK_COMMAND ? undefined : command;
  }

  /** Earlier plans of the thread, newest first: each as it was when another plan (or none) took its place. */
  history(thread: string): Array<{ revision: number; plan: Plan; replaced: string }> {
    return this.db.planHistory(thread).map((r) => ({ revision: r.revision, plan: JSON.parse(r.plan) as Plan, replaced: r.replaced }));
  }

  show(thread: string): string {
    return showPlan(this.view(thread));
  }

  private save(thread: string, revision: number, plan?: Plan, noneReason?: string, replaces = false): PlanView {
    this.db.savePlanRecord(thread, {
      revision,
      ...(plan ? { plan: JSON.stringify(plan) } : {}),
      ...(noneReason ? { noneReason } : {}),
      updated: this.now(),
    }, replaces);
    return this.view(thread);
  }
}

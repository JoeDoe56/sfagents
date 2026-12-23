/**
 * `sfa-msg`: the message tool as a command in the agent's shell. Each
 * subcommand reads its options from the command line and long text (message
 * bodies, questions, plans) from stdin, then runs the same checks and actions
 * as the message tool, so the two always agree.
 */

import type { ToolResult } from '../tools/tools.js';
import type { HostCommandReply } from '../tools/host-commands.js';
import type { MessageParams, MessageQuestion } from './message-agent.js';

export const MSG_COMMAND = 'sfa-msg';

export const MSG_USAGE = [
  'Usage (message text, questions and JSON come on stdin):',
  '  sfa-msg send <user|agent> [--section <s>] [--summary <text>] [--thread <n>] [--reply-to <id or quote>]   returns at once; an agent\'s answer arrives as a message',
  '  sfa-msg ask [--section <s>] [--summary <text>]               questions for the person: JSON array of {question, options?, multiple?}; returns at once, the answers arrive as their next message',
  '  sfa-msg reply [<message id>]                                 with an id: an inline reply to that message of the person\'s; without: your answer to the agent that wrote to you',
  '  sfa-msg react <message id|agent> [emoji]                     no emoji removes your reaction',
  '  sfa-msg wait --until <+30m|09:00|ISO|job:<id>|file:<path>|reply:<agent>|webhook[:name]> [--note <text>] [--timeout <s>]   registers a wake-up and returns; end your turn to sleep',
  '  sfa-msg waits | sfa-msg unwait <id>',
  '  sfa-msg search <words...> [--thread user|<agent>|<agent>#<n>] [--section <s>] [--agent <name|user>] [--from <date>] [--to <date>] [--kind message,tool,artifact] [--titles] [--page <n>]   every thread you take part in, or one',
  '  sfa-msg history [--thread user|<agent>|<agent>#<n>] [--before <id>] [--limit <n>]   the thread you are working in, unless you name one',
  '  sfa-msg sections list|fetch|add [--thread user|<agent>|<agent>#<n>] [--section <s>] [--title <t>] [--parent <s|null>] [--messages m1,m2-m5] [--merge s1,s2] [--revision <n>] [--page <n>] [--no-current]   add: a summary on stdin',
  '  sfa-msg output <call id> [--grep <regex>] [--page <n>]',
  '  sfa-msg control request                                      full control: JSON {reason, plan, folders} on stdin',
  '  sfa-msg plan show|set|update|none|history [--revision <n>] [--reason <text>] [--file <path|attachment>]   set: {goal, steps} JSON on stdin (last step: {"title": "Check", "command": "npm test"}); update: {goal?, steps?} on stdin with --revision; --file links the plan document it follows (SF Agents keeps a copy)',
  '  sfa-msg plan file [--from <line>]                            SF Agents\' copy of the linked plan file; plan none keeps an unfinished plan unless --abandon',
  '  sfa-msg done [--verify]                                      finish the task; --verify runs the command of the plan\'s check step and refuses if it fails',
  '  sfa-msg memory show|add|edit|write [--revision <n>]          add/write: text on stdin; edit: {"old": "...", "new": "..."} on stdin',
  '  sfa-msg usage                                                context, account limits and spend',
  '  sfa-msg status <agent> [--thread <n>]                        an agent you started or may message: state, plan, latest steps',
  '  sfa-msg schedule "<cron>" [--script|--note <text>]                       a note (or with --script, a script run in your container) on stdin; a script wakes you only when it prints',
  '  sfa-msg schedules | sfa-msg unschedule <id>',
  'Section choices: "keep", an existing ID such as "s3", or "new: <title>" / "new under <parent ID>: <title>".',
].join('\n');

/**
 * The rest of sfa-msg (plans, memory, usage, schedules, done): each returns
 * the text for the agent and throws a readable error. Absent parts are
 * refused with the reason (incognito has no memory, plans need the database).
 */
/** A plan file the agent names: the argument, and where it ran the command (to read a path the way its shell would). */
export interface PlanFileRef {
  arg: string;
  cwd?: string;
  container?: { readRoots: readonly string[]; writeRoots: readonly string[]; hidden: readonly string[]; show?: (hostPath: string) => string };
}

export interface MsgExtras {
  plan?: {
    show(): string;
    /** `file`: a plan file to link, as the agent named it (a path, or an attachment's id or name), resolved against `where`. */
    set(text: string, revision?: number, file?: PlanFileRef): string;
    update(text: string, revision: number, file?: PlanFileRef): string;
    none(reason: string, abandon?: boolean): string;
    history(): string;
    /** SF Agents' copy of the linked plan file, from a line on. */
    file(from?: number): string;
  };
  memory?: { show(): string; add(text: string, revision?: number): string; edit(oldText: string, newText: string, revision?: number): string; write(text: string, revision: number): string };
  usage?: () => Promise<string>;
  schedules?: { add(cron: string, kind: 'note' | 'script', body: string): string; remove(id: string): string; list(): string };
  done?: (verify: string | undefined, signal: AbortSignal) => Promise<HostCommandReply>;
  /** A child's (or granted agent's) state, plan, latest steps and section summary. */
  status?: (agent: string, thread?: number) => string;
  /** wait --until: what wakes the agent after it ends its turn. */
  waits?: { add(spec: string, note: string, timeoutSeconds?: number): string; list(): string; remove(id: string): string };
}

/** What sfa-msg needs from the run: the agent's message tool. */
export interface MsgGrant {
  /** Runs one message action with the tool's own checks. `callId` is the shell call it came from; `answer` marks sfa-msg reply to an agent. Never throws. */
  run(params: MessageParams, signal: AbortSignal, callId?: string, answer?: boolean): Promise<ToolResult>;
  extras?: MsgExtras;
  /** The agent replies to the person in this run, and whether it keeps the conversation's sections (for the prompt). */
  toUser?: boolean;
  organizes?: boolean;
  /** A thread run: the agent that wrote, which `sfa-msg reply` answers; `sent` is called once the answer went through. */
  answer?: { to: string; sent(): void };
}

const EXTRA_OPS = new Set(['waits', 'unwait', 'status', 'plan', 'done', 'memory', 'usage', 'schedule', 'schedules', 'unschedule']);

/** plan, done, memory, usage and schedules. Throws readable errors. */
async function runExtra(x: MsgExtras, op: string, args: readonly string[], stdin: string, signal: AbortSignal, where: Omit<PlanFileRef, 'arg'> = {}): Promise<HostCommandReply> {
  // `done --verify` alone runs the plan's check.
  const s = split(op, op === 'done' && args[args.length - 1] === '--verify' ? [...args, ''] : args);
  if (typeof s === 'string') return { ok: false, error: s };
  const { words, flags } = s;
  const rev = int(flags, '--revision');
  if (typeof rev === 'string') return { ok: false, error: rev };
  const body = stdin.replace(/\s+$/, '');
  const ok = (text: string): HostCommandReply => ({ ok: true, text });
  switch (op) {
    case 'wait': {
      if (!x.waits) return { ok: false, error: 'wait --until needs a stored conversation; there is none here (incognito).' };
      const until = str(flags, '--until');
      if (!until) return { ok: false, error: 'sfa-msg wait --until <+30m|09:00|ISO time|job:<id>|file:<path>|reply:<agent>|webhook[:name]> [--note <text>] [--timeout <s>]' };
      const t = int(flags, '--timeout');
      if (typeof t === 'string') return { ok: false, error: t };
      return ok(x.waits.add(until, str(flags, '--note') ?? body, t));
    }
    case 'waits':
      if (!x.waits) return { ok: false, error: 'No waits here.' };
      return ok(x.waits.list());
    case 'unwait':
      if (!x.waits) return { ok: false, error: 'No waits here.' };
      if (words.length !== 1) return { ok: false, error: 'sfa-msg unwait <id>' };
      return ok(x.waits.remove(words[0]!));
    case 'status': {
      if (!x.status) return { ok: false, error: 'sfa-msg status is not available here.' };
      if (words.length !== 1) return { ok: false, error: 'sfa-msg status <agent> [--thread <n>]' };
      const t = int(flags, '--thread');
      if (typeof t === 'string') return { ok: false, error: t };
      return ok(x.status(words[0]!, t));
    }
    case 'plan': {
      if (!x.plan) return { ok: false, error: 'Plans need the stored conversation; there is none here (incognito or no database).' };
      const sub = words[0];
      const fileArg = str(flags, '--file');
      const file = fileArg ? { arg: fileArg, ...where } : undefined;
      if (fileArg && sub !== 'set' && sub !== 'update') return { ok: false, error: '--file goes with sfa-msg plan set or plan update.' };
      if (sub === 'show' || sub === undefined) return ok(x.plan.show());
      if (sub === 'file') {
        const from = int(flags, '--from');
        if (typeof from === 'string') return { ok: false, error: from };
        return ok(x.plan.file(from));
      }
      if (sub === 'set') {
        // --goal and --steps (JSON list) work as well as the JSON on stdin.
        const goal = str(flags, '--goal');
        const stepsText = str(flags, '--steps');
        if (!body && goal !== undefined) {
          let steps: unknown = [];
          if (stepsText !== undefined) {
            try {
              steps = JSON.parse(stepsText);
            } catch {
              return { ok: false, error: '--steps takes a JSON list: [{"title": "..."}, {"title": "Check", "command": "npm test"}]' };
            }
          }
          return ok(x.plan.set(JSON.stringify({ goal, steps }), rev, file));
        }
        if (!body) return { ok: false, error: 'The plan comes on stdin as JSON: {"goal": "...", "steps": [{"title": "..."}, {"title": "Check", "command": "npm test"}]} (add --file <path> to link the plan document it comes from)' };
        return ok(x.plan.set(body, rev, file));
      }
      if (sub === 'update') {
        if (rev === undefined) return { ok: false, error: 'sfa-msg plan update needs --revision <n> (the one plan show printed).' };
        if (!body && !file) return { ok: false, error: 'The change comes on stdin as JSON: {"goal": "..."} and/or {"steps": [...]} (the whole list), and/or --file <path> to link a plan file.' };
        return ok(x.plan.update(body || '{}', rev, file));
      }
      if (sub === 'history') return ok(x.plan.history());
      if (sub === 'none') {
        const reason = str(flags, '--reason') ?? body;
        if (!reason?.trim()) return { ok: false, error: 'sfa-msg plan none --reason "why no plan or check is needed"' };
        return ok(x.plan.none(reason, flags.get('--abandon') === true));
      }
      return { ok: false, error: 'sfa-msg plan show|set|update|none|history|file' };
    }
    case 'done':
      if (!x.done) return { ok: false, error: 'sfa-msg done is not available here.' };
      return x.done(str(flags, '--verify'), signal);
    case 'memory': {
      if (!x.memory) return { ok: false, error: 'Memory is not available here (incognito neither reads nor writes it).' };
      const sub = words[0] ?? 'show';
      if (sub === 'show') return ok(x.memory.show());
      if (sub === 'add') return ok(x.memory.add(body || words.slice(1).join(' '), rev));
      if (sub === 'write') {
        if (rev === undefined) return { ok: false, error: 'sfa-msg memory write needs --revision <n> (the one memory show printed).' };
        return ok(x.memory.write(stdin, rev));
      }
      if (sub === 'edit') {
        let e: { old?: unknown; new?: unknown };
        try {
          e = JSON.parse(body) as typeof e;
        } catch {
          return { ok: false, error: 'sfa-msg memory edit takes {"old": "passage", "new": "replacement"} on stdin.' };
        }
        if (typeof e.old !== 'string' || typeof e.new !== 'string') return { ok: false, error: 'sfa-msg memory edit takes {"old": "passage", "new": "replacement"} on stdin.' };
        return ok(x.memory.edit(e.old, e.new, rev));
      }
      return { ok: false, error: 'sfa-msg memory show|add|edit|write' };
    }
    case 'usage':
      if (!x.usage) return { ok: false, error: 'Usage is not available here.' };
      return ok(await x.usage());
    case 'schedule': {
      if (!x.schedules) return { ok: false, error: 'Scheduled tasks need the stored conversation; there is none here.' };
      if (words.length !== 1) return { ok: false, error: 'sfa-msg schedule "<cron, 5 fields>" [--script], with the note (or script) on stdin' };
      const text = body || (str(flags, '--note') ?? '');
      if (!text) return { ok: false, error: `The ${flags.has('--script') ? 'script' : 'note'} comes on stdin (or --note "<text>").` };
      return ok(x.schedules.add(words[0]!, flags.has('--script') ? 'script' : 'note', text));
    }
    case 'schedules':
      if (!x.schedules) return { ok: false, error: 'Scheduled tasks need the stored conversation; there is none here.' };
      return ok(x.schedules.list());
    case 'unschedule':
      if (!x.schedules) return { ok: false, error: 'Scheduled tasks need the stored conversation; there is none here.' };
      if (words.length !== 1) return { ok: false, error: 'sfa-msg unschedule <id>' };
      return ok(x.schedules.remove(words[0]!));
  }
  return { ok: false, error: MSG_USAGE };
}

type Parsed = { ok: true; params: MessageParams } | { ok: false; error: string };

const NO_BLOCKING = 'keep working, or end your turn if there is nothing else to do; messages from the person and agents reach you either way.';

const FLAGS_WITH_VALUE = new Set(['--file', '--agent', '--from', '--to', '--kind', '--until', '--note', '--reason', '--verify', '--goal', '--steps', '--section', '--summary', '--thread', '--timeout', '--reply-to', '--page', '--before', '--limit', '--title', '--parent', '--messages', '--merge', '--revision', '--grep']);
const BOOLEAN_FLAGS = new Set(['--abandon', '--script', '--wait', '--no-wait', '--titles', '--no-current']);

/** The options each command takes. Others are refused: an ignored one would look as if it had worked. */
const FLAGS_OF = new Map<string, readonly string[]>([
  ['send', ['--section', '--summary', '--thread', '--reply-to', '--wait', '--no-wait']],
  ['ask', ['--section', '--summary', '--no-wait']],
  ['reply', []],
  ['react', []],
  ['wait', ['--until', '--note', '--timeout']],
  ['waits', []],
  ['unwait', []],
  ['search', ['--thread', '--section', '--agent', '--from', '--to', '--kind', '--titles', '--page']],
  ['history', ['--thread', '--before', '--limit']],
  ['sections', ['--thread', '--section', '--title', '--parent', '--messages', '--merge', '--revision', '--page', '--no-current']],
  ['output', ['--grep', '--page']],
  ['thread', ['--thread', '--limit']],
  ['control', []],
  ['plan', ['--revision', '--reason', '--goal', '--steps', '--file', '--from', '--abandon']],
  ['done', ['--verify']],
  ['memory', ['--revision']],
  ['usage', []],
  ['status', ['--thread']],
  ['schedule', ['--script', '--note']],
  ['schedules', []],
  ['unschedule', []],
]);

function split(op: string | undefined, args: readonly string[]): { words: string[]; flags: Map<string, string | true> } | string {
  const words: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      words.push(...args.slice(i + 1));
      break;
    }
    if (FLAGS_WITH_VALUE.has(a)) {
      const v = args[++i];
      if (v === undefined) return `${a} needs a value.`;
      flags.set(a, v);
    } else if (BOOLEAN_FLAGS.has(a)) flags.set(a, true);
    else if (a.startsWith('--')) return `Unknown option ${a}.`;
    else words.push(a);
  }
  const takes = FLAGS_OF.get(op ?? '');
  const stray = takes && [...flags.keys()].find((f) => !takes.includes(f));
  if (takes && stray) return `Nothing was done: ${stray} does not belong to sfa-msg ${op} (${takes.length ? `it takes: ${takes.join(', ')}` : 'it takes no options'}).`;
  return { words, flags };
}

const str = (f: Map<string, string | true>, k: string): string | undefined => (typeof f.get(k) === 'string' ? (f.get(k) as string) : undefined);

function int(f: Map<string, string | true>, k: string): number | undefined | string {
  const v = str(f, k);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : `${k} takes a whole number.`;
}

function list(v: string | undefined): string[] | undefined {
  return v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Reads an sfa-msg command line (and stdin) into message tool parameters. */
export function parseMsgCommand(args: readonly string[], stdin?: string): Parsed {
  const [op, ...rest] = args;
  const s = split(op, rest);
  if (typeof s === 'string') return { ok: false, error: `${s}\n${MSG_USAGE}` };
  const { words, flags } = s;
  const nums: Record<string, number | undefined> = {};
  for (const k of [...(['search', 'history', 'sections'].includes(op ?? '') ? [] : ['--thread']), '--timeout', '--page', '--limit', '--revision']) {
    const n = int(flags, k);
    if (typeof n === 'string') return { ok: false, error: n };
    nums[k] = n;
  }
  const body = stdin?.replace(/\s+$/, '') ?? '';
  const p: MessageParams = {};
  const set = <K extends keyof MessageParams>(k: K, v: MessageParams[K] | undefined) => {
    if (v !== undefined) p[k] = v;
  };
  switch (op) {
    case 'send': {
      if (words.length !== 1) return { ok: false, error: 'sfa-msg send takes one recipient: user or an agent\'s name.' };
      if (!body.trim()) return { ok: false, error: 'The message text comes on stdin, for example:\nsfa-msg send user --section keep <<\'EOF\'\nHello\nEOF' };
      p.action = 'send';
      p.to = words[0]!;
      p.text = body;
      set('section', str(flags, '--section'));
      set('section_summary', str(flags, '--summary'));
      set('thread', nums['--thread']);
      set('reply_to', str(flags, '--reply-to'));
      // Nothing in sfa-msg blocks the shell call: answers wake the agent.
      if (flags.has('--wait')) return { ok: false, error: `Not sent: sending never waits, so there is no --wait. Send without it; ${NO_BLOCKING}` };
      p.wait = false;
      return { ok: true, params: p };
    }
    case 'ask': {
      let questions: unknown;
      try {
        questions = JSON.parse(body);
      } catch {
        return { ok: false, error: 'The questions come on stdin as JSON: [{"question": "...", "options": ["A", "B"]}].' };
      }
      if (!Array.isArray(questions) || !questions.length) return { ok: false, error: 'The questions must be a non-empty JSON array.' };
      p.action = 'send';
      p.to = 'user';
      p.questions = questions as MessageQuestion[];
      set('section', str(flags, '--section'));
      set('section_summary', str(flags, '--summary'));
      p.wait = false;
      return { ok: true, params: p };
    }
    case 'reply': {
      if (words.length !== 1) return { ok: false, error: 'sfa-msg reply takes the id of the person\'s message, like m12.' };
      if (!body.trim()) return { ok: false, error: 'The reply text comes on stdin.' };
      return { ok: true, params: { action: 'send', to: 'user', reply_to: words[0]!, text: body } };
    }
    case 'react': {
      if (words.length < 1 || words.length > 2) return { ok: false, error: 'sfa-msg react <message id|agent> [emoji]' };
      const target = words[0]!;
      const emoji = words[1] ?? null;
      return { ok: true, params: /^m\d+$/.test(target) ? { action: 'react', message_id: target, emoji } : { action: 'react', to: target, emoji } };
    }
    case 'wait':
      // With --until it is handled before this (runMsgCommand).
      return { ok: false, error: `sfa-msg wait needs --until <+30m|09:00|ISO time|job:<id>|file:<path>|reply:<agent>|webhook[:name]>. For messages no wait is needed: ${NO_BLOCKING}` };
    case 'search':
      if (!words.length) return { ok: false, error: 'sfa-msg search <words...>' };
      p.action = 'search';
      p.query = words.join(' ');
      set('scope', str(flags, '--thread'));
      set('section', str(flags, '--section'));
      set('page', nums['--page']);
      set('by', str(flags, '--agent'));
      set('since', str(flags, '--from'));
      set('until', str(flags, '--to'));
      set('kinds', list(str(flags, '--kind')));
      if (flags.has('--titles')) p.sections = true;
      return { ok: true, params: p };
    case 'history':
      p.action = 'history';
      set('scope', str(flags, '--thread'));
      set('before', str(flags, '--before'));
      set('limit', nums['--limit']);
      return { ok: true, params: p };
    case 'sections': {
      const sub = words[0];
      if (sub !== 'list' && sub !== 'fetch' && sub !== 'add') return { ok: false, error: 'sfa-msg sections list|fetch|add' };
      p.action = 'sections';
      set('scope', str(flags, '--thread'));
      p.op = sub;
      set('section', str(flags, '--section'));
      set('title', str(flags, '--title'));
      const parent = str(flags, '--parent');
      if (parent !== undefined) p.parent = parent === 'null' ? null : parent;
      set('messages', list(str(flags, '--messages')));
      set('merge', list(str(flags, '--merge')));
      set('expected_revision', nums['--revision']);
      set('page', nums['--page']);
      if (flags.has('--no-current')) p.make_current = false;
      if (sub === 'add' && body.trim()) p.summary = body;
      return { ok: true, params: p };
    }
    case 'output':
      if (words.length !== 1) return { ok: false, error: 'sfa-msg output <call id>' };
      p.action = 'output';
      p.call_id = words[0]!;
      set('grep', str(flags, '--grep'));
      set('page', nums['--page']);
      return { ok: true, params: p };
    case 'thread':
      if (words.length !== 1) return { ok: false, error: 'sfa-msg thread <agent>' };
      p.action = 'thread';
      p.agent = words[0]!;
      set('thread', nums['--thread']);
      set('limit', nums['--limit']);
      return { ok: true, params: p };
    case 'control': {
      if (words[0] !== 'request') return { ok: false, error: 'sfa-msg control request (JSON {reason, plan, folders} on stdin)' };
      let plan: { reason?: unknown; plan?: unknown; folders?: unknown };
      try {
        plan = JSON.parse(body) as typeof plan;
      } catch {
        return { ok: false, error: 'The request comes on stdin as JSON: {"reason": "...", "plan": "...", "folders": ["C:\\\\..."]}.' };
      }
      return { ok: true, params: { action: 'full_control', ...(plan as object) } as MessageParams };
    }
    default:
      return { ok: false, error: MSG_USAGE };
  }
}

/**
 * Help for one subcommand: the usage lines that name it (`sfa-msg waits |
 * sfa-msg unwait <id>` answers both), plus the section note for commands that
 * write to the person. Unknown or missing subcommands get the full usage.
 */
export function msgHelp(sub: string | undefined): string {
  if (!sub) return MSG_USAGE;
  const lines = MSG_USAGE.split('\n');
  const named = lines.filter((l) => new RegExp(`(^|\\| )\\s*sfa-msg ${sub.replace(/[^a-z-]/g, '')}(\\s|$)`).test(l.trimStart()) || l.includes(`sfa-msg ${sub} `) || l.trimEnd().endsWith(`sfa-msg ${sub}`));
  if (!named.length) return MSG_USAGE;
  const note = ['send', 'ask'].includes(sub) || sub === 'sections' ? lines.filter((l) => l.startsWith('Section choices')) : [];
  return ['Usage (text and JSON come on stdin):', ...named, ...note].join('\n');
}

/** Runs one sfa-msg command line. */
export async function runMsgCommand(grant: MsgGrant | undefined, args: readonly string[], o: { stdin?: string; callId?: string; signal: AbortSignal; cwd?: string; container?: PlanFileRef['container'] }): Promise<HostCommandReply> {
  if (!grant) return { ok: false, error: 'This agent has no sfa-msg here.' };
  if (!args.length) return { ok: false, error: MSG_USAGE };
  if (args.includes('--help') || args.includes('-h')) {
    // `sfa-msg --help plan` or `sfa-msg plan --help`: that subcommand only.
    const sub = args.find((a) => a !== '--help' && a !== '-h');
    return { ok: true, text: msgHelp(sub) };
  }
  if (args[0] === 'wait' && args.includes('--until')) return runExtra(grant.extras ?? {}, 'wait', args.slice(1), o.stdin ?? '', o.signal);
  if (EXTRA_OPS.has(args[0]!)) return runExtra(grant.extras ?? {}, args[0]!, args.slice(1), o.stdin ?? '', o.signal, { ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.container ? { container: o.container } : {}) });
  // `reply` without a message id answers the agent that wrote (thread runs).
  const answer = args[0] === 'reply' && args.length === 1 ? grant.answer : undefined;
  if (args[0] === 'reply' && args.length === 1 && !answer) return { ok: false, error: 'No agent wrote to you here. To answer the person, use sfa-msg send user, or sfa-msg reply <message id> for an inline reply.' };
  const parsed = parseMsgCommand(answer ? ['send', answer.to] : args, o.stdin);
  if (!parsed.ok) return parsed;
  const result = await grant.run(parsed.params, o.signal, o.callId, !!answer);
  if (answer && !result.error) answer.sent();
  return result.error ? { ok: false, error: result.llmContent || result.error.message } : { ok: true, text: result.llmContent };
}

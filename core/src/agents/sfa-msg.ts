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
  '  sfa-msg send <user|agent> [--section <s>] [--summary <text>] [--thread <n>] [--wait] [--timeout <s>] [--reply-to <id or quote>]',
  '  sfa-msg ask [--section <s>] [--summary <text>] [--no-wait]   questions for the person: JSON array of {question, options?, multiple?}',
  '  sfa-msg reply <message id>                                   an inline reply to one of the person\'s messages',
  '  sfa-msg react <message id|agent> [emoji]                     no emoji removes your reaction',
  '  sfa-msg wait [--timeout <s>]                                 waits for messages from agents or the person',
  '  sfa-msg search <words...> [--thread user|<agent>|<agent>#<n>] [--section <s>] [--titles] [--page <n>]   every thread you take part in, or one',
  '  sfa-msg history [--before <id>] [--limit <n>]',
  '  sfa-msg sections list|fetch|add [--section <s>] [--title <t>] [--parent <s|null>] [--messages m1,m2-m5] [--merge s1,s2] [--revision <n>] [--page <n>] [--no-current]   add: a summary on stdin',
  '  sfa-msg output <call id> [--grep <regex>] [--page <n>]',
  '  sfa-msg thread <agent> [--thread <n>] [--limit <n>]',
  '  sfa-msg control request                                      full control: JSON {reason, plan, folders} on stdin',
  'Section choices: "keep", an existing ID such as "s3", or "new: <title>" / "new under <parent ID>: <title>".',
].join('\n');

/** What sfa-msg needs from the run: the agent's message tool. */
export interface MsgGrant {
  /** Runs one message action with the tool's own checks. Never throws. */
  run(params: MessageParams, signal: AbortSignal): Promise<ToolResult>;
}

type Parsed = { ok: true; params: MessageParams } | { ok: false; error: string };

const FLAGS_WITH_VALUE = new Set(['--section', '--summary', '--thread', '--timeout', '--reply-to', '--page', '--before', '--limit', '--title', '--parent', '--messages', '--merge', '--revision', '--grep']);
const BOOLEAN_FLAGS = new Set(['--wait', '--no-wait', '--titles', '--no-current']);

function split(args: readonly string[]): { words: string[]; flags: Map<string, string | true> } | string {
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
  const s = split(rest);
  if (typeof s === 'string') return { ok: false, error: `${s}\n${MSG_USAGE}` };
  const { words, flags } = s;
  const nums: Record<string, number | undefined> = {};
  for (const k of [...(op === 'search' ? [] : ['--thread']), '--timeout', '--page', '--limit', '--revision']) {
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
      set('timeout_seconds', nums['--timeout']);
      set('reply_to', str(flags, '--reply-to'));
      if (flags.has('--wait')) p.wait = true;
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
      if (flags.has('--no-wait')) p.wait = false;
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
      p.action = 'wait';
      set('timeout_seconds', nums['--timeout']);
      return { ok: true, params: p };
    case 'search':
      if (!words.length) return { ok: false, error: 'sfa-msg search <words...>' };
      p.action = 'search';
      p.query = words.join(' ');
      set('scope', str(flags, '--thread'));
      set('section', str(flags, '--section'));
      set('page', nums['--page']);
      if (flags.has('--titles')) p.sections = true;
      return { ok: true, params: p };
    case 'history':
      p.action = 'history';
      set('before', str(flags, '--before'));
      set('limit', nums['--limit']);
      return { ok: true, params: p };
    case 'sections': {
      const sub = words[0];
      if (sub !== 'list' && sub !== 'fetch' && sub !== 'add') return { ok: false, error: 'sfa-msg sections list|fetch|add' };
      p.action = 'sections';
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

/** Runs one sfa-msg command line. */
export async function runMsgCommand(grant: MsgGrant | undefined, args: readonly string[], o: { stdin?: string; signal: AbortSignal }): Promise<HostCommandReply> {
  if (!grant) return { ok: false, error: 'This agent has no sfa-msg here.' };
  if (!args.length) return { ok: false, error: MSG_USAGE };
  if (args.includes('--help') || args.includes('-h')) return { ok: true, text: MSG_USAGE };
  const parsed = parseMsgCommand(args, o.stdin);
  if (!parsed.ok) return parsed;
  const result = await grant.run(parsed.params, o.signal);
  return result.error ? { ok: false, error: result.llmContent || result.error.message } : { ok: true, text: result.llmContent };
}

/**
 * What the browser shows: chat items built from the stored conversation,
 * plus artifact and approval descriptions. Only the main conversation's
 * user and root-assistant messages become bubbles; tool calls become short
 * activity lines.
 */

import type { QuestionField } from '@sfagents/core';
import { closingTextSent, threadWriter } from '@sfagents/core';
import path from 'node:path';
import { isUsageLimitText, ChatToolNames, chatEffectOf, chatEffects, chatMessage, threadKey, type ArtifactView, type AttachmentRef, type ConfirmationRequest, type ConversationState, type MessageRecord } from '@sfagents/core';

export interface DisplayAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

export type DisplayItem =
  | { kind: 'user'; id: string; seq: number; time: string; text: string; attachments: DisplayAttachment[]; /** In a thread: the agent that wrote it. */ agent?: string; /** An inline reply: the first message of its reply thread. */ replyTo?: string; /** Sent from this GenUI view (an artifact id). */ view?: string; /** Reply works on it: false where the server refuses a reply. */ replyable?: boolean }
  | { kind: 'assistant'; id: string; seq: number; time: string; text: string; agent: string; /** The answer to an inline reply: the first message of its reply thread. */ replyTo?: string; /** Reply works on it: false where the server refuses a reply. */ replyable?: boolean }
  | { kind: 'activity'; id: string; seq: number; time: string; text: string; status?: string; /** A message to another agent: the thread it went to. */ thread?: string; agent?: string; /** The artifact a call created or updated. */ artifact?: string; /** The run that made the call, and when it started and ended (the status line). */ run?: string; runStart?: string; runEnd?: string; /** The model's plain text, or a message from SF Agents: a note among the run's steps that opens to its full text. */ note?: boolean; full?: string }
  | { kind: 'notice'; id: string; seq: number; time: string; text: string; /** The run stopped at a usage limit (the auto-resume checkbox goes by it). */ limit?: boolean }
  /** A temporary mode started or ended (a divider); messages written in between carry `mode` (its id) and `modeKind`. */
  | { kind: 'mode'; id: string; seq: number; time: string; op: 'start' | 'end'; modeId: string; modeKind: string; resolution?: string }
  /** Questions an agent asked the person; answered once the person has written since. */
  | { kind: 'questions'; id: string; seq: number; time: string; agent: string; questions: DisplayQuestion[]; answered: boolean };

export interface DisplayArtifact {
  id: string;
  title: string;
  type: string;
  filename: string;
  mime?: string;
  rev: number;
  pinned: boolean;
  /** GenUI views: kept in the artifacts (otherwise they show only in the chat). */
  saved?: boolean;
  created: string;
  updated: string;
  url: string;
  /** The file on disk, for the file manager's Quick Look. */
  file?: string;
  /** Changes whenever the file does (previews and caches key on it). */
  version: number;
  /** The file is gone (moved or deleted). */
  missing?: boolean;
  /** Application artifacts: the app's own address on the computer (opened through `url`). */
  target?: string;
}

export interface DisplayApproval {
  id: string;
  agent: string;
  tool: string;
  title: string;
  detail: string;
  /** An MCP server's question: a form to fill in, or an address to open. */
  question?: { fields: QuestionField[]; url?: string };
}

export function attachmentUrl(a: AttachmentRef): string {
  return `/api/uploads/${encodeURIComponent(a.id)}/${encodeURIComponent(path.posix.basename(a.path))}`;
}

export function displayAttachment(a: AttachmentRef): DisplayAttachment {
  return { id: a.id, name: a.name, mime: a.mime, size: a.size, url: attachmentUrl(a) };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function clip(text: string, max = 80): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** A short, human description of a tool call, e.g. "Read src/app.ts". */
export function describeCall(name: string, argsJson: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
  } catch {
    // keep empty
  }
  const file = str(args['file_path']) ?? str(args['path']);
  switch (name) {
    case 'read_file':
      return `Read ${file ? clip(file, 60) : 'a file'}`;
    case 'write_file':
      return `Wrote ${file ? clip(file, 60) : 'a file'}`;
    case 'edit':
      return `Edited ${file ? clip(file, 60) : 'a file'}`;
    case 'glob':
      return `Searched for files ${str(args['pattern']) ? `matching ${clip(String(args['pattern']), 50)}` : ''}`.trim();
    case 'grep_search':
    case 'grep':
      return `Searched for ${str(args['pattern']) ? `“${clip(String(args['pattern']), 50)}”` : 'text'}`;
    case 'list_directory':
      return `Listed ${file ? clip(file, 60) : 'a folder'}`;
    case 'run_shell_command':
    case 'shell': {
      const action = str(args['job_action']);
      const job = str(args['job_id']);
      if (action === 'list') return 'Listed background commands';
      if (action === 'output') return `Read the output of ${job ?? 'a background command'}`;
      if (action === 'stop') return `Stopped ${job ?? 'a background command'}`;
      const cmd = str(args['command'])?.trim() ?? '';
      if (args['background'] === true) return `Started \`${clip(cmd, 60)}\` in the background`;
      const words = cmd.split(/\s+/);
      if (words[0] === 'sfa-artifact') {
        const flag = (f: string) => {
          const i = words.indexOf(f);
          return i >= 0 && words[i + 1] ? words[i + 1]!.replace(/^["']|["']$/g, '') : undefined;
        };
        const title = /--title\s+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(cmd);
        const t = title ? (title[1] ?? title[2] ?? title[3]) : undefined;
        if (flag('--id')) return `Updated ${flag('--id')}${t ? ` “${clip(t, 50)}”` : ''}`;
        if (flag('--port')) return `Opened ${t ? `“${clip(t, 60)}”` : 'an app'} (port ${flag('--port')})`;
        return `Created ${t ? `“${clip(t, 60)}”` : 'an artifact'}`;
      }
      return `Ran ${cmd ? `\`${clip(cmd, 60)}\`` : 'a command'}`;
    }
    case 'invoke_child':
      return `Asked ${str(args['agent']) ?? str(args['child']) ?? 'a child agent'}${str(args['task']) ? `: ${clip(String(args['task']), 60)}` : ''}`;
    case 'message': {
      const to = str(args['to']);
      const action = str(args['action']) ?? (to ? 'send' : 'wait');
      if (action === 'react') return `Reacted ${str(args['emoji']) ?? ''}${to ? ` to ${to}` : ''}`.trim();
      if (action === 'search') return `Searched the conversation${str(args['query']) ? ` for “${clip(String(args['query']), 50)}”` : ''}`;
      if (action === 'history') return 'Looked back in the conversation';
      if (action === 'thread') return `Read the thread with ${str(args['agent']) ?? 'an agent'}`;
      if (action === 'sections') {
        if (Array.isArray(args['merge']) && args['merge'].length) return `Merged topics${str(args['title']) ? ` into “${clip(String(args['title']), 50)}”` : ''}`;
        if (str(args['op']) === 'add' || str(args['title'])) return str(args['section']) ? (str(args['title']) ? `Renamed a topic to “${clip(String(args['title']), 50)}”` : 'Reorganized topics') : `Started topic ${str(args['title']) ? `“${clip(String(args['title']), 50)}”` : ''}`.trim();
        return 'Looked back in the conversation';
      }
      if (action === 'wait' || !to) return 'Waited for messages';
      if (to === 'user') return Array.isArray(args['questions']) ? 'Asked you' : 'Sent a message';
      return `Messaged ${to}${str(args['text']) ? `: ${clip(String(args['text']), 60)}` : ''}`;
    }
    case 'message_agent':
      return `Messaged ${str(args['agent']) ?? 'an agent'}${str(args['message']) ? `: ${clip(String(args['message']), 60)}` : ''}`;
    case 'wait_for_messages':
      return 'Waited for messages';
    case 'message_user':
      return 'Sent a message';
    case 'tool_search': {
      const q = str(args['query']) ?? '';
      return /^select:/i.test(q) ? `Loaded ${clip(q.slice(7).split(',').map((n) => n.trim().replace(/^mcp__[^_]+__/, '')).filter(Boolean).join(', '), 60)}` : `Looked for tools${q ? ` for “${clip(q, 50)}”` : ''}`;
    }
    case 'create_artifact':
      if (str(args['id'])) return `Updated ${str(args['id'])}${str(args['title']) ? ` “${clip(String(args['title']), 50)}”` : ''}`;
      return `Created ${str(args['title']) ? `“${clip(String(args['title']), 60)}”` : 'an artifact'}`;
    case 'create_app_artifact':
      return `Opened ${str(args['title']) ? `“${clip(String(args['title']), 60)}”` : 'an app'}${typeof args['port'] === 'number' ? ` (port ${args['port']})` : ''}`;
    case 'update_artifact':
      return `Updated ${str(args['id']) ?? 'an artifact'}${str(args['title']) ? ` “${clip(String(args['title']), 50)}”` : ''}`;
    case 'read_artifact':
      return `Opened ${str(args['id']) ?? 'an artifact'}`;
    case 'list_artifacts':
      return 'Looked at the artifacts';
    case 'add_section':
      if (Array.isArray(args['merge']) && args['merge'].length) return `Merged topics${str(args['title']) ? ` into “${clip(String(args['title']), 50)}”` : ''}`;
      if (str(args['section'])) return str(args['title']) ? `Renamed a topic to “${clip(String(args['title']), 50)}”` : 'Reorganized topics';
      return `Started topic ${str(args['title']) ? `“${clip(String(args['title']), 50)}”` : ''}`.trim();
    case 'edit_section':
      return 'Reorganized topics';
    case 'search_conversation':
    case 'search_sections':
      return `Searched the conversation${str(args['query']) ? ` for “${clip(String(args['query']), 50)}”` : ''}`;
    case 'fetch_section':
    case 'list_sections':
      return 'Looked back in the conversation';
    default:
      if (name.startsWith('mcp__')) {
        const [, server, tool] = name.split('__');
        return `Used ${tool ?? name} (${server})`;
      }
      return `Used ${name}`;
  }
}

/** A question for the person, as a card shows it. */
export interface DisplayQuestion {
  question: string;
  options: string[];
  multiple?: boolean;
}

/** What a message to the person says (and asks): message with "to": "user", or the older message_user. */
export function messageToUser(name: string, argsJson: string): { text?: string; questions?: DisplayQuestion[] } | undefined {
  if (name !== 'message' && name !== 'message_user') return undefined;
  let args: { to?: unknown; text?: unknown; questions?: unknown };
  try {
    args = JSON.parse(argsJson) as typeof args;
  } catch {
    return undefined;
  }
  // An inline reply ("reply_to") shows under its message, not as a bubble.
  const a = args as { action?: unknown; reply_to?: unknown };
  if (name === 'message' && (args.to !== 'user' || (a.action ?? 'send') !== 'send' || a.reply_to !== undefined)) return undefined;
  const text = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
  const questions = Array.isArray(args.questions)
    ? (args.questions as Array<{ question?: unknown; options?: unknown; multiple?: unknown }>)
        .filter((q) => q && typeof q.question === 'string' && q.question.trim())
        .map((q) => ({
          question: String(q.question),
          options: Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string' && !!o.trim()).slice(0, 6) : [],
          ...(q.multiple === true ? { multiple: true } : {}),
        }))
    : [];
  if (!text && !questions.length) return undefined;
  return { ...(text ? { text } : {}), ...(questions.length ? { questions } : {}) };
}

/** Who an event in an agent's context is from, and its text: another agent ("[from worker] ...") or SF Agents itself ("[SF Agents] ..."). */
export function eventSender(content: string, fallback: string): { from: string; system: boolean; text: string } {
  const system = /^\[SF Agents\]\s*/.exec(content);
  if (system) return { from: 'SF Agents', system: true, text: content.slice(system[0].length) };
  const agent = /^\[from ([^,\]]+)[^\]]*\]\s*/.exec(content);
  return agent ? { from: agent[1]!, system: false, text: content.slice(agent[0].length) } : { from: fallback, system: false, text: content };
}

/** The thread a mid-run message from another agent came through: the one the receiving agent shares with it. */
function agentThread(content: string, from: string, run: string, state: ConversationState): { thread?: string } {
  const to = state.runs.get(run)?.start?.agent;
  if (!to) return {};
  const instance = Number(/^\[from [^,\]]*, thread (\d+)/.exec(content)?.[1] ?? 1);
  return { thread: threadKey(to, from, instance) };
}

/** Display items for messages with seq > `afterSeq`, at most `limit` from the end. */
/** A message_agent call: which agent, and the key of their thread 1 (the usual one). */
function threadOf(name: string, argsJson: string, from: string): { thread?: string; agent?: string } {
  if (name !== 'message_agent' && name !== 'message') return {};
  try {
    const args = JSON.parse(argsJson) as { agent?: unknown; to?: unknown; thread?: unknown };
    const agent = name === 'message' ? args.to : args.agent;
    if (typeof agent !== 'string' || agent === 'user') return {};
    return { agent, thread: threadKey(from, agent, typeof args.thread === 'number' ? args.thread : 1) };
  } catch {
    return {};
  }
}

/** The artifact a create_artifact (or older update_artifact) call made or changed. */
function artifactOf(name: string, argsJson: string, created: string | undefined): { artifact?: string } {
  // The record a call wrote (sfa-artifact in a shell call, or the older tools) names its artifact.
  if (created) return { artifact: created };
  if (name === 'create_app_artifact') return {};
  // update_artifact is from older conversations; create_artifact with "id" replaced it.
  if (name !== 'update_artifact' && name !== 'create_artifact') return {};
  try {
    const id = (JSON.parse(argsJson) as { id?: unknown }).id;
    return typeof id === 'string' ? { artifact: id } : {};
  } catch {
    return {};
  }
}

/**
 * Inline replies: every reply, and the answer to it, belongs to the thread
 * of the first message replied to (a reply to a reply joins the same
 * thread, as in Messages).
 */
export function replyRoots(state: ConversationState): { messages: Map<string, string>; runs: Map<string, string> } {
  const messages = new Map<string, string>(); // message id → thread root
  const runs = new Map<string, string>(); // run id → thread root
  for (const m of state.records) {
    if (m.kind === 'sent') {
      if (m.op !== 'send' || m.to !== 'user') continue;
      const root = m.target ? (messages.get(m.target) ?? m.target) : runs.get(m.run);
      if (root) messages.set(m.id, root);
      continue;
    }
    if (m.kind !== 'message') continue;
    if (m.role === 'user' && m.event) continue;
    if (m.role === 'user' && m.replyTo) {
      const root = messages.get(m.replyTo) ?? m.replyTo;
      messages.set(m.id, root);
      runs.set(m.run, root);
    } else if (m.role === 'user') {
      // A message that joined a run while it worked: what follows answers it, in the main chat.
      runs.delete(m.run);
    } else if (m.role === 'assistant') {
      const root = runs.get(m.run);
      if (root) messages.set(m.id, root);
    }
  }
  return { messages, runs };
}

export function displayItems(
  state: ConversationState,
  options: { before?: number; limit?: number; /** A run in progress, shown live instead. */ hideRun?: string; /** A thread between agents: user messages carry who wrote them. */ thread?: boolean } = {},
): { items: DisplayItem[]; more: boolean } {
  const items: DisplayItem[] = [];
  const results = new Map<string, string | undefined>();
  for (const m of state.messages) if (m.role === 'tool' && m.callId) results.set(`${m.run}:${m.callId}`, m.status);
  // The artifact each call made or changed, by run and call id.
  const created = new Map<string, string>();
  for (const r of state.records) {
    if (r.kind === 'artifact' && r.run && r.callId && r.type !== 'agent_transcript') created.set(`${r.run}:${r.callId}`, r.id);
    else if (r.kind === 'artifact_update' && r.run && r.callId) created.set(`${r.run}:${r.callId}`, r.artifact);
  }
  const roots = replyRoots(state);
  const chat = chatEffects(state);
  // Runs that spoke to the person through message (a bubble or an inline reply that went through):
  // their plain text was for SF Agents, not for the person, so the chat leaves it out (the transcript keeps it).
  const spoke = new Set<string>();
  for (const m of state.messages) {
    if (m.role !== 'assistant') continue;
    for (const c of m.toolCalls ?? []) {
      if (results.get(`${m.run}:${c.id}`) !== 'ok') continue;
      if (chat.replies.has(`${m.id}:${c.id}`) || messageToUser(c.name, c.arguments)) spoke.add(m.run);
    }
  }
  for (const s of state.sentById.values()) {
    // In a thread between agents: a run that answered with sfa-msg reply, whose closing text was not sent.
    // A reaction to the person's message answers them too: the line the model ends with after it is not a reply.
    if ((s.op === 'send' || s.op === 'react') && s.to === 'user') spoke.add(s.run);
    else if (s.op === 'send' && options.thread && s.answer && !closingTextSent(state, s.run)) spoke.add(s.run);
  }
  // The run shown live: messages the person sent while it worked show among its live steps.
  let liveRunUser = false;
  let lastAgent: string | undefined;
  for (const record of state.records) {
    if (options.before !== undefined && record.seq >= options.before) break;
    if (record.kind === 'message') {
      const m = record as MessageRecord;
      if (m.role === 'user' && m.event === 'agent') {
        // Another agent's message that reached the agent while it worked.
        const { from, system, text } = eventSender(m.content, m.agent);
        // From SF Agents (an approval's result, a wait or schedule firing, a job's exit): a note among the steps of
        // the run it started or joined, at its top when it started it, opening to the whole text. From another agent:
        // a link to their thread, or a note when there is none.
        const thread = system ? {} : agentThread(m.content, from, m.run, state);
        const run = state.runs.get(m.run);
        const note = !thread.thread ? { note: true, full: text, ...(run?.start ? { run: m.run, runStart: run.start.time, runEnd: run.end?.time } : {}) } : {};
        items.push({ kind: 'activity', id: m.id, seq: m.seq, time: m.time, text: `${from}: ${clip(text, 80)}`, status: 'ok', ...(system ? {} : { agent: from }), ...thread, ...note });
      } else if (m.role === 'user' && m.event) {
        // A note SF Agents wrote for the person (a reaction): the badge shows it.
      } else if (m.role === 'user' && m.run === options.hideRun && liveRunUser) {
        // Shown live, after the steps the agent took before it.
      } else if (m.role === 'user') {
        if (m.run === options.hideRun) liveRunUser = true;
        const replyTo = roots.messages.get(m.id);
        items.push({ kind: 'user', id: m.id, seq: m.seq, time: m.time, text: m.content, attachments: (m.attachments ?? []).map(displayAttachment), ...(options.thread ? { agent: m.agent } : {}), ...(replyTo ? { replyTo } : {}), ...(m.view ? { view: m.view } : {}), replyable: chatMessage(state, m.id) !== undefined });
      } else if (m.role === 'assistant' && m.run !== options.hideRun) {
        const replyTo = roots.runs.get(m.run);
        if (m.content.trim()) {
          // In a thread between agents the closing text is the answer. In the chat with the person it is the
          // model's plain text, written without sfa-msg: it is for SF Agents, so it shows only among the run's
          // steps in the status sheet, never as a bubble.
          if (options.thread && !spoke.has(m.run)) items.push({ kind: 'assistant', id: m.id, seq: m.seq, time: m.time, text: m.content, agent: m.agent, ...(replyTo ? { replyTo } : {}), replyable: chatMessage(state, m.id) !== undefined });
          else if (!options.thread) items.push({ kind: 'activity', id: `${m.id}:text`, seq: m.seq, time: m.time, run: m.run, runStart: state.runs.get(m.run)?.start?.time, runEnd: state.runs.get(m.run)?.end?.time, text: m.content, status: 'ok', note: true, full: m.content });
        }
        for (const c of m.toolCalls ?? []) {
          const effect = chatEffectOf(c.name, c.arguments);
          if (c.name === 'keep_section' || (effect && 'react' in effect)) continue; // the topic; a reaction shows as its badge
          // What it said to the person has its own record, shown below.
          if (c.name === 'message' && state.sentByCall.get(`${m.run}:${c.id}`)?.some((s) => s.to === 'user')) continue;
          const inline = chat.replies.get(`${m.id}:${c.id}`);
          if (inline) {
            items.push({ kind: 'assistant', id: `${m.id}:${c.id}`, seq: m.seq, time: m.time, text: inline.text, agent: m.agent, replyTo: roots.messages.get(inline.messageId) ?? inline.messageId, replyable: chatMessage(state, `${m.id}:${c.id}`) !== undefined });
            continue;
          }
          if (c.name === ChatToolNames.REPLY_INLINE) continue;
          // A message to the person mid-turn: a bubble like any reply.
          const said = messageToUser(c.name, c.arguments);
          if (said) {
            // A send that failed (invalid parameters, denied) never reached the person.
            const status = results.get(`${m.run}:${c.id}`);
            if (status !== undefined && status !== 'ok') continue;
            if (said.text) items.push({ kind: 'assistant', id: `${m.id}:${c.id}`, seq: m.seq, time: m.time, text: said.text, agent: m.agent, ...(replyTo ? { replyTo } : {}), replyable: chatMessage(state, `${m.id}:${c.id}`) !== undefined });
            if (said.questions) items.push({ kind: 'questions', id: `${m.id}:${c.id}:q`, seq: m.seq, time: m.time, agent: m.agent, questions: said.questions, answered: false });
            continue;
          }
          items.push({ kind: 'activity', id: `${m.id}:${c.id}`, seq: m.seq, time: m.time, run: m.run, runStart: state.runs.get(m.run)?.start?.time, runEnd: state.runs.get(m.run)?.end?.time, text: describeCall(c.name, c.arguments), status: results.get(`${m.run}:${c.id}`) ?? 'unknown', ...threadOf(c.name, c.arguments, m.agent), ...artifactOf(c.name, c.arguments, created.get(`${m.run}:${c.id}`)) });
        }
      }
    } else if (record.kind === 'run_start' && record.parentRun === undefined) {
      // The person handed the conversation to another agent.
      if (lastAgent !== undefined && record.agent !== lastAgent) items.push({ kind: 'notice', id: `n${record.seq}`, seq: record.seq, time: record.time, text: `Switched to ${record.agent} (${record.model})` });
      lastAgent = record.agent;
    } else if (record.kind === 'sent') {
      // Something the agent said with sfa-msg. A reaction shows as its badge; the live run shows its own.
      if (record.op !== 'send' || record.run === options.hideRun) continue;
      if (record.to === 'user' || (options.thread && record.to === threadWriter(state, record.run))) {
        const replyTo = roots.messages.get(record.id);
        if (record.text?.trim()) items.push({ kind: 'assistant', id: record.id, seq: record.seq, time: record.time, text: record.text, agent: record.agent, ...(replyTo ? { replyTo } : {}), replyable: chatMessage(state, record.id) !== undefined });
        if (record.questions?.length) {
          const questions = record.questions.map((q) => ({ question: q.question, options: (q.options ?? []).slice(0, 6), ...(q.multiple ? { multiple: true } : {}) }));
          items.push({ kind: 'questions', id: `${record.id}:q`, seq: record.seq, time: record.time, agent: record.agent, questions, answered: false });
        }
      } else if (state.runs.get(record.run)?.requested.get(record.callId ?? '')?.name !== 'message') {
        // To another agent, from the shell: a step that opens their thread (a message tool call is that step itself).
        items.push({ kind: 'activity', id: record.id, seq: record.seq, time: record.time, text: `To ${record.to}: ${clip(record.text ?? '', 80)}`, status: 'ok', agent: record.to, ...(record.thread ? { thread: record.thread } : { note: true, full: record.text ?? '' }) });
      }
    } else if (record.kind === 'mode') {
      items.push({ kind: 'mode', id: `x${record.seq}`, seq: record.seq, time: record.time, op: record.op, modeId: record.id, modeKind: state.modes.get(record.id)?.mode ?? 'aside', ...(state.modes.get(record.id)?.resolution ? { resolution: state.modes.get(record.id)!.resolution as string } : {}) });
    } else if (record.kind === 'context_reset') {
      items.push({ kind: 'notice', id: `n${record.seq}`, seq: record.seq, time: record.time, text: 'Context cleared' });
    } else if (record.kind === 'run_end' && record.status !== 'GOAL' && state.runs.get(record.run)?.start?.parentRun === undefined) {
      const why = record.status === 'CANCELLED' ? 'Stopped' : record.status === 'MAX_TURNS' ? 'Stopped: turn limit reached' : record.status === 'TIMEOUT' ? 'Stopped: time limit reached' : `Error${record.error ? `: ${clip(record.error, 160)}` : ''}`;
      items.push({ kind: 'notice', id: `n${record.seq}`, seq: record.seq, time: record.time, text: why, ...(record.status === 'ERROR' && isUsageLimitText(record.error) ? { limit: true } : {}) });
    } else if (record.kind === 'interrupted') {
      items.push({ kind: 'notice', id: `n${record.seq}`, seq: record.seq, time: record.time, text: 'A previous run was interrupted; nothing was retried' });
    }
  }
  // Temporary modes: what was said in one carries its id; a discarded one is gone from the chat; a merged one is part of the thread.
  if (state.modes.size) {
    const modeAt = (seq: number) => {
      for (const m of state.modes.values()) if (seq >= m.startSeq && (m.endSeq === undefined || seq <= m.endSeq)) return m;
      return undefined;
    };
    const kept: DisplayItem[] = [];
    for (const it of items) {
      const mode = modeAt(it.seq);
      if (mode?.resolution === 'discard') continue;
      if (mode && it.kind !== 'mode' && mode.resolution !== 'merge') Object.assign(it, { mode: mode.id, modeKind: mode.mode });
      kept.push(it);
    }
    items.splice(0, items.length, ...kept);
  }
  // A question card is answered by the person's next message.
  let wroteSince = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user') wroteSince = true;
    else if (it.kind === 'questions') it.answered = wroteSince;
  }
  const limit = options.limit ?? 300;
  const more = items.length > limit;
  return { items: more ? items.slice(items.length - limit) : items, more };
}

export function displayArtifact(v: ArtifactView, file?: string, stat?: { mtimeMs: number; size: number } | null): DisplayArtifact {
  if (v.url) {
    return {
      id: v.id,
      title: v.title,
      type: 'app',
      filename: v.url.replace(/^https?:\/\//, ''),
      rev: v.rev,
      pinned: v.pinned,
      created: v.createdTime,
      updated: v.updatedTime,
      url: `/apps/${encodeURIComponent(v.id)}/`,
      target: v.url,
      version: v.rev,
    };
  }
  const filename = file ? path.basename(file) : v.path ? path.posix.basename(v.path) : v.title;
  return {
    id: v.id,
    title: v.title,
    type: v.type,
    filename,
    mime: v.mime,
    rev: v.rev,
    pinned: v.pinned,
    ...(v.type === 'genui' ? { saved: v.saved } : {}),
    created: v.createdTime,
    updated: stat ? new Date(stat.mtimeMs).toISOString() : v.updatedTime,
    url: `/api/artifacts/${encodeURIComponent(v.id)}/raw`,
    ...(file ? { file } : {}),
    version: stat ? Math.round(stat.mtimeMs) * 1000 + v.rev : v.rev,
    ...(v.file && !stat ? { missing: true } : {}),
  };
}

export function describeApproval(id: string, request: ConfirmationRequest): DisplayApproval {
  const d = request.details;
  let detail = '';
  switch (d.type) {
    case 'exec':
      detail = `$ ${d.command}\nin ${d.cwd}`;
      break;
    case 'mcp':
      detail = `${d.serverName} · ${d.toolName}\n${JSON.stringify(d.args, null, 2).slice(0, 2000)}`;
      break;
    case 'info':
      detail = d.prompt;
      break;
  }
  return { id, agent: request.agentPath.join(' › '), tool: request.toolName, title: d.title, detail };
}

export interface DisplaySection {
  id: string;
  title: string;
  parent: string | null;
  depth: number;
  /** First message of the section or its subsections: where a jump lands. */
  first: { id: string; seq: number };
  /** Messages in the section and its subsections (excluding tool results). */
  messages: number;
  current: boolean;
}

/**
 * The semantic index for the scroll rail: every section that has messages
 * (directly or through subsections), in the order its first message
 * appears in the thread, so the newest topic is last. Parents come before
 * their subsections when they start at the same message.
 */
export function displaySections(state: ConversationState): DisplaySection[] {
  const own = new Map<string, MessageRecord[]>();
  // What agents said with sfa-msg counts like any message.
  const said = [...state.sentById.keys()].map((id) => state.sentAsMessage(id)).filter((m) => m !== undefined);
  for (const m of [...state.messages, ...said].sort((a, b) => a.seq - b.seq)) {
    if (m.role === 'tool') continue;
    const s = state.sectionOf(m.id);
    if (!s) continue;
    const list = own.get(s) ?? [];
    list.push(m);
    own.set(s, list);
  }
  const depthOf = (id: string): number => {
    let d = 0;
    let cur = state.sections.get(id)?.parent ?? null;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      d++;
      cur = state.sections.get(cur)?.parent ?? null;
    }
    return d;
  };
  const out: DisplaySection[] = [];
  for (const s of state.sections.values()) {
    let first: MessageRecord | undefined;
    let count = 0;
    for (const [sid, msgs] of own) {
      // Is sid s itself or below it?
      let cur: string | null = sid;
      const seen = new Set<string>();
      while (cur && cur !== s.id && !seen.has(cur)) {
        seen.add(cur);
        cur = state.sections.get(cur)?.parent ?? null;
      }
      if (cur !== s.id) continue;
      count += msgs.length;
      if (!first || msgs[0]!.seq < first.seq) first = msgs[0];
    }
    if (!first) continue;
    out.push({ id: s.id, title: s.title, parent: s.parent, depth: depthOf(s.id), first: { id: first.id, seq: first.seq }, messages: count, current: state.currentSection === s.id });
  }
  return out.sort((a, b) => a.first.seq - b.first.seq || a.depth - b.depth);
}

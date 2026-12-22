/**
 * What the agent did in the chat besides plain messages, read from the
 * record: its reactions on the person's messages and its inline replies.
 * Both are `sent` records, written when they went through. Conversations
 * from before those had them only as tool calls (message, and earlier
 * react_to_message and reply_inline), whose arguments are still read.
 */

import type { ConversationState } from './state.js';

/** The older tools, still read from stored conversations. */
export const ChatToolNames = {
  REACT: 'react_to_message',
  REPLY_INLINE: 'reply_inline',
} as const;

export { USER_REACTIONS as AGENT_REACTIONS } from '../agents/message-agent.js';

/** A call's effect in the chat: a reaction, an inline reply, or neither. */
export function chatEffectOf(name: string, argsJson: string): { react: { target: string; emoji: string | null } } | { reply: { target: string; text: string } } | undefined {
  if (name !== 'message' && name !== ChatToolNames.REACT && name !== ChatToolNames.REPLY_INLINE) return undefined;
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(argsJson) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const id = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/^\[|\]$/g, '') : '');
  if (name === ChatToolNames.REACT || (name === 'message' && args['action'] === 'react' && typeof args['message_id'] === 'string')) {
    return { react: { target: id(args['message_id']), emoji: typeof args['emoji'] === 'string' ? args['emoji'] : null } };
  }
  if (name === ChatToolNames.REPLY_INLINE && typeof args['text'] === 'string') return { reply: { target: id(args['message_id']), text: args['text'] } };
  if (name === 'message' && args['to'] === 'user' && typeof args['reply_to'] === 'string' && typeof args['text'] === 'string' && (args['action'] ?? 'send') === 'send') {
    return { reply: { target: id(args['reply_to']), text: args['text'] } };
  }
  return undefined;
}

/**
 * The record behind a message shown in the chat, from the id the chat gives
 * it: a stored message id (`m12`), or `<message id>:<call id>` for what the
 * agent said through the message tool (a bubble or an inline reply, which
 * the record keeps as a tool call, so the message itself may have no text).
 * Reply, react, quoting and the message menus all go through this. Returns
 * the id to store and the text the person sees, or undefined when the id is
 * not a message the person can see (unknown, a tool result, a note, a failed
 * send, or something said in a temporary mode that was discarded).
 */
export function chatMessage(state: ConversationState, id: string): { id: string; text: string } | undefined {
  if (!id) return undefined;
  const visible = (m: { mode?: string }) => !m.mode || state.modes.get(m.mode)?.resolution !== 'discard';
  const sent = state.sentById.get(id);
  if (sent) return sent.op === 'send' && sent.to === 'user' && sent.text?.trim() && visible(sent) ? { id, text: sent.text } : undefined;
  const direct = state.messageById.get(id);
  if (direct) {
    if (direct.role === 'tool' || direct.event || !visible(direct)) return undefined;
    if (direct.role === 'user') return { id, text: direct.content };
    if (direct.content.trim()) return { id, text: direct.content };
    // The text went out through the message tool: the first send that reached the person.
    for (const c of direct.toolCalls ?? []) {
      const records = state.sentByCall.get(`${direct.run}:${c.id}`);
      const said = records ? records.map((r) => chatMessage(state, r.id)).find((r) => r !== undefined) : chatMessage(state, `${id}:${c.id}`);
      if (said) return { id, text: said.text };
    }
    return undefined;
  }
  const cut = id.indexOf(':');
  if (cut <= 0) return undefined;
  const m = state.messageById.get(id.slice(0, cut));
  const callId = id.slice(cut + 1);
  const call = m?.role === 'assistant' ? m.toolCalls?.find((c) => c.id === callId) : undefined;
  if (!m || !call || !visible(m) || state.runs.get(m.run)?.results.get(callId)?.status !== 'ok') return undefined;
  const effect = chatEffectOf(call.name, call.arguments);
  if (effect && 'reply' in effect) return { id, text: effect.reply.text };
  if (effect) return undefined; // a reaction
  if (call.name !== 'message' && call.name !== 'message_user') return undefined;
  try {
    const args = JSON.parse(call.arguments) as { to?: unknown; action?: unknown; text?: unknown };
    if (call.name === 'message' && (args.to !== 'user' || (args.action ?? 'send') !== 'send')) return undefined;
    return typeof args.text === 'string' && args.text.trim() ? { id, text: args.text } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the agent did in the chat, from the record: its reaction on each of
 * the person's messages, and its inline replies (by the id the chat gives
 * them: the sent record's, or `<message id>:<call id>` in older ones).
 */
export function chatEffects(state: ConversationState): { reactions: Record<string, string>; replies: Map<string, { messageId: string; text: string }> } {
  const reactions: Record<string, string> = {};
  const replies = new Map<string, { messageId: string; text: string }>();
  for (const m of state.messages) {
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    const run = state.runs.get(m.run);
    for (const c of m.toolCalls) {
      if (state.sentByCall.has(`${m.run}:${c.id}`)) continue; // read from its record below
      const effect = chatEffectOf(c.name, c.arguments);
      if (!effect || run?.results.get(c.id)?.status !== 'ok') continue;
      if ('react' in effect) {
        if (effect.react.emoji) reactions[effect.react.target] = effect.react.emoji;
        else delete reactions[effect.react.target];
      } else replies.set(`${m.id}:${c.id}`, { messageId: effect.reply.target, text: effect.reply.text });
    }
  }
  for (const s of state.sentById.values()) {
    if (s.to !== 'user' || !s.target) continue;
    if (s.op === 'react') {
      if (s.emoji) reactions[s.target] = s.emoji;
      else delete reactions[s.target];
    } else if (s.text) replies.set(s.id, { messageId: s.target, text: s.text });
  }
  return { reactions, replies };
}

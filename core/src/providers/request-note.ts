import type { ChatMessage } from './types.js';

/**
 * Appends a request's note (ModelRequest.note) to its newest message, as text
 * after everything already there. Call it after placing cache markers: the
 * note is gone from the next request, so nothing marked may contain it.
 * Returns a copy; the history is left as it is.
 */
export function appendToLast(messages: readonly ChatMessage[], text: string | undefined): ChatMessage[] {
  const out = [...messages];
  const last = out.at(-1);
  if (!text || !last || out.length < 2 || (last.role !== 'tool' && last.role !== 'user')) return out;
  // Content is a list of parts for images, and once a cache marker was placed on it.
  const content = last.content as unknown;
  const next = typeof content === 'string' ? `${content}\n\n${text}` : Array.isArray(content) ? [...content, { type: 'text', text: `\n\n${text}` }] : undefined;
  if (next !== undefined) out[out.length - 1] = { ...last, content: next } as unknown as ChatMessage;
  return out;
}

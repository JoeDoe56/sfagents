/**
 * Reactions: one emoji per message, added from the chat (double-tap or
 * hold → Add Reaction). They are for the reader only, so they live beside
 * the conversation's records rather than in them.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic, type ConversationDatabase } from '@sfagents/core';

/** At most a short emoji sequence (flags, skin tones and ZWJ families fit). */
const MAX_EMOJI_LENGTH = 32;

export function isEmoji(value: string): boolean {
  if (!value || value.length > MAX_EMOJI_LENGTH) return false;
  const keycapsOut = value.replace(/[#*0-9]️?⃣/gu, '⬛');
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(keycapsOut) && !/[\p{L}\p{N}\s]/u.test(keycapsOut);
}

export class ReactionStore {
  private readonly file: string | undefined;
  private value: Record<string, string> = {};

  /**
   * In the conversation database when there is one (web-reactions.json from
   * before it is imported once, into the first thread opened: the main one).
   * Without a folder (an incognito chat) the reactions stay in memory.
   */
  constructor(
    stateDir: string | undefined,
    private readonly stored?: { db: ConversationDatabase; thread: string },
  ) {
    this.file = stateDir ? path.join(stateDir, 'web-reactions.json') : undefined;
    if (stored) {
      const { db, thread } = stored;
      db.importOnce('web-reactions', () => {
        for (const [id, emoji] of Object.entries(this.fromFile())) {
          try {
            db.putReaction(thread, id, emoji);
          } catch {
            // its message is not in the thread
          }
        }
      });
      this.value = db.reactions(thread);
    } else this.value = this.fromFile();
  }

  private fromFile(): Record<string, string> {
    if (!this.file) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string' && isEmoji(e[1])));
    } catch {
      return {}; // none saved yet
    }
  }

  all(): Record<string, string> {
    return { ...this.value };
  }

  /** Sets (or with null, removes) the reaction on message `id`. */
  set(id: string, emoji: string | null): Record<string, string> {
    this.stored?.db.putReaction(this.stored.thread, id, emoji);
    if (emoji) this.value[id] = emoji;
    else delete this.value[id];
    if (this.file && !this.stored) writeFileAtomic(this.file, JSON.stringify(this.value, null, 2));
    return this.all();
  }
}

/**
 * A small piece of page state (a JSON value): a row in the conversation
 * database, or a file when there is no database. A file from before the
 * database is imported the first time and then left alone.
 */

import type { ConversationDatabase } from '@sfagents/core';
import { readJsonFile, writeFileAtomic } from '@sfagents/core';

export interface StateSlot {
  read(): unknown;
  write(value: unknown): void;
}

export function stateSlot(key: string, file: string, db?: ConversationDatabase): StateSlot {
  const fromFile = () => readJsonFile<unknown>(file, null);
  if (!db) return { read: fromFile, write: (value) => writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`) };
  return {
    read() {
      const stored = db.appState(key);
      if (stored !== undefined) return stored;
      const old = fromFile();
      if (old !== null) db.putAppState(key, old);
      return old;
    },
    write: (value) => db.putAppState(key, value),
  };
}

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase } from '@sfagents/core';
import { makeTempDir } from './helpers.js';

describe('usage snapshots', () => {
  test('a provider reading is saved in the database and comes back after reopening', () => {
    const file = path.join(makeTempDir(), 'sfagents.db');
    const db = ConversationDatabase.open(file);
    db.putUsageSnapshot('openrouter-1', 1000, JSON.stringify({ updated: 1000, credits: { used: 3.2, limit: 10, remaining: 6.8, limitReset: 'weekly' } }));
    db.close();
    const again = ConversationDatabase.open(file);
    const saved = again.usageSnapshot('openrouter-1');
    const missing = again.usageSnapshot('missing');
    again.close();
    assert.ok(saved);
    assert.equal(saved.at, 1000);
    assert.equal(JSON.parse(saved.json).credits.remaining, 6.8);
    assert.equal(missing, undefined);
  });
});

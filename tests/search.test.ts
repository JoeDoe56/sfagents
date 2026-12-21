import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase, Embedder, SearchIndexer, searchThreads, ftsQuery, VECTOR_DIMS, type ConversationStore } from '@sfagents/core';
import { makeTempDir } from './helpers.js';

const MAIN = { conversationKind: 'main' as const };

function say(store: ConversationStore, content: string, role: 'user' | 'assistant' = 'user') {
  if (role === 'user') return store.append({ kind: 'message', id: `m${store.state.nextSeq}`, run: 'r1', role: 'user', agent: 'main', content });
  return store.append({ kind: 'message', id: `m${store.state.nextSeq}`, run: 'r1', role: 'assistant', agent: 'main', model: 'test', content } as never);
}

/** A stand-in embedder: a vector per known word, so "meaning" is predictable without the model. */
class FakeEmbedder extends Embedder {
  constructor(private readonly topics: string[]) {
    super();
  }
  private vec(text: string): Float32Array {
    const v = new Float32Array(VECTOR_DIMS);
    const t = text.toLowerCase();
    this.topics.forEach((w, i) => {
      if (t.includes(w)) v[i] = 1;
    });
    if (!v.some((x) => x)) v[VECTOR_DIMS - 1] = 1;
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  }
  override async embedQuery(q: string) {
    return this.vec(q);
  }
  override async embedDocuments(texts: readonly string[]) {
    return texts.map((t) => this.vec(t));
  }
}

describe('search (phase 4)', () => {
  test('ftsQuery quotes words, so query syntax is never parsed', () => {
    assert.equal(ftsQuery('Display "driver" OR (x'), '"display"* "driver"* "or"* "x"*');
  });

  test('the word index is written with the message and survives reopening', () => {
    const file = path.join(makeTempDir(), 'sfagents.db');
    const db = ConversationDatabase.open(file);
    const s = db.thread('main', MAIN);
    say(s, 'The virtual display driver needed safe mode');
    say(s, 'Streaming froze at 19.94 seconds');
    s.close();
    db.close();
    const again = ConversationDatabase.open(file);
    assert.deepEqual(again.lexicalSearch('display driv', ['main']).map((h) => h.id), ['m2']);
    assert.deepEqual(again.lexicalSearch('display', ['other']), []);
    again.close();
  });

  test('words and meaning are fused; filters and modes apply', async () => {
    const db = ConversationDatabase.open(':memory:');
    const s = db.thread('main', MAIN);
    say(s, 'The sheet glass lags behind when it moves');
    say(s, 'Refraction of the buttons looks wrong', 'assistant');
    say(s, 'Lunch was good');
    const embedder = new FakeEmbedder(['glass', 'refraction']);
    const indexer = new SearchIndexer(db, embedder, { delayMs: 0 });
    await indexer.drain();
    assert.deepEqual(db.embeddingProgress(), { done: 3, total: 3 });
    const threads = [{ id: 'main', label: 'user', state: s.state }];
    // "glass" by words finds m2; by meaning also m3 (refraction shares no word with the query but the fake vector puts "glass refraction" near both).
    const r = await searchThreads(threads, 'glass refraction', { database: db, embedder });
    assert.equal(r.semantic, true);
    const ids = r.hits.map((h) => h.messageId);
    assert.ok(ids.includes('m2') && ids.includes('m3'), ids.join(','));
    assert.ok(!ids.includes('m4'));
    const onlyUser = await searchThreads(threads, 'glass refraction', { database: db, embedder, agent: 'nobody' });
    assert.equal(onlyUser.total, 0);
    // Without the database: the old scan, words only.
    const plain = await searchThreads(threads, 'lunch', {});
    assert.deepEqual(plain.hits.map((h) => h.messageId), ['m4']);
    indexer.stop();
    s.close();
    db.close();
  });

  test('search spans several threads and labels them', async () => {
    const db = ConversationDatabase.open(':memory:');
    const a = db.thread('main', MAIN);
    const b = db.thread('main--worker', { conversationKind: 'thread', agent: 'main,worker' });
    say(a, 'deploy the parser');
    say(b, 'parser tests pass');
    const r = await searchThreads(
      [
        { id: 'main', label: 'user', state: a.state },
        { id: 'main--worker', label: 'worker', state: b.state },
      ],
      'parser',
      { database: db },
    );
    assert.deepEqual(new Set(r.hits.map((h) => h.threadLabel)), new Set(['user', 'worker']));
    await assert.rejects(searchThreads([{ id: 'main', label: 'user', state: a.state }, { id: 'main--worker', label: 'worker', state: b.state }], 'parser', { database: db, section: 's1' }));
    a.close();
    b.close();
    db.close();
  });
});

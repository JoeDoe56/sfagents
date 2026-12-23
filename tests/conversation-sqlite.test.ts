import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgentRuntime, loadAgentTree, ConversationDatabase, ConversationService, ConversationStorageError, FileConversationStore, ThreadService, InvalidOperationError, readConversation, parseConversation, serializeConversation, type ConversationStore } from '@sfagents/core';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

const MAIN = { conversationKind: 'main' as const };

function appendUser(store: ConversationStore, content: string) {
  return store.append({ kind: 'message', id: `m${store.state.nextSeq}`, run: 'r1', role: 'user', agent: 'main', content });
}

describe('SQLite conversation database', () => {
  test('creates, appends and reopens a thread with identical state', () => {
    const file = path.join(makeTempDir(), 'sfagents.db');
    const db = ConversationDatabase.open(file);
    const store = db.thread('main', MAIN);
    appendUser(store, 'first');
    appendUser(store, 'second\r\nwith CRLF and <!-- sfa:end x --> and \u{1F600}');
    const before = JSON.stringify(store.state.records);
    store.close();
    db.close();

    const again = ConversationDatabase.open(file);
    const reopened = again.thread('main', MAIN);
    assert.deepEqual(reopened.state.messages.map((m) => m.content), ['first', 'second\r\nwith CRLF and <!-- sfa:end x --> and \u{1F600}']);
    assert.equal(JSON.stringify(reopened.state.records), before, 'records come back exactly');
    // The Markdown export reads back the same (fence markers are random per write, so compare parsed).
    assert.equal(parseConversation(serializeConversation(reopened.state.records)).records.length, reopened.state.records.length);
    appendUser(reopened, 'third');
    assert.equal(again.records('main').length, 4);
    reopened.close();
    again.close();
  });

  test('invalid records are refused before anything is written', () => {
    const db = ConversationDatabase.open(':memory:');
    const store = db.thread('main', MAIN);
    const n = db.records('main').length;
    assert.throws(() => store.append({ kind: 'message', id: 'm9', run: 'r1', role: 'tool', agent: 'main', callId: 'nope', tool: 'x', content: 'x' }), InvalidOperationError);
    assert.equal(db.records('main').length, n);
    appendUser(store, 'still works');
    db.close();
  });

  test('threads are separate; messages are found by thread; a thread opens once', () => {
    const db = ConversationDatabase.open(':memory:');
    const main = db.thread('main', MAIN);
    const t = db.thread('main--helper', { conversationKind: 'thread', agent: 'main,helper' });
    appendUser(main, 'to the person');
    appendUser(t, 'between agents');
    appendUser(t, 'more');
    assert.equal(main.state.messages.length, 1);
    assert.equal(t.state.messages.length, 2);
    const list = db.threads();
    assert.deepEqual(list.map((x) => x.id).sort(), ['main', 'main--helper']);
    assert.equal(list.find((x) => x.id === 'main--helper')!.messages, 2);
    assert.equal(db.threadOfMessage('main--helper/m2'), 'main--helper');
    assert.throws(() => db.thread('main', MAIN), /already open/);
    assert.throws(() => db.thread('main--helper', MAIN), /already open/);
    t.close();
    assert.throws(() => db.thread('main--helper', MAIN), /is a thread, not a main/);
    db.close();
  });

  test('a second writer on the same thread is stopped instead of interleaving', () => {
    const file = path.join(makeTempDir(), 'sfagents.db');
    const a = ConversationDatabase.open(file);
    const b = ConversationDatabase.open(file);
    const sa = a.thread('main', MAIN);
    const sb = b.thread('main', MAIN);
    appendUser(sa, 'from a');
    assert.throws(() => appendUser(sb, 'from b'), (e: unknown) => e instanceof ConversationStorageError && /another writer/.test(e.message));
    assert.throws(() => appendUser(sb, 'again'), ConversationStorageError, 'writes stay stopped');
    appendUser(sa, 'a goes on');
    assert.deepEqual(a.records('main').filter((r) => r.kind === 'message').length, 2);
    a.close();
    b.close();
  });
});

describe('importing Markdown conversations', () => {
  test('a Markdown conversation imports exactly, in one go; an existing thread or a bad header is refused', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'conversation.md');
    const md = FileConversationStore.open(file, { header: MAIN });
    appendUser(md, 'old one');
    appendUser(md, 'old two\r\nwith CRLF');
    md.close();
    const { state } = readConversation(file);

    const db = ConversationDatabase.open(path.join(dir, 'sfagents.db'));
    db.importRecords('main', state.records);
    assert.equal(JSON.stringify(db.records('main')), JSON.stringify(state.records));
    const store = db.thread('main', MAIN);
    assert.deepEqual(store.state.messages.map((m) => m.content), ['old one', 'old two\r\nwith CRLF']);
    appendUser(store, 'new after import');
    assert.equal(store.state.messages.length, 3);
    store.close();
    assert.throws(() => db.importRecords('main', state.records), /already exists/);
    assert.throws(() => db.importRecords('other', state.records.slice(1)), /not a conversation header/);
    assert.equal(db.hasThread('other'), false, 'nothing written for a refused import');
    db.close();
  });
});

describe('agent threads in the database', () => {
  test('an existing thread file is imported once; new messages go to the database; listing and reading use it', async () => {
    const stateDir = makeTempDir();
    // An old Markdown thread, as phase 0 wrote it.
    const old = new ThreadService(stateDir);
    const ac = new AbortController();
    const l1 = await old.acquire('main', 'worker', 1, ac.signal);
    appendUser(l1.store, 'from the markdown days');
    l1.release();
    old.close();
    const mdFile = path.join(stateDir, old.relPath(l1.key));
    const mdBefore = fs.readFileSync(mdFile, 'utf8');

    const db = ConversationDatabase.open(path.join(stateDir, 'sfagents.db'));
    const svc = new ThreadService(stateDir, undefined, db);
    const l2 = await svc.acquire('main', 'worker', 1, ac.signal);
    assert.equal(l2.key, l1.key, 'same thread');
    assert.deepEqual(l2.store.state.messages.map((m) => m.content), ['from the markdown days']);
    appendUser(l2.store, 'into the database');
    l2.release();
    assert.equal(fs.readFileSync(mdFile, 'utf8'), mdBefore, 'the Markdown file is left as it was');
    assert.deepEqual(db.records(l1.key).filter((r) => r.kind === 'message').length, 2);
    svc.close();

    // Reopened: read from the database, not imported again.
    const svc2 = new ThreadService(stateDir, undefined, db);
    assert.deepEqual(svc2.read(l1.key)?.messages.map((m) => m.content), ['from the markdown days', 'into the database']);
    const list = svc2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.key, l1.key);
    const l3 = await svc2.acquire('main', 'worker', 1, ac.signal);
    assert.equal(l3.store.state.messages.length, 2);
    l3.release();
    svc2.close();
    db.close();
  });
});

describe('the conversation service on the database', () => {
  test('an existing conversation.md is imported once; new messages go to the database; reopening resumes from it', () => {
    const dir = makeTempDir();
    const configDir = makeTempDir();
    const file = path.join(dir, 'conversation.md');
    const md = ConversationService.open(file, { configDir });
    md.main.append({ kind: 'message', id: `m${md.state.nextSeq}`, run: 'r1', role: 'user', agent: 'main', content: 'from markdown' });
    md.close();
    const mdBefore = fs.readFileSync(file, 'utf8');

    const db = ConversationDatabase.open(path.join(dir, 'sfagents.db'));
    const svc = ConversationService.open(file, { configDir, database: db });
    assert.ok(svc.notices.some((n) => /Imported/.test(n.message)), 'the import is noted');
    assert.deepEqual(svc.state.messages.map((m) => m.content), ['from markdown']);
    svc.main.append({ kind: 'message', id: `m${svc.state.nextSeq}`, run: 'r2', role: 'user', agent: 'main', content: 'into the database' });
    svc.close();
    assert.equal(fs.readFileSync(file, 'utf8'), mdBefore, 'the Markdown file is kept as it was');

    const again = ConversationService.open(file, { configDir, database: db });
    assert.ok(!again.notices.some((n) => /Imported/.test(n.message)), 'not imported twice');
    assert.deepEqual(again.state.messages.map((m) => m.content), ['from markdown', 'into the database']);
    again.close();
    db.close();
  });
});

describe('a conversation per agent', () => {
  test('each agent has its own thread, lock and files in the same database; the main conversation is separate', () => {
    const dir = makeTempDir();
    const configDir = makeTempDir();
    const file = path.join(dir, 'conversation.md');
    const db = ConversationDatabase.open(path.join(dir, 'sfagents.db'));
    const main = ConversationService.open(file, { configDir, database: db });
    const a = ConversationService.open(file, { configDir, database: db, agent: 'alice' });
    const b = ConversationService.open(file, { configDir, database: db, agent: 'bob' });
    const say = (svc: ConversationService, text: string) => svc.main.append({ kind: 'message', id: `m${svc.state.nextSeq}`, run: 'r1', role: 'user', agent: 'main', content: text });
    say(main, 'to main');
    say(a, 'to alice');
    say(b, 'to bob');
    say(b, 'more to bob');
    assert.deepEqual(main.state.messages.map((m) => m.content), ['to main']);
    assert.deepEqual(a.state.messages.map((m) => m.content), ['to alice']);
    assert.deepEqual(b.state.messages.map((m) => m.content), ['to bob', 'more to bob']);
    assert.equal(a.dir, path.join(dir, 'agents', 'alice'), 'its own folder for artifacts and uploads');
    assert.ok(fs.existsSync(path.join(dir, 'agents', 'alice', 'conversation.lock')));
    assert.throws(() => ConversationService.open(file, { configDir, database: db, agent: 'alice' }), /in use/, 'one writer per agent conversation');
    assert.throws(() => ConversationService.open(file, { configDir, agent: 'carol' }), /needs the conversation database/);
    assert.throws(() => ConversationService.open(file, { configDir, database: db, agent: '../x' }), /not a valid agent name/);
    assert.throws(() => ConversationService.open(file, { configDir, database: db, agent: '..' }), /not a valid agent name/);
    a.close();
    const again = ConversationService.open(file, { configDir, database: db, agent: 'alice' });
    assert.deepEqual(again.state.messages.map((m) => m.content), ['to alice'], 'resumes from the database');
    again.close();
    b.close();
    main.close();
    assert.deepEqual(db.threads().map((t) => t.id).sort(), ['agent/alice', 'agent/bob', 'main']);
    // Agent names are file names, so spaces and brackets are ordinary.
    const spaced = ConversationService.open(file, { configDir, database: db, agent: 'Main (Claude Opus)' });
    assert.equal(spaced.dir, path.join(dir, 'agents', 'Main (Claude Opus)'));
    spaced.close();
    db.close();
  });
});

describe('sessions in per-agent conversations', () => {
  test('two agents reply at the same time, each in its own conversation, and both can message the person', async () => {
    const dir = makeTempDir();
    writeAgent(dir, baseAgent('alice'));
    writeAgent(dir, baseAgent('bob'));
    const tree = loadAgentTree(dir);
    const { factory, providers } = scriptedFactory((req) => {
      const sys = String((req.messages[0] as { content: unknown }).content);
      return { text: /You are alice/.test(sys) ? 'alice here' : 'bob here' };
    });
    const state = path.join(dir, '.sfagents');
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const file = path.join(state, 'conversation.md');
    const ca = ConversationService.open(file, { configDir: tree.configDir, database: db, agent: 'alice' });
    const cb = ConversationService.open(file, { configDir: tree.configDir, database: db, agent: 'bob' });
    const runtime = new AgentRuntime({ tree, providerFactory: factory });
    try {
      const sa = runtime.createAgentSession('alice', ca);
      const sb = runtime.createAgentSession('bob', cb);
      assert.ok(runtime.isPersonConversation(ca) && runtime.isPersonConversation(cb));
      const [ra, rb] = await Promise.all([sa.run('hi alice'), sb.run('hi bob')]);
      assert.equal(ra.text, 'alice here');
      assert.equal(rb.text, 'bob here');
      assert.deepEqual(ca.state.messages.filter((m) => m.role === 'user').map((m) => m.content), ['hi alice']);
      assert.deepEqual(cb.state.messages.filter((m) => m.role === 'user').map((m) => m.content), ['hi bob']);
      assert.ok(providers.get('alice') && providers.get('bob'));
      runtime.releaseAgentSession(ca);
      assert.equal(runtime.isPersonConversation(ca), false);
    } finally {
      await runtime.dispose();
      ca.close();
      cb.close();
      db.close();
    }
  });
});

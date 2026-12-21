import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConversationDatabase, ConversationService, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

/** Every file under `dir` with its bytes, to compare before and after. */
function listing(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(p, fs.readFileSync(p).toString('latin1'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

describe('incognito', () => {
  test('nothing said in incognito reaches the database or the state folder, and ending it restores the chat', async () => {
    const dir = makeTempDir('sfagents-incognito-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const seen: string[] = [];
    const script = (req: { messages: Array<{ role: string; content?: unknown }> }) => {
      seen.push(JSON.stringify(req.messages));
      return { text: 'reply-' + String(req.messages.filter((m) => m.role === 'user').length) };
    };
    const server = new WebServer({ tree, conversation, port: 0, providerFactory: scriptedFactory(script as never).factory, watchAgents: false, auth: false });
    const base = (await server.start()).replace(/\/$/, '');
    const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const items = async () => JSON.stringify(((await (await fetch(base + '/api/state')).json()) as { items: unknown[] }).items);
    const waitFor = async (text: string) => {
      for (let i = 0; i < 100; i++) {
        if ((await items()).includes(text)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${text}`);
    };
    try {
      assert.equal((await post('/api/messages', { text: 'kept-message' })).status, 202);
      await waitFor('reply-1');
      await new Promise((r) => setTimeout(r, 200));
      const before = listing(state);

      const started = await (await post('/api/mode', { action: 'start', mode: 'incognito' })).json() as { mode: { mode: string } };
      assert.equal(started.mode.mode, 'incognito');
      assert.doesNotMatch(await items(), /kept-message/, 'incognito shows a blank chat');
      assert.equal((await post('/api/messages', { text: 'SECRET-incognito-words' })).status, 202);
      await waitFor('reply-1');
      assert.doesNotMatch(seen.at(-1)!, /kept-message/, 'the model saw nothing of the conversation');
      const upload = await post('/api/up2k/handshake', { name: 'secret.txt', size: 3, mime: 'text/plain', hashes: ['x'.repeat(44)] });
      assert.equal(upload.status, 409, 'attachments are refused in incognito');
      await new Promise((r) => setTimeout(r, 200));

      const ended = await (await post('/api/mode', { action: 'end', resolution: 'keep' })).json() as { mode: unknown };
      assert.equal(ended.mode, null);
      const after = await items();
      assert.match(after, /kept-message/, 'the chat is back');
      assert.doesNotMatch(after, /SECRET-incognito-words/);

      const now = listing(state);
      for (const [file, bytes] of now) assert.doesNotMatch(bytes, /SECRET-incognito-words/, `${file} holds the incognito message`);
      assert.deepEqual([...now.keys()].filter((f) => !before.has(f) && !/-(wal|shm|journal)$/.test(f)), [], 'no new files');
    } finally {
      await server.close();
      conversation.close();
      db.close();
    }
  });
});

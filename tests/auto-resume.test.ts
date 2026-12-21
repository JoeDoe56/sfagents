import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AppSettings, ConversationService, MemorySecretStore, ProviderError, ProviderRegistry, isUsageLimitText, loadAgentTree } from '@sfagents/core';
import { WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

async function json(base: string, pathname: string, body?: unknown) {
  const res = await fetch(base + pathname, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('auto-resume after a usage limit', () => {
  test('limit errors are recognised; other errors are not', () => {
    assert.ok(isUsageLimitText("Claude: You've hit your weekly limit"));
    assert.ok(isUsageLimitText('HTTP 429: rate limit exceeded'));
    assert.ok(!isUsageLimitText('ECONNRESET'));
    assert.ok(!isUsageLimitText(undefined));
  });

  test('a run stopped at a limit is scheduled to resume; the checkbox and the Settings switch turn it off', async () => {
    const dir = makeTempDir();
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const conversation = ConversationService.open(path.join(dir, '.sfagents', 'conversation.md'), { configDir: tree.configDir });
    const home = makeTempDir();
    const registry = new ProviderRegistry({ dir: home, secrets: new MemorySecretStore(true) });
    const settings = new AppSettings(home);
    const { factory } = scriptedFactory(() => ({ error: new ProviderError('Claude: usage limit reached', 429) }));
    const server = new WebServer({ tree, conversation, port: 0, providerFactory: factory, registry, settings, auth: false });
    const base = (await server.start()).replace(/\/$/, '');
    try {
      assert.equal((await json(base, '/api/messages', { text: 'work' })).status, 202);
      const info = await waitFor(async () => {
        const a = (await json(base, '/api/agent')).json;
        return a.autoResume?.at ? a : undefined;
      });
      assert.equal(info.autoResume.enabled, true);
      assert.equal(info.autoResume.on, true);
      // No reset time known: about 15 minutes from now.
      assert.ok(info.autoResume.at > Date.now() + 10 * 60_000 && info.autoResume.at < Date.now() + 20 * 60_000);
      // The limit message carries the flag the checkbox goes by.
      const state = (await json(base, '/api/state')).json;
      assert.ok(state.items.some((it: any) => it.kind === 'notice' && it.limit === true && /usage limit/.test(it.text)));

      // Unchecked: nothing scheduled, and it is remembered for this agent.
      const off = (await json(base, '/api/agent', { autoResume: false })).json;
      assert.equal(off.autoResume.on, false);
      assert.equal(off.autoResume.at, null);
      // Checked again: scheduled again, since the last run stopped at a limit.
      const on = (await json(base, '/api/agent', { autoResume: true })).json;
      assert.equal(on.autoResume.on, true);
      assert.ok(on.autoResume.at);

      // The Settings switch turns it off for every agent.
      const r = await json(base, '/api/settings', { values: { 'agents.autoResume': false } });
      assert.ok(r.status < 400, JSON.stringify(r.json));
      const after = (await json(base, '/api/agent')).json;
      assert.equal(after.autoResume.enabled, false);
      assert.equal(after.autoResume.at, null);
    } finally {
      await server.close();
      conversation.close();
      registry.close();
    }
  });
});

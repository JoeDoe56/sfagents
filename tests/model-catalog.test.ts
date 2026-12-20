import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConversationDatabase, ConversationService, MemorySecretStore, ProviderRegistry, loadAgentTree } from '@sfagents/core';
import { ModelCatalog, WebServer } from '@sfagents/web';
import { baseAgent, makeTempDir, scriptedFactory, writeAgent } from './helpers.js';

/** An OpenRouter-shaped list of 120 models; every tenth has a "Special" name. */
const LIST = Array.from({ length: 120 }, (_, i) => ({
  id: `vendor/model-${i}`,
  name: i % 10 === 0 ? `Special ${i}` : `Model ${i}`,
  context_length: 8000 + i,
}));

function fakeFetch(data: unknown[], status = 200) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

describe('model catalog', () => {
  test('search filters on id and name, case-insensitively', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const or = await registry.add({ name: 'OR', kind: 'openrouter', secret: { apiKey: 'k' } });
    const { fetchImpl } = fakeFetch(LIST);
    const catalog = new ModelCatalog({ registry, fetch: fetchImpl });
    const byId = await catalog.page(or.name, { q: 'MODEL-7', limit: '200' });
    assert.equal(byId.models.length, 11);
    const byName = await catalog.page(or.name, { q: 'special', limit: '200' });
    assert.equal(byName.models.length, 12);
    assert.equal(byName.models[0]!.name, 'Special 0');
    assert.equal(byName.models[0]!.contextLength, 8000);
    assert.equal(byName.manual, false);
  });

  test('paging gives the next cursor until the end', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const or = await registry.add({ name: 'OR', kind: 'openrouter', secret: { apiKey: 'k' } });
    const { fetchImpl } = fakeFetch(LIST);
    const catalog = new ModelCatalog({ registry, fetch: fetchImpl });
    const first = await catalog.page(or.name, {});
    assert.equal(first.models.length, 50);
    assert.equal(first.next, 50);
    const second = await catalog.page(or.name, { cursor: 50 });
    assert.equal(second.models.length, 50);
    assert.equal(second.next, 100);
    const last = await catalog.page(or.name, { cursor: '100', limit: '50' });
    assert.equal(last.models.length, 20);
    assert.equal(last.next, null);
    assert.equal((await catalog.page(or.name, { limit: '500' })).models.length, 120);
  });

  test('a list is fetched once a day, then again after 24 hours', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const or = await registry.add({ name: 'OR', kind: 'openrouter', secret: { apiKey: 'k' } });
    const { urls, fetchImpl } = fakeFetch(LIST);
    let now = 1_000_000;
    const catalog = new ModelCatalog({ registry, fetch: fetchImpl, now: () => now });
    await catalog.page(or.name, {});
    await catalog.page(or.name, { q: 'model-1' });
    assert.equal(urls.length, 1);
    assert.match(urls[0]!, /openrouter\.ai\/api\/v1\/models$/);
    now += 24 * 3600_000 - 1;
    await catalog.page(or.name, {});
    assert.equal(urls.length, 1);
    now += 2;
    await catalog.page(or.name, {});
    assert.equal(urls.length, 2);
  });

  test('the database keeps the list: a new catalog on the same database does not fetch', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const or = await registry.add({ name: 'OR', kind: 'openrouter', secret: { apiKey: 'k' } });
    const db = ConversationDatabase.open(':memory:');
    const cache = { get: (p: string) => db.modelList(p), put: (p: string, at: number, json: string) => db.putModelList(p, at, json) };
    const one = fakeFetch(LIST);
    await new ModelCatalog({ registry, cache, fetch: one.fetchImpl }).page(or.name, {});
    assert.equal(one.urls.length, 1);
    const two = fakeFetch(LIST);
    const page = await new ModelCatalog({ registry, cache, fetch: two.fetchImpl }).page(or.name, { q: 'special' });
    assert.equal(two.urls.length, 0);
    assert.equal(page.models.length, 12);
    db.close();
  });

  test('a provider with no list SF Agents can reach is manual, without a request', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const claude = await registry.add({ name: 'Claude', kind: 'anthropic', secret: {} as never });
    const { urls, fetchImpl } = fakeFetch(LIST);
    const page = await new ModelCatalog({ registry, fetch: fetchImpl }).page(claude.name, {});
    assert.deepEqual(page, { provider: 'Claude', models: [], next: null, manual: true });
    assert.equal(urls.length, 0);
  });

  test('a failed request is manual with the error, and is tried again next time', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const or = await registry.add({ name: 'OR', kind: 'openrouter', secret: { apiKey: 'k' } });
    const bad = fakeFetch([], 500);
    const catalog = new ModelCatalog({ registry, fetch: bad.fetchImpl });
    const page = await catalog.page(or.name, {});
    assert.equal(page.manual, true);
    assert.equal(page.models.length, 0);
    assert.match(page.error ?? '', /500/);
    const good = fakeFetch(LIST);
    const retry = await new ModelCatalog({ registry, fetch: good.fetchImpl }).page(or.name, {});
    assert.equal(retry.manual, false);
    assert.equal(retry.models.length, 50);
  });

  test('the sign-in kinds list the models their provider reports: searched, kept a day', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const claude = await registry.add({ name: 'Claude', kind: 'anthropic', secret: {} as never });
    const chatgpt = await registry.add({ name: 'ChatGPT', kind: 'openai', secret: {} as never });
    const calls: string[] = [];
    const listModels = async (r: { name: string }) => {
      calls.push(r.name);
      return r.name === 'Claude' ? [{ id: 'claude-opus', name: 'Opus' }, { id: 'claude-haiku' }] : [{ id: 'gpt-x', name: 'GPT X' }];
    };
    let now = 1_000;
    const catalog = new ModelCatalog({ registry, listModels, now: () => now });
    assert.deepEqual(await catalog.page(claude.name, {}), {
      provider: 'Claude',
      models: [{ id: 'claude-opus', name: 'Opus' }, { id: 'claude-haiku' }],
      next: null,
      manual: false,
    });
    assert.deepEqual((await catalog.page(claude.name, { q: 'HAIKU' })).models, [{ id: 'claude-haiku' }]);
    assert.equal((await catalog.page(chatgpt.name, {})).models[0]!.id, 'gpt-x');
    assert.deepEqual(calls, ['Claude', 'ChatGPT']);
    now += 24 * 3600_000 - 1;
    await catalog.page(claude.name, {});
    assert.equal(calls.length, 2);
  });

  test('a sign-in whose models cannot be listed is manual with the error, and tried again next time', async () => {
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    const claude = await registry.add({ name: 'Claude', kind: 'anthropic', secret: {} as never });
    const failing = new ModelCatalog({ registry, listModels: async () => { throw new Error('no answer in 20 s'); } });
    assert.deepEqual(await failing.page(claude.name, {}), { provider: 'Claude', models: [], next: null, manual: true, error: 'no answer in 20 s' });
    const ok = new ModelCatalog({ registry, listModels: async () => [{ id: 'claude-opus' }] });
    assert.equal((await ok.page(claude.name, {})).models.length, 1);
  });

  test('GET /api/models: unknown providers are 404, the Claude sign-in is manual', async () => {
    const dir = makeTempDir('sfagents-models-');
    writeAgent(dir, baseAgent('main'));
    const tree = loadAgentTree(dir);
    const state = path.join(dir, '.sfagents');
    const db = ConversationDatabase.open(path.join(state, 'sfagents.db'));
    const conversation = ConversationService.open(path.join(state, 'conversation.md'), { configDir: tree.configDir, database: db });
    const registry = new ProviderRegistry({ dir: makeTempDir(), secrets: new MemorySecretStore() });
    await registry.add({ name: 'Claude', kind: 'anthropic', secret: {} as never });
    const server = new WebServer({ tree, conversation, port: 0, registry, providerFactory: scriptedFactory(() => ({ text: 'ok' })).factory, watchAgents: false, auth: false });
    const base = (await server.start()).replace(/\/$/, '');
    try {
      assert.equal((await fetch(`${base}/api/models?provider=nope`)).status, 404);
      const res = await fetch(`${base}/api/models?provider=Claude&q=x`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { provider: 'Claude', models: [], next: null, manual: true });
    } finally {
      await server.close();
      conversation.close();
      db.close();
    }
  });
});

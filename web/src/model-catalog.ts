/**
 * The model lists of the providers, for the Add Models sheet: each provider's
 * models, searched and paged on the server, kept for a day (in memory, and in
 * the conversation database when there is one). A provider with no list SF
 * Agents can reach is manual: the sheet then takes a typed model name. A
 * failed request is manual too, with the error, and is not kept.
 */
import { OPENROUTER_BASE_URL, type ProviderRecord, type ProviderRegistry } from '@sfagents/core';

export const MODEL_LIST_TTL_MS = 24 * 3600_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const FETCH_TIMEOUT_MS = 15_000;

export interface CatalogModel {
  id: string;
  name?: string;
  contextLength?: number;
}

export interface ModelPage {
  provider: string;
  models: CatalogModel[];
  /** The cursor of the next page, or null at the end. */
  next: number | null;
  manual: boolean;
  error?: string;
}

/** Stored model lists: the JSON of a provider's models and when they were fetched. */
export interface ModelListCache {
  get(provider: string): { at: number; json: string } | undefined;
  put(provider: string, at: number, json: string): void;
}

export interface ModelCatalogOptions {
  registry: ProviderRegistry;
  cache?: ModelListCache;
  /** Lists the models of a sign-in provider (ChatGPT, Claude). Without it those are manual. */
  listModels?: (record: ProviderRecord) => Promise<Array<{ id: string; name?: string }>>;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface PageQuery {
  q?: string | null;
  cursor?: string | number | null;
  limit?: string | number | null;
}

export class ModelCatalog {
  private readonly memory = new Map<string, { at: number; models: CatalogModel[] }>();

  constructor(private readonly options: ModelCatalogOptions) {}

  /** One page of a provider's models, filtered by `q` (id or name, any case). The caller checks the provider exists. */
  async page(providerName: string, query: PageQuery = {}): Promise<ModelPage> {
    const record = this.options.registry.find(providerName);
    if (!record) throw new Error(`No provider named "${providerName}".`);
    const cursor = Math.max(0, Math.floor(Number(query.cursor ?? 0)) || 0);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(query.limit ?? DEFAULT_LIMIT)) || DEFAULT_LIMIT));
    // The sign-in kinds are manual unless the factory can list their models.
    if ((record.kind === 'anthropic' || record.kind === 'openai') && !this.options.listModels) return { provider: record.name, models: [], next: null, manual: true };

    let models: CatalogModel[];
    try {
      models = await this.load(record);
    } catch (error) {
      return { provider: record.name, models: [], next: null, manual: true, error: error instanceof Error ? error.message : String(error) };
    }
    const needle = (query.q ?? '').trim().toLowerCase();
    const found = needle ? models.filter((m) => m.id.toLowerCase().includes(needle) || (m.name ?? '').toLowerCase().includes(needle)) : models;
    const end = cursor + limit;
    return { provider: record.name, models: found.slice(cursor, end), next: end < found.length ? end : null, manual: models.length === 0 };
  }

  private async load(record: ProviderRecord): Promise<CatalogModel[]> {
    const now = this.options.now?.() ?? Date.now();
    const kept = this.memory.get(record.id);
    if (kept && now - kept.at < MODEL_LIST_TTL_MS) return kept.models;
    const stored = this.options.cache?.get(record.id);
    if (stored && now - stored.at < MODEL_LIST_TTL_MS) {
      const models = parseStored(stored.json);
      if (models) {
        this.memory.set(record.id, { at: stored.at, models });
        return models;
      }
    }
    const models = await this.fetchList(record);
    this.memory.set(record.id, { at: now, models });
    this.options.cache?.put(record.id, now, JSON.stringify(models));
    return models;
  }

  private async fetchList(record: ProviderRecord): Promise<CatalogModel[]> {
    if (record.kind === 'anthropic' || record.kind === 'openai') {
      const list = this.options.listModels;
      if (!list) throw new Error(`${record.name} has no model list.`);
      return (await list(record)).filter((m) => m.id).map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}) }));
    }
    const fetchImpl = this.options.fetch ?? fetch;
    const headers: Record<string, string> = { Accept: 'application/json' };
    let base: string;
    if (record.kind === 'openrouter') {
      // OpenRouter's model list is public.
      base = OPENROUTER_BASE_URL;
    } else if (record.kind === 'custom' && record.baseUrl) {
      base = record.baseUrl;
      const secret = (await this.options.registry.secret(record.id)) as { apiKey?: string } | null;
      if (secret?.apiKey) headers['Authorization'] = `Bearer ${secret.apiKey}`;
    } else {
      throw new Error(`${record.name} has no model list.`);
    }
    const res = await fetchImpl(`${base.replace(/\/+$/, '')}/models`, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`The model list request failed (HTTP ${res.status}).`);
    const body = (await res.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) throw new Error('The model list has no "data" array.');
    return body.data.flatMap(parseModel);
  }
}

function parseStored(json: string): CatalogModel[] | null {
  try {
    const models = JSON.parse(json) as unknown;
    return Array.isArray(models) ? (models as CatalogModel[]) : null;
  } catch {
    return null;
  }
}

/** One entry of a model list: OpenRouter's `context_length`, or the other names OpenAI-compatible servers use. */
function parseModel(entry: unknown): CatalogModel[] {
  if (!entry || typeof entry !== 'object') return [];
  const e = entry as Record<string, unknown>;
  if (typeof e['id'] !== 'string' || !e['id']) return [];
  const top = e['top_provider'] as Record<string, unknown> | undefined;
  const window = [e['context_length'], e['context_window'], e['max_context_length'], top?.['context_length']].find((v) => typeof v === 'number' && v > 0);
  return [
    {
      id: e['id'],
      ...(typeof e['name'] === 'string' && e['name'] ? { name: e['name'] } : {}),
      ...(typeof window === 'number' ? { contextLength: window } : {}),
    },
  ];
}

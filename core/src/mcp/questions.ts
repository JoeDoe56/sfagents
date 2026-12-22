/**
 * Questions MCP servers ask the person (elicitation): the form's fields as
 * the pages and the terminal show them, and the check on what was filled in.
 */

import type { McpAnswer, McpQuestion } from './manager.js';

export interface QuestionField {
  name: string;
  label: string;
  description?: string;
  type: 'text' | 'number' | 'boolean' | 'choice' | 'choices';
  options?: Array<{ value: string; label: string }>;
  required: boolean;
  default?: string | number | boolean | string[];
}

type Schema = Record<string, unknown>;

function optionsOf(p: Schema): Array<{ value: string; label: string }> | undefined {
  const titled = (p['oneOf'] ?? p['anyOf']) as Array<{ const?: unknown; title?: unknown }> | undefined;
  if (Array.isArray(titled)) return titled.map((o) => ({ value: String(o.const), label: String(o.title ?? o.const) }));
  if (!Array.isArray(p['enum'])) return undefined;
  const names = p['enumNames'] as unknown[] | undefined;
  return (p['enum'] as unknown[]).map((v, i) => ({ value: String(v), label: String(names?.[i] ?? v) }));
}

export function questionFields(q: McpQuestion): QuestionField[] {
  if (q.mode !== 'form') return [];
  return Object.entries(q.schema.properties).map(([name, p]) => {
    const many = p['type'] === 'array';
    const options = optionsOf(many ? ((p['items'] ?? {}) as Schema) : p);
    const type = many ? 'choices' : options ? 'choice' : p['type'] === 'boolean' ? 'boolean' : p['type'] === 'number' || p['type'] === 'integer' ? 'number' : 'text';
    return {
      name,
      label: String(p['title'] ?? name),
      ...(p['description'] ? { description: String(p['description']) } : {}),
      type,
      ...(options ? { options } : {}),
      required: q.schema.required?.includes(name) ?? false,
      ...(p['default'] !== undefined ? { default: p['default'] as string } : {}),
    };
  });
}

/** What the person filled in, as the server's schema wants it. Throws a readable error. */
export function checkAnswer(q: McpQuestion, input: Record<string, unknown>): NonNullable<McpAnswer['content']> {
  const out: NonNullable<McpAnswer['content']> = {};
  if (q.mode !== 'form') return out;
  for (const f of questionFields(q)) {
    const p = q.schema.properties[f.name]!;
    const v = input[f.name];
    const fail = (why: string): never => {
      throw new Error(`${f.label} ${why}.`);
    };
    if (v === undefined || v === null || v === '') {
      if (f.required) fail('is required');
      continue;
    }
    const min = p['minimum'] as number | undefined;
    const max = p['maximum'] as number | undefined;
    if (f.type === 'boolean') {
      if (typeof v !== 'boolean') fail('must be yes or no');
      out[f.name] = v as boolean;
    } else if (f.type === 'number') {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) fail('must be a number');
      if (p['type'] === 'integer' && !Number.isInteger(n)) fail('must be a whole number');
      if (min !== undefined && n < min) fail(`must be at least ${min}`);
      if (max !== undefined && n > max) fail(`must be at most ${max}`);
      out[f.name] = n;
    } else if (f.type === 'choices') {
      const list = Array.isArray(v) ? v.map(String) : fail('must be a list');
      if (f.options && list.some((x) => !f.options!.some((o) => o.value === x))) fail('has a choice that was not offered');
      if (list.length < Number(p['minItems'] ?? 0)) fail(`needs at least ${String(p['minItems'])} choices`);
      if (list.length > Number(p['maxItems'] ?? Infinity)) fail(`takes at most ${String(p['maxItems'])} choices`);
      out[f.name] = list;
    } else {
      const s = String(v);
      if (f.options && !f.options.some((o) => o.value === s)) fail('has a choice that was not offered');
      if (s.length < Number(p['minLength'] ?? 0)) fail(`needs at least ${String(p['minLength'])} characters`);
      if (s.length > Number(p['maxLength'] ?? Infinity)) fail(`takes at most ${String(p['maxLength'])} characters`);
      out[f.name] = s;
    }
  }
  return out;
}

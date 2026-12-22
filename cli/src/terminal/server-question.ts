/** Questions MCP servers ask, answered in the terminal one field at a time. */

import type { QuestionField } from '@sfagents/core';

export function fieldPrompt(f: QuestionField): string {
  const choices = f.type === 'boolean' ? 'yes/no' : (f.options ?? []).map((o, i) => `${i + 1} ${o.label}`).join(', ');
  const hint = [choices, f.type === 'choices' ? 'several with commas' : '', f.required ? '' : 'optional'].filter(Boolean).join('; ');
  return `${f.label}${hint ? ` (${hint})` : ''}:`;
}

export function fieldDefault(f: QuestionField): string {
  if (f.default === undefined) return '';
  if (typeof f.default === 'boolean') return f.default ? 'yes' : 'no';
  return Array.isArray(f.default) ? f.default.join(', ') : String(f.default);
}

/** What was typed, as the field's value (undefined: left empty). Throws a readable error. */
export function parseField(f: QuestionField, text: string): string | boolean | string[] | undefined {
  const t = text.trim();
  if (!t) {
    if (f.required) throw new Error(`${f.label} is required.`);
    return undefined;
  }
  const pick = (word: string): string => {
    const same = (s: string) => s.toLowerCase() === word.toLowerCase();
    const o = f.options?.find((x) => same(x.value) || same(x.label)) ?? (/^\d+$/.test(word) ? f.options?.[Number(word) - 1] : undefined);
    if (!o) throw new Error(`“${word}” is not one of the choices.`);
    return o.value;
  };
  if (f.type === 'boolean') {
    if (/^(y|yes|true)$/i.test(t)) return true;
    if (/^(n|no|false)$/i.test(t)) return false;
    throw new Error('Answer yes or no.');
  }
  if (f.type === 'choice') return pick(t);
  if (f.type === 'choices') {
    const words = t.split(',').map((w) => w.trim()).filter(Boolean);
    return f.options ? words.map(pick) : words;
  }
  return f.type === 'number' ? t : text;
}

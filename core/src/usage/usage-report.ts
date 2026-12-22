/**
 * The text an agent sees about its own usage: context breakdown, plan
 * windows with reset times, and API key spend and limits. Pure: the caller
 * supplies what is known, so it works for any account and in tests.
 */

import type { PlanUsage, UsageWindow } from '../providers/usage.js';
import { creditsText } from '../providers/usage.js';

export interface ContextFigures {
  used: number;
  budget: number;
  reserve: number;
  categories: Array<{ label: string; tokens: number }>;
}

export interface UsageReportInput {
  agent: string;
  context?: ContextFigures;
  plan?: PlanUsage;
  now?: number;
}

const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function windowText(name: string, w: UsageWindow | undefined, now: number): string | undefined {
  if (!w) return undefined;
  const reset = w.resetsAt && w.resetsAt > now ? ` (resets ${new Date(w.resetsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : '';
  return `${name} ${Math.round(w.usedPercent)}%${reset}`;
}

/** The plan's windows that are known, Claude's per-model weeks included. */
function planWindows(p: PlanUsage, now: number): string[] {
  return [
    windowText('5 hours', p.fiveHour, now),
    windowText('week', p.weekly, now),
    windowText('Opus week', p.weeklyOpus, now),
    windowText('Sonnet week', p.weeklySonnet, now),
  ].filter((t): t is string => t !== undefined);
}

/** The full picture for `sfa-msg usage`. */
export function usageReport(input: UsageReportInput): string {
  const now = input.now ?? Date.now();
  const lines: string[] = [`Usage for ${input.agent}`];
  if (input.context) {
    const c = input.context;
    const pct = c.budget > 0 ? Math.round((c.used / c.budget) * 100) : 0;
    lines.push(`Context ${k(c.used)} of ${k(c.budget)} (${pct}%), reserve ${k(c.reserve)}`);
    for (const cat of c.categories) lines.push(`  ${cat.label}: ${k(cat.tokens)}`);
  } else {
    lines.push('Context: not measured yet');
  }
  if (input.plan) {
    const p = input.plan;
    const windows = planWindows(p, now);
    if (windows.length) lines.push(`Plan${p.plan ? ` (${p.plan})` : ''}: ${windows.join(', ')}`);
    if (p.credits) lines.push(creditsText(p.credits));
    if (p.limitReached) lines.push('Limit reached now.');
  } else {
    lines.push('Plan and key usage: not reported');
  }
  return lines.join('\n');
}

/** The one-line form every request carries. */
export function usageLine(input: Omit<UsageReportInput, 'agent'>): string {
  const now = input.now ?? Date.now();
  const parts: string[] = [];
  if (input.context) parts.push(`Context ${k(input.context.used)} of ${k(input.context.budget)} (${Math.round((input.context.used / Math.max(1, input.context.budget)) * 100)}%)`);
  if (input.plan) {
    const w = planWindows(input.plan, now);
    if (w.length) parts.push(w.join(', '));
    if (input.plan.credits) parts.push(creditsText(input.plan.credits));
  }
  return parts.join(' · ');
}

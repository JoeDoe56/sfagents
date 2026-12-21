/**
 * Plan usage: how much of a subscription's 5-hour and weekly windows the
 * signed-in account has used, for the agent sheet's usage bar. Codex reports
 * it on request and after each response; Claude reports it in the SDK's
 * rate-limit events during a request. Kept in memory, by provider id.
 */

export interface UsageWindow {
  /** 0–100. */
  usedPercent: number;
  /** When the window resets (ms since the epoch), if known. */
  resetsAt?: number;
  windowMinutes?: number;
}

export interface PlanUsage {
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
  /** Claude: the per-model weekly windows, as the Claude app shows them. */
  weeklyOpus?: UsageWindow;
  weeklySonnet?: UsageWindow;
  /** The plan's name as the provider reports it ("plus", "pro", "max"…). */
  plan?: string;
  /** Pay-as-you-go credits in US dollars (OpenRouter): spent, the limit and what is left when there is one, and today's spend. */
  credits?: { used: number; limit?: number; remaining?: number; today?: number; limitReset?: string; weekly?: number; monthly?: number };
  /** The provider said the account is at a limit now. */
  limitReached?: boolean;
  /** When this was reported (ms since the epoch). */
  updated: number;
}

/** A percentage from a 0–1 fraction or a 0–100 value. */
export function toPercent(value: number, fraction: boolean): number {
  const p = fraction ? value * 100 : value;
  return Math.max(0, Math.min(100, p));
}

/** Seconds or milliseconds since the epoch to milliseconds. */
export function toEpochMs(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

/** One line for logs: "5 hours 42% (resets ...) · week 18% · credits $3.20 spent of $10.00". */
export function planUsageText(u: PlanUsage | undefined): string {
  if (!u) return 'not reported';
  const parts: string[] = [];
  const when = (ms?: number) => (ms ? ` (resets ${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : '');
  if (u.fiveHour) parts.push(`5 hours ${Math.round(u.fiveHour.usedPercent)}%${when(u.fiveHour.resetsAt)}`);
  if (u.weekly) parts.push(`week ${Math.round(u.weekly.usedPercent)}%${when(u.weekly.resetsAt)}`);
  if (u.weeklyOpus) parts.push(`week Opus ${Math.round(u.weeklyOpus.usedPercent)}%`);
  if (u.weeklySonnet) parts.push(`week Sonnet ${Math.round(u.weeklySonnet.usedPercent)}%`);
  if (u.credits) parts.push(creditsText(u.credits));
  if (u.limitReached) parts.push('limit reached');
  return parts.join(' · ') || 'nothing reported';
}

/** "$6.80 left this week" for a key with a limit that resets; "$3.20 spent of $10.00" otherwise. */
export function creditsText(c: NonNullable<PlanUsage['credits']>): string {
  const money = (v: number) => `$${v.toFixed(2)}`;
  const period = c.limitReset ? ` this ${c.limitReset === 'daily' ? 'day' : c.limitReset === 'weekly' ? 'week' : c.limitReset === 'monthly' ? 'month' : c.limitReset}` : '';
  if (c.limit !== undefined && c.remaining !== undefined) return `OpenRouter key: ${money(c.remaining)} left${period} of ${money(c.limit)}, ${money(c.used)} spent${c.today !== undefined ? `, ${money(c.today)} today` : ''}`;
  return `OpenRouter: ${money(c.used)} spent${c.limit !== undefined ? ` of ${money(c.limit)}` : ''}${c.weekly !== undefined ? `, ${money(c.weekly)} this week` : ''}${c.monthly !== undefined ? `, ${money(c.monthly)} this month` : ''}${c.today !== undefined ? `, ${money(c.today)} today` : ''}`;
}

export class PlanUsageStore {
  private readonly values = new Map<string, PlanUsage>();
  private readonly listeners = new Set<(provider: string, usage: PlanUsage) => void>();

  /** By provider id. A window past its reset time shows as unused. */
  get(provider: string): PlanUsage | undefined {
    const v = this.values.get(provider);
    if (!v) return undefined;
    const now = Date.now();
    const fresh = (w?: UsageWindow) => (w?.resetsAt && w.resetsAt <= now ? { ...w, usedPercent: 0, resetsAt: undefined } : w);
    return {
      ...v,
      fiveHour: fresh(v.fiveHour),
      weekly: fresh(v.weekly),
      ...(v.weeklyOpus ? { weeklyOpus: fresh(v.weeklyOpus) } : {}),
      ...(v.weeklySonnet ? { weeklySonnet: fresh(v.weeklySonnet) } : {}),
    };
  }

  /** Merges a report: windows it leaves out keep their last values. */
  update(provider: string, report: Partial<PlanUsage>): PlanUsage {
    const key = provider;
    const prev = this.values.get(key);
    const next: PlanUsage = {
      ...prev,
      ...Object.fromEntries(Object.entries(report).filter(([, v]) => v !== undefined)),
      updated: report.updated ?? Date.now(),
    };
    this.values.set(key, next);
    for (const l of this.listeners) l(provider, this.get(provider)!);
    return next;
  }

  onChange(listener: (provider: string, usage: PlanUsage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/**
 * Warnings at 80% and 95% of a plan window, sent once per level and reset
 * period. The levels already sent are kept in memory only, so after a restart
 * a warning can be sent again (a known limit).
 */

import type { PlanUsage, UsageWindow } from './usage.js';

export interface UsageWarning {
  window: string;
  percent: number;
  level: number;
}

export class UsageWarnings {
  private readonly sent = new Map<string, number>();

  /** The warnings this reading newly crosses. A window is identified by its reset time, so no clock is read. */
  check(provider: string, u: PlanUsage): UsageWarning[] {
    const out: UsageWarning[] = [];
    const marks: Array<[string, UsageWindow | undefined]> = [['5-hour', u.fiveHour], ['weekly', u.weekly]];
    for (const [name, w] of marks) {
      if (!w?.resetsAt) continue;
      const level = w.usedPercent >= 95 ? 95 : w.usedPercent >= 80 ? 80 : 0;
      if (!level) continue;
      const key = `${provider}:${name}:${w.resetsAt}`;
      if (level <= (this.sent.get(key) ?? 0)) continue;
      this.sent.set(key, level);
      out.push({ window: name, percent: Math.round(w.usedPercent), level });
    }
    return out;
  }
}

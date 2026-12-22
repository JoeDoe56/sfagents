/** The Logs tab's filter: `/logs [agent] [time]`, e.g. `/logs worker 2h`. */

export interface LogFilter {
  agent?: string;
  from?: string;
  label: string;
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Reads the filter; undefined shows everything again (no words, or "all"). Throws a readable error. */
export function parseLogFilter(arg: string, agents: readonly string[], now = Date.now()): LogFilter | undefined {
  const words = arg.split(/\s+/).filter(Boolean);
  if (!words.length || (words.length === 1 && words[0] === 'all' && !agents.includes('all'))) return undefined;
  const out: LogFilter = { label: words.join(' ') };
  for (const w of words) {
    const span = /^(\d{1,5})([mhd])$/.exec(w);
    // An agent may be called "2h" too: its name wins.
    if (agents.includes(w) && !out.agent) out.agent = w;
    else if (span && !out.from) out.from = new Date(now - Number(span[1]) * UNIT_MS[span[2] as keyof typeof UNIT_MS]).toISOString();
    else throw new Error(`“${w}” is neither an agent (${agents.join(', ')}) nor a time like 30m, 2h or 3d.`);
  }
  return out;
}

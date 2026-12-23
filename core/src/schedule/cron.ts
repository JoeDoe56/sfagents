/**
 * A 5-field cron expression (minute hour day-of-month month day-of-week), in
 * this computer's local time, as cron itself reads it ("0 9 * * *" is 9 in the
 * morning here, also across daylight saving): ranges, steps, lists and names (jan–dec, sun–sat). Day-of-week 7 is
 * Sunday too. When both day fields are restricted, a day matches if either
 * does (the usual cron rule). No dependency.
 */

export interface CronSpec {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** Whether the day-of-month field was restricted (not `*`). */
  readonly domRestricted: boolean;
  /** Whether the day-of-week field was restricted (not `*`). */
  readonly dowRestricted: boolean;
  /** Number of matching ticks in a day, at most (for "frequency"). */
  readonly ticksPerDay: number;
}

export class CronError extends Error {}

const NAMES: Record<string, Record<string, number>> = {
  month: { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 },
  dow: { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 },
};

interface CronField {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: Record<string, number>;
}

const FIELDS: readonly CronField[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: NAMES['month'] },
  { name: 'day of week', min: 0, max: 7, names: NAMES['dow'] },
];

function value(text: string, field: (typeof FIELDS)[number]): number {
  const lower = text.toLowerCase();
  if (field.names && lower in field.names) return field.names[lower]!;
  if (!/^\d+$/.test(text)) throw new CronError(`"${text}" is not a ${field.name} (use numbers${field.names ? ' or names' : ''}).`);
  const n = Number(text);
  if (n < field.min || n > field.max) throw new CronError(`${field.name} ${n} is out of range (${field.min}–${field.max}).`);
  return n;
}

function parseField(text: string, field: (typeof FIELDS)[number]): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  const restricted = text !== '*' && text !== '?';
  if (!text) throw new CronError(`The ${field.name} field is empty.`);
  for (const part of text.split(',')) {
    if (!part) throw new CronError(`The ${field.name} field has an empty item.`);
    const [range, step, ...extra] = part.split('/');
    if (extra.length) throw new CronError(`"${part}" has more than one "/" in the ${field.name} field.`);
    let from: number;
    let to: number;
    if (range === '*' || range === '?') {
      from = field.min;
      to = field.name === 'day of week' ? 6 : field.max;
    } else if (range!.includes('-')) {
      const [a, b, ...rest] = range!.split('-');
      if (rest.length || a === undefined || b === undefined) throw new CronError(`"${range}" is not a range in the ${field.name} field.`);
      from = value(a, field);
      to = value(b, field);
      if (from > to) throw new CronError(`The ${field.name} range ${range} runs backwards.`);
    } else {
      from = value(range!, field);
      to = step !== undefined ? (field.name === 'day of week' ? 6 : field.max) : from;
    }
    let every = 1;
    if (step !== undefined) {
      if (!/^\d+$/.test(step) || Number(step) < 1) throw new CronError(`The step "${step}" in the ${field.name} field must be a whole number of 1 or more.`);
      every = Number(step);
    }
    for (let v = from; v <= to; v += every) values.add(field.name === 'day of week' && v === 7 ? 0 : v);
  }
  return { values, restricted };
}

/** Parses a 5-field cron expression. Throws CronError with a readable message. */
export function parseCron(source: string): CronSpec {
  const text = source.trim().replace(/\s+/g, ' ');
  const parts = text.split(' ');
  if (text === '') throw new CronError('The schedule is empty. Use 5 fields: minute hour day-of-month month day-of-week.');
  if (parts.length !== 5) throw new CronError(`A schedule needs 5 fields (minute hour day-of-month month day-of-week), not ${parts.length}.`);
  const [m, h, dom, mon, dow] = FIELDS.map((f, i) => parseField(parts[i]!, f));
  const hours = h!.values;
  const minutes = m!.values;
  return {
    source: text,
    minutes,
    hours,
    days: dom!.values,
    months: mon!.values,
    weekdays: dow!.values,
    domRestricted: dom!.restricted,
    dowRestricted: dow!.restricted,
    ticksPerDay: minutes.size * hours.size,
  };
}

function dayMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.months.has(date.getMonth() + 1)) return false;
  const domOk = spec.days.has(date.getDate());
  const dowOk = spec.weekdays.has(date.getDay());
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * The first tick strictly after `after` (local time, to the minute), or null when
 * none exists within five years (for example February 30).
 */
export function nextCronRun(spec: CronSpec, after: Date): Date | null {
  const start = new Date(after.getFullYear(), after.getMonth(), after.getDate(), after.getHours(), after.getMinutes() + 1);
  const sortedHours = [...spec.hours].sort((a, b) => a - b);
  const sortedMinutes = [...spec.minutes].sort((a, b) => a - b);
  const limit = start.getTime() + 5 * 366 * 86_400_000;
  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  while (day.getTime() <= limit) {
    if (dayMatches(spec, day)) {
      for (const h of sortedHours) {
        for (const m of sortedMinutes) {
          const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
          // A time that does not exist on a day the clocks go forward is skipped.
          if (t.getHours() !== h || t.getMinutes() !== m) continue;
          if (t.getTime() >= start.getTime()) return t;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return null;
}

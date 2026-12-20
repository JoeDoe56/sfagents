import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationDatabase, CronError, Scheduler, ScheduleError, nextCronRun, parseCron, type ScheduleRow } from '@sfagents/core';

const at = (iso: string) => Date.parse(iso);

describe('cron parser', () => {
  test('ranges, steps, lists and names', () => {
    const spec = parseCron('*/15 9-17 * jan,mar mon-fri');
    assert.deepEqual([...spec.minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
    assert.equal(spec.hours.size, 9);
    assert.deepEqual([...spec.months].sort((a, b) => a - b), [1, 3]);
    assert.deepEqual([...spec.weekdays].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
    assert.equal(spec.ticksPerDay, 36);
  });

  test('day of week 7 is Sunday', () => {
    assert.ok(parseCron('0 0 * * 7').weekdays.has(0));
  });

  test('readable errors', () => {
    assert.throws(() => parseCron('* * * *'), (e: unknown) => e instanceof CronError && /5 fields/.test(e.message));
    assert.throws(() => parseCron('60 * * * *'), (e: unknown) => e instanceof CronError && /out of range/.test(e.message));
    assert.throws(() => parseCron('5-2 * * * *'), (e: unknown) => e instanceof CronError && /backwards/.test(e.message));
    assert.throws(() => parseCron('*/0 * * * *'), (e: unknown) => e instanceof CronError && /step/.test(e.message));
    assert.throws(() => parseCron('foo * * * *'), (e: unknown) => e instanceof CronError && /not a minute/.test(e.message));
  });

  test('next run is strictly after the given time, in UTC, across months and leap years', () => {
    const at0 = (s: string) => new Date(at(s));
    assert.equal(nextCronRun(parseCron('0 0 1 * *'), at0('2026-01-31T12:00:00Z'))!.toISOString(), '2026-02-01T00:00:00.000Z');
    assert.equal(nextCronRun(parseCron('30 * * * *'), at0('2026-06-10T10:30:00Z'))!.toISOString(), '2026-06-10T11:30:00.000Z');
    assert.equal(nextCronRun(parseCron('30 2 29 2 *'), at0('2026-03-01T00:00:00Z'))!.toISOString(), '2028-02-29T02:30:00.000Z');
    assert.equal(nextCronRun(parseCron('0 9 * * mon'), at0('2026-12-20T10:00:00Z'))!.toISOString(), '2026-12-21T09:00:00.000Z');
    assert.equal(nextCronRun(parseCron('0 0 30 2 *'), at0('2026-01-01T00:00:00Z')), null);
  });
});

describe('scheduler', () => {
  const T0 = at('2026-12-20T10:00:00Z');

  test('add computes the next run, list filters by agent, pause and resume', () => {
    const db = ConversationDatabase.open(':memory:');
    let now = T0;
    const s = new Scheduler({ database: db, onTick: () => {}, now: () => now });
    const a = s.add({ agent: 'main', cron: '0 11 * * *', note: 'Check the news' });
    assert.equal(a.nextRun, at('2026-12-20T11:00:00Z'));
    assert.equal(a.kind, 'note');
    const b = s.add({ agent: 'other', cron: '*/5 * * * *', script: 'gh api repos/x/y' });
    assert.equal(s.list('main').length, 1);
    assert.equal(s.list().length, 2);
    assert.equal(s.pause(a.id, 'main').paused, true);
    assert.equal(s.resume(a.id).paused, false);
    assert.equal(s.list().find((r) => r.id === b.id)!.kind, 'script');
    db.close();
  });

  test('validation errors are readable', () => {
    const db = ConversationDatabase.open(':memory:');
    const s = new Scheduler({ database: db, onTick: () => {}, now: () => T0 });
    assert.throws(() => s.add({ agent: 'main', cron: '0 11 * *', note: 'x' }), (e: unknown) => e instanceof ScheduleError && /5 fields/.test(e.message));
    assert.throws(() => s.add({ agent: 'main', cron: '0 11 * * *' }), (e: unknown) => e instanceof ScheduleError && /either a note or a script/.test(e.message));
    assert.throws(() => s.add({ agent: 'main', cron: '0 11 * * *', note: '  ' }), (e: unknown) => e instanceof ScheduleError && /empty/.test(e.message));
    assert.throws(() => s.add({ agent: 'main', cron: '0 0 30 2 *', note: 'x' }), (e: unknown) => e instanceof ScheduleError && /never runs/.test(e.message));
    const a = s.add({ agent: 'main', cron: '0 11 * * *', note: 'x' });
    assert.throws(() => s.remove(a.id, 'other'), (e: unknown) => e instanceof ScheduleError && /No schedule/.test(e.message));
    s.remove(a.id, 'main');
    assert.equal(s.list().length, 0);
    db.close();
  });

  test('runs fire on time, and persist last_run and next_run', () => {
    const db = ConversationDatabase.open(':memory:');
    let now = T0;
    const fired: ScheduleRow[] = [];
    const s = new Scheduler({ database: db, onTick: (r) => fired.push(r), now: () => now });
    s.add({ agent: 'main', cron: '0 11 * * *', note: 'hello' });
    s.start();
    assert.equal(fired.length, 0);
    s.stop();
    now = at('2026-12-20T11:00:00Z');
    const again = new Scheduler({ database: db, onTick: (r) => fired.push(r), now: () => now });
    again.start();
    assert.equal(fired.length, 1);
    assert.equal(fired[0]!.lastRun, now);
    assert.equal(fired[0]!.nextRun, at('2026-12-21T11:00:00Z'));
    assert.equal(db.schedules()[0]!.nextRun, at('2026-12-21T11:00:00Z'));
    again.stop();
    db.close();
  });

  test('runs missed while closed fire once at startup, not once per missed tick', () => {
    const db = ConversationDatabase.open(':memory:');
    let now = T0;
    const s = new Scheduler({ database: db, onTick: () => {}, now: () => now });
    s.add({ agent: 'main', cron: '* * * * *', note: 'every minute' });
    s.stop();
    now = T0 + 3 * 86_400_000;
    const fired: ScheduleRow[] = [];
    const back = new Scheduler({ database: db, onTick: (r) => fired.push(r), now: () => now });
    back.start();
    assert.equal(fired.length, 1);
    back.stop();
    db.close();
  });

  test('a throwing onTick is reported and does not stop the others', () => {
    const db = ConversationDatabase.open(':memory:');
    let now = T0;
    const s = new Scheduler({ database: db, onTick: () => {}, now: () => now });
    s.add({ agent: 'a', cron: '0 11 * * *', note: 'x' });
    s.add({ agent: 'b', cron: '0 11 * * *', note: 'y' });
    s.stop();
    now = at('2026-12-20T12:00:00Z');
    const errors: unknown[] = [];
    const ticked: string[] = [];
    const back = new Scheduler({
      database: db,
      onTick: (r) => {
        ticked.push(r.agent);
        if (r.agent === 'a') throw new Error('boom');
      },
      onError: (e) => errors.push(e),
      now: () => now,
    });
    back.start();
    assert.deepEqual(ticked.sort(), ['a', 'b']);
    assert.equal(errors.length, 1);
    back.stop();
    db.close();
  });
});

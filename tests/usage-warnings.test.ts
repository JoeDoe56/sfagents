import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { UsageWarnings, type PlanUsage } from '@sfagents/core';

const weekly = (usedPercent: number, resetsAt: number): PlanUsage => ({ updated: 0, weekly: { usedPercent, resetsAt } });

describe('usage warnings', () => {
  test('80% and 95% each fire once per reset period; a new window resets', () => {
    const w = new UsageWarnings();
    const reset = 1_800_000_000_000;
    assert.deepEqual(w.check('openrouter', weekly(50, reset)), []);
    assert.deepEqual(w.check('openrouter', weekly(85, reset)), [{ window: 'weekly', percent: 85, level: 80 }]);
    assert.deepEqual(w.check('openrouter', weekly(90, reset)), []);
    assert.deepEqual(w.check('openrouter', weekly(96, reset)), [{ window: 'weekly', percent: 96, level: 95 }]);
    assert.deepEqual(w.check('openrouter', weekly(97, reset)), []);
    const next = reset + 7 * 24 * 60 * 60 * 1000;
    assert.deepEqual(w.check('openrouter', weekly(10, next)), []);
    assert.deepEqual(w.check('openrouter', weekly(82, next)), [{ window: 'weekly', percent: 82, level: 80 }]);
  });

  test('a window without a reset time does not warn', () => {
    const w = new UsageWarnings();
    assert.deepEqual(w.check('openrouter', { updated: 0, weekly: { usedPercent: 99 } }), []);
  });
});

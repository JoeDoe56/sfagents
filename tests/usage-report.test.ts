import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { usageReport, usageLine, creditsText } from '@sfagents/core';

describe('usage report', () => {
  test('a key with a weekly limit reads "left this week"', () => {
    const text = creditsText({ used: 3.2, limit: 10, remaining: 6.8, limitReset: 'weekly', today: 0.45 });
    assert.equal(text, 'OpenRouter key: $6.80 left this week of $10.00, $3.20 spent, $0.45 today');
  });

  test('a key without a limit shows spend by week and month', () => {
    const text = creditsText({ used: 3.2, weekly: 1.1, monthly: 2.4 });
    assert.equal(text, 'OpenRouter: $3.20 spent, $1.10 this week, $2.40 this month');
  });

  test('the report lists context, windows with reset times and credits', () => {
    const now = Date.UTC(2026, 11, 20, 12, 0);
    const text = usageReport({
      agent: 'alpha',
      now,
      context: { used: 84000, budget: 200000, reserve: 20000, categories: [{ label: 'System prompt', tokens: 4000 }] },
      plan: {
        updated: now,
        plan: 'plus',
        fiveHour: { usedPercent: 42, resetsAt: Date.UTC(2026, 11, 20, 21, 10) },
        weekly: { usedPercent: 18, resetsAt: Date.UTC(2026, 11, 22, 0, 0) },
        credits: { used: 3.2, limit: 10, remaining: 6.8, limitReset: 'weekly' },
      },
    });
    assert.match(text, /^Usage for alpha/);
    assert.match(text, /Context 84k of 200k \(42%\), reserve 20k/);
    assert.match(text, /System prompt: 4k/);
    assert.match(text, /Plan \(plus\): 5 hours 42% \(resets 2026-12-20 21:10 UTC\), week 18%/);
    assert.match(text, /\$6.80 left this week/);
  });

  test('the one-line form carries context and windows', () => {
    const now = Date.UTC(2026, 11, 20, 12, 0);
    const line = usageLine({ now, context: { used: 84000, budget: 200000, reserve: 0, categories: [] }, plan: { updated: now, weekly: { usedPercent: 18 } } });
    assert.equal(line, 'Context 84k of 200k (42%) · week 18%');
  });
});

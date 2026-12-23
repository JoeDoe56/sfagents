import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './helpers.js';

describe('plan step circles', () => {
  test('three states and skipped, named plainly; a tap cycles to do → in progress → complete → to do', async () => {
    const { STEP_STATES, nextStepState } = await import(pathToFileURL(path.join(REPO_ROOT, 'web/public/plansteps.js')).href);
    assert.deepEqual(STEP_STATES, { todo: 'To Do', doing: 'In Progress', done: 'Complete', skipped: 'Skipped' });
    assert.deepEqual(['todo', 'doing', 'done', 'skipped'].map(nextStepState), ['doing', 'done', 'todo', 'todo']);
  });

  test('each state draws its own circle', () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, 'web/public/styles.css'), 'utf8');
    assert.match(css, /\.plan-mark\.doing \{[^}]*conic-gradient/, 'in progress: half filled');
    assert.match(css, /\.plan-mark\.done \{[^}]*background: #30d158/, 'complete: filled green');
    assert.match(css, /\.plan-mark\.done::after/, 'with a check');
    assert.match(css, /\.plan-mark\.skipped \{[^}]*dashed/, 'skipped: dashed');
  });
});

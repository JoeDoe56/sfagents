import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

describe('schedules: row menu', () => {
  test('a paused task offers Resume, a running one Pause', async () => {
    const { taskToggleLabel } = await import(pathToFileURL(path.join(process.cwd(), 'web/public/taskmenu.js')).href);
    assert.equal(taskToggleLabel(true), 'Resume');
    assert.equal(taskToggleLabel(false), 'Pause');
  });
});

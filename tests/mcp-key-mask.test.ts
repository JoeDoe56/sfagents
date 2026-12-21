import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrightDataWeb } from '@sfagents/core';

test('a Bright Data connection error never repeats the key from the ?token= address', async () => {
  const key = 'FAKEKEY-123456';
  // Port 1 refuses connections, so connect() fails and the error text is built.
  const web = new BrightDataWeb(async () => key, 'http://127.0.0.1:1/mcp');
  await assert.rejects(
    web.request({ op: 'search', searches: [{ query: 'kiln', engine: 'google' }] }),
    (error: Error) => {
      assert.doesNotMatch(error.message, /FAKEKEY-123456/);
      assert.doesNotMatch(error.message, /token=[^\s&)]*FAKEKEY/);
      return true;
    },
  );
  await web.close();
});

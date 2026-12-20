import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeSubscriptionProvider } from '@sfagents/core';
import { makeTempDir } from './helpers.js';

describe('Claude subscription models', () => {
  test('models() lists the SDK models through an idle session that sends no prompt', async () => {
    let prompted = 0;
    let closed = 0;
    let opts: any;
    const sdk = {
      query: ({ prompt, options }: any) => {
        opts = options;
        void (async () => {
          for await (const _ of prompt) prompted++;
        })();
        return {
          async supportedModels() {
            return [{ value: 'default', displayName: 'Default (recommended)', description: 'x' }, { value: 'opus', displayName: 'Opus' }, { value: 3 }];
          },
          close() {
            closed++;
          },
          async *[Symbol.asyncIterator]() {},
        };
      },
    };
    const p = new ClaudeSubscriptionProvider('Claude 1', async () => 'sk-ant-oat01-test', makeTempDir(), { sdk, executable: '/bin/true' });
    assert.deepEqual(await p.models(), [
      { id: 'default', name: 'Default (recommended)' },
      { id: 'opus', name: 'Opus' },
    ]);
    assert.deepEqual(opts.tools, []);
    assert.equal(closed, 1);
    assert.equal(prompted, 0);
  });
});

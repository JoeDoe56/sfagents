import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { acquireClaudeCredentials, CLAUDE_CREDENTIALS_FILE, ClaudeSignIn, ClaudeSubscriptionProvider, claudeCredentialsPlan, newerClaudeCredentials, recoverClaudeCredentials } from '@sfagents/core';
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

/** A credentials file as Claude Code writes it. */
const creds = (access: string, refresh: string, expiresAt: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } });

/** An in-memory stand-in for the keyring entry. */
const memoryStore = (initial: string | null) => {
  const s = { value: initial, sets: 0, get: async () => s.value, set: async (v: string) => void ((s.value = v), s.sets++) };
  return s;
};

// The sign-in tests run Claude in a pseudo-terminal; on Windows node-pty keeps the test process alive
// after they pass (like the other sign-in tests), so they run on macOS and Linux only.
describe('the full Claude sign-in in the keyring', () => {
  test('the file exists only while Claude Code runs; overlapping runs share it; a refresh goes back to the keyring', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, CLAUDE_CREDENTIALS_FILE);
    const store = memoryStore(creds('a1', 'r1', 1000));
    const first = await acquireClaudeCredentials(dir, store);
    assert.equal(fs.readFileSync(file, 'utf8'), store.value);
    const second = await acquireClaudeCredentials(dir, store);
    // Claude Code refreshes while both run: the refresh token changes.
    fs.writeFileSync(file, creds('a2', 'r2', 2000));
    await first();
    assert.ok(fs.existsSync(file), 'still in use by the second run');
    assert.equal(store.sets, 0);
    await second();
    assert.ok(!fs.existsSync(file), 'deleted once the last run ended');
    assert.equal(store.value, creds('a2', 'r2', 2000));
    await second(); // a second release is a no-op
    assert.equal(store.sets, 1);
  });

  test('an older file never replaces a newer sign-in; a leftover file is taken back at start-up', async () => {
    assert.equal(newerClaudeCredentials(creds('a', 'r', 1000), creds('b', 'r2', 2000)), false);
    assert.equal(newerClaudeCredentials(creds('b', 'r2', 2000), creds('a', 'r', 1000)), true);
    assert.equal(newerClaudeCredentials('not json', creds('a', 'r', 1000)), false);
    const dir = makeTempDir();
    const file = path.join(dir, CLAUDE_CREDENTIALS_FILE);
    const store = memoryStore(creds('a1', 'r1', 1000));
    fs.writeFileSync(file, creds('a3', 'r3', 3000)); // SF Agents stopped mid-run after a refresh
    await recoverClaudeCredentials(dir, store);
    assert.equal(store.value, creds('a3', 'r3', 3000));
    assert.ok(!fs.existsSync(file));
  });

  test('a keyring that cannot store the refresh keeps the file for the next run', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, CLAUDE_CREDENTIALS_FILE);
    const store = memoryStore(creds('a1', 'r1', 1000));
    const release = await acquireClaudeCredentials(dir, store);
    fs.writeFileSync(file, creds('a2', 'r2', 2000));
    store.set = async () => {
      throw new Error('locked');
    };
    await assert.rejects(release(), /locked/);
    assert.ok(fs.existsSync(file), 'the newer refresh token is not lost');
  });

  test('without a sign-in in the keyring nothing is written', async () => {
    const dir = makeTempDir();
    await assert.rejects(acquireClaudeCredentials(dir, memoryStore(null)), /Sign in again/);
    assert.ok(!fs.existsSync(path.join(dir, CLAUDE_CREDENTIALS_FILE)));
  });

  test('requests and usage run on the file, without a token in the environment', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, CLAUDE_CREDENTIALS_FILE);
    const store = memoryStore(creds('a1', 'r1', 1000));
    let env: NodeJS.ProcessEnv | undefined;
    let fileDuringRun: string | undefined;
    const sdk = {
      query: ({ options }: any) => {
        env = options.env;
        fileDuringRun = fs.readFileSync(file, 'utf8');
        // Claude Code refreshes the sign-in during the run.
        fs.writeFileSync(file, creds('a2', 'r2', 2000));
        return {
          async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
            return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 12, resets_at: '2030-01-01T00:00:00Z' } }, subscription_type: 'max' };
          },
          close() {},
          async *[Symbol.asyncIterator]() {},
        };
      },
    };
    const p = new ClaudeSubscriptionProvider('Claude 1', async () => ({ credentials: store }), dir, { sdk, executable: '/bin/true' });
    const usage = await p.readPlanUsage();
    assert.equal(usage?.fiveHour?.usedPercent, 12);
    assert.equal(fileDuringRun, creds('a1', 'r1', 1000));
    assert.equal(env?.['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
    assert.equal(env?.['CLAUDE_CONFIG_DIR'], dir);
    assert.ok(!fs.existsSync(file));
    assert.equal(store.value, creds('a2', 'r2', 2000));
  });

  test('an older setup-token provider still passes its token', async () => {
    let env: NodeJS.ProcessEnv | undefined;
    const sdk = {
      query: ({ options }: any) => {
        env = options.env;
        return { async supportedModels() { return []; }, close() {}, async *[Symbol.asyncIterator]() {} };
      },
    };
    const dir = makeTempDir();
    await new ClaudeSubscriptionProvider('Claude 1', async () => 'sk-ant-oat01-test', dir, { sdk, executable: '/bin/true' }).models();
    assert.equal(env?.['CLAUDE_CODE_OAUTH_TOKEN'], 'sk-ant-oat01-test');
    assert.ok(!fs.existsSync(path.join(dir, CLAUDE_CREDENTIALS_FILE)));
  });

  test('signing in runs claude auth login and returns the credentials file it wrote', { skip: process.platform === 'win32' }, async () => {
    const dir = makeTempDir();
    const script = path.join(dir, 'fake-claude.cjs');
    const written = creds('a1', 'r1', 1000);
    fs.writeFileSync(
      script,
      `const fs = require('fs'), path = require('path');
if (process.argv.slice(2).join(' ') !== 'auth login --claudeai') { console.log('wrong args: ' + process.argv.slice(2).join(' ')); process.exit(2); }
console.log('Opening browser to sign in…');
console.log('If the browser didn\\'t open, visit: https://claude.ai/oauth/authorize?z-abcdefghijklmnopqrstuvwxyz0123456789');
setTimeout(() => { fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json'), ${JSON.stringify(written)}); console.log('Login successful.'); setTimeout(() => process.exit(0), 200); }, 400);
`,
    );
    const signIn = await ClaudeSignIn.start({ executable: process.execPath, executableArgs: [script], timeoutMs: 10000, signInTimeoutMs: 10000 });
    assert.match(signIn.url, /^https:\/\/claude\.ai\/oauth\/authorize\?z-/);
    assert.equal(await signIn.done, written);
    assert.equal(claudeCredentialsPlan(written), 'max');
  });

  test('a sign-in that ends without credentials says what Claude printed', { skip: process.platform === 'win32' }, async () => {
    const dir = makeTempDir();
    const script = path.join(dir, 'fake-claude.cjs');
    fs.writeFileSync(script, `console.log('visit: https://claude.ai/oauth/authorize?z-abcdefghijklmnopqrstuvwxyz'); setTimeout(() => { console.log('Your organization does not allow this.'); process.exit(1); }, 300);\n`);
    const signIn = await ClaudeSignIn.start({ executable: process.execPath, executableArgs: [script], timeoutMs: 10000, signInTimeoutMs: 10000 });
    await assert.rejects(signIn.done, /ended without signing in.*Your organization does not allow this\./s);
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argsFromFlags } from '@sfagents/core';

const schema = {
  type: 'object',
  properties: {
    a: { type: 'number' },
    b: { type: 'integer' },
    name: { type: 'string' },
    flag: { type: 'boolean' },
    tags: { type: 'array' },
  },
};

test('flags are built from the input schema: numbers, strings, booleans and repeated arrays', () => {
  const r = argsFromFlags(['--a', '2.5', '--name', 'kiln', '--flag', '--tags', 'x', '--tags', 'y'], schema);
  assert.deepEqual(r, { ok: true, params: { a: 2.5, name: 'kiln', flag: true, tags: ['x', 'y'] } });
});

test('unknown flags, bad numbers and stray words are refused with the options listed', () => {
  const unknown = argsFromFlags(['--nope', '1'], schema);
  assert.equal(unknown.ok, false);
  assert.match(unknown.ok ? '' : unknown.error, /Unknown flag --nope/);
  const bad = argsFromFlags(['--b', '1.5'], schema);
  assert.equal(bad.ok, false);
  const stray = argsFromFlags(['kiln'], schema);
  assert.equal(stray.ok, false);
});

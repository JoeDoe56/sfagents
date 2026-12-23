import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgentMemory, MemoryError, MEMORY_CAP_BYTES, memoryBlock } from '@sfagents/core';
import { makeTempDir } from './helpers.js';

describe('agent memory', () => {
  test('starts empty at revision 0 and add bumps the revision', () => {
    const dir = makeTempDir();
    const m = new AgentMemory(dir, 'alpha');
    assert.deepEqual(m.show(), { text: '', revision: 0, bytes: 0, capBytes: MEMORY_CAP_BYTES });
    const after = m.add('Prefers short replies.');
    assert.equal(after.revision, 1);
    assert.equal(after.text, 'Prefers short replies.\n');
    assert.match(memoryBlock(dir, 'other'), /never secrets[\s\S]*\(empty so far\)/);
  });

  test('edit needs exactly one match', () => {
    const dir = makeTempDir();
    const m = new AgentMemory(dir, 'alpha');
    m.write('one\ntwo\ntwo\n', 0);
    assert.throws(() => m.edit('two', 'three'), MemoryError);
    assert.throws(() => m.edit('four', 'x'), MemoryError);
    const r = m.edit('one', 'uno');
    assert.equal(r.text, 'uno\ntwo\ntwo\n');
    assert.equal(r.revision, 2);
  });

  test('a stale revision is refused', () => {
    const dir = makeTempDir();
    const a = new AgentMemory(dir, 'alpha');
    const b = new AgentMemory(dir, 'alpha');
    a.write('from a\n', 0);
    assert.throws(() => b.write('from b\n', 0), MemoryError);
    assert.equal(new AgentMemory(dir, 'alpha').show().text, 'from a\n');
  });

  test('the size cap is enforced and memoryBlock wraps the text', () => {
    const dir = makeTempDir();
    const m = new AgentMemory(dir, 'alpha');
    assert.throws(() => m.write('x'.repeat(MEMORY_CAP_BYTES + 1), 0), MemoryError);
    m.write('lesson\n', 0);
    assert.match(memoryBlock(dir, 'alpha'), /^<memory>[\s\S]*lesson[\s\S]*<\/memory>$/);
  });

  test('agent ids that could escape the folder are refused', () => {
    assert.throws(() => new AgentMemory(makeTempDir(), '../x'), MemoryError);
    assert.throws(() => new AgentMemory(makeTempDir(), '..'), MemoryError);
    new AgentMemory(makeTempDir(), 'Main (Claude Opus)').add('note');
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const load = async () => (await import(pathToFileURL(path.join(process.cwd(), 'web/public/treelayout.js')).href)) as {
  layoutThreads: (agents: Array<{ id: string }>, threads: unknown[], messaged: string[]) => { you: Array<Record<string, any>>; others: Array<Record<string, any>> };
};
const t = (a: string, b: string, writer: string, instance = 1, parent?: string, busy = false) => ({ key: `${[a, b].sort().join('--')}${instance > 1 ? `--${instance}` : ''}`, agents: [a, b].sort(), instance, writer, busy, ...(parent ? { parent } : {}) });

describe('agent tree from threads', () => {
  test('You → A → B#1 → C#1 and B#2 → C#2; unmessaged agents last', async () => {
    const { layoutThreads } = await load();
    const agents = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
    const ab1 = t('a', 'b', 'a', 1);
    const ab2 = t('a', 'b', 'a', 2);
    const threads = [ab1, ab2, t('b', 'c', 'b', 1, ab1.key, true), t('b', 'c', 'b', 2, ab2.key)];
    const { you, others } = layoutThreads(agents, threads, ['a']);
    assert.equal(you.length, 1);
    assert.equal(you[0]!.id, 'a');
    assert.equal(you[0]!.yours, true);
    const bs = you[0]!.children;
    assert.deepEqual(bs.map((n: any) => [n.id, n.instance]), [['b', 1], ['b', 2]]);
    assert.deepEqual(bs.map((n: any) => n.children.map((c: any) => [c.id, c.instance, c.busy])), [[['c', 1, true]], [['c', 2, false]]]);
    assert.deepEqual(others.map((n: any) => n.id), ['d']);
  });

  test('a thread the person never reached is not drawn, and its agents count as unmessaged', async () => {
    const { layoutThreads } = await load();
    const { you, others } = layoutThreads([{ id: 'main' }, { id: 'x' }], [], ['main']);
    assert.deepEqual(you.map((n: any) => n.id), ['main']);
    assert.deepEqual(you[0]!.children, []);
    assert.deepEqual(others.map((n: any) => n.id), ['x']);
  });
});

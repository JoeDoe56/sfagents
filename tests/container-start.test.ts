import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime, ContainerManager, containerManager, loadAgentTree, setContainerManagerForTesting, type AgentContainerSpec } from '@sfagents/core';
import { baseAgent, makeTempDir, writeAgent } from './helpers.js';

test('a container that is slow to start: the step says so, and stopping the run stops waiting without running the command', async () => {
  const dir = makeTempDir();
  writeAgent(dir, baseAgent('main'));
  const previous = containerManager();
  let finish: (name: string) => void = () => {};
  class SlowManager extends ContainerManager {
    override prepare(_spec: AgentContainerSpec): Promise<string> {
      return new Promise((resolve) => (finish = resolve));
    }
  }
  const manager = new SlowManager();
  setContainerManagerForTesting(manager);
  const runtime = new AgentRuntime({ tree: loadAgentTree(dir) });
  try {
    const tools = await runtime.buildTools(runtime.tree.byId.get('main')!, ['main'], () => {});
    const progress: string[] = [];
    const stop = new AbortController();
    const started = Date.now();
    const pending = tools.get('shell')!.build({ command: 'sfa-msg react m2 👍' }).execute(stop.signal, (t: string) => progress.push(t));
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepEqual(progress, ["Starting the agent's container…"]);
    stop.abort();
    const result = await pending;
    assert.ok(Date.now() - started < 2000, 'returns as soon as the run is stopped');
    assert.equal(result.error?.type, 'execution_cancelled');
    assert.match(String(result.llmContent), /cancelled while the container was starting; it did not run/);
    finish('late');
  } finally {
    await runtime.dispose();
    manager.bridge.stop();
    setContainerManagerForTesting(previous);
  }
});

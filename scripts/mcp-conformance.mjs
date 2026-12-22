/**
 * Runs the official MCP conformance suite against SF Agents' MCP client, for
 * the current protocol and the one before it. The suite is fetched with npx
 * and is not a dependency.
 */

import { exec } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUITE = 'npx --yes @modelcontextprotocol/conformance@0.2.0';
const VERSIONS = ['2026-07-28', '2025-11-25'];
const AT_ONCE = 8;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const run = (command) =>
  new Promise((resolve) => {
    exec(command, { cwd: root, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => resolve({ ok: !error, text: `${stdout}\n${stderr}` }));
  });

const listed = await run(`${SUITE} list --client`);
const queue = [];
for (const [, scenario, versions] of listed.text.matchAll(/^ *- ([\w./-]+) \[([^\]]*)\]/gm)) {
  for (const version of VERSIONS) if (versions.split(',').includes(version)) queue.push({ scenario, version });
}
if (!listed.ok || !queue.length) {
  console.error(`The scenarios could not be listed:\n${listed.text}`);
  process.exit(1);
}

const total = queue.length;
const failed = [];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { scenario, version } = next;
      const { ok, text } = await run(`${SUITE} client --command "node scripts/mcp-conformance-client.mjs" --scenario ${scenario} --spec-version ${version}`);
      if (!ok) failed.push(`${version} ${scenario}\n${text.split('\n').filter((l) => /FAILURE|Error:/.test(l)).join('\n')}`);
    }
  }),
);
for (const f of failed) console.error(`FAILED ${f}\n`);
console.log(`MCP conformance: ${total - failed.length} of ${total} passed.`);
process.exitCode = failed.length ? 1 : 0;

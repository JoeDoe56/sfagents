import { runHostShell } from '../runtime/full-control.js';
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted for SF Agents from qwen-code packages/core/src/tools/shell.ts and
 * services/shellExecutionService.ts. Keeps: exit code and signal reporting,
 * bounded output, timeouts. Every command runs in the agent's own container
 * (../container): `docker exec` of sfa-exec, which starts it in its own
 * session so sfa-kill can stop everything it started.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ToolInvocation, ToolResult, PermissionDecision, ToolCallConfirmationDetails } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import type { ToolContext } from './tool-context.js';
import { cleanCommandOutput, truncateForModel } from '../utils/text-utils.js';
import { availableHostCommands } from './host-commands.js';
import { getJob, listJobs, readNewOutput, startJob, stopJob, waitForJob, type BackgroundJob } from './background-jobs.js';
import type { ToolCallContext, ToolImage } from './tools.js';
import type { DockerCli } from '../container/docker.js';
import { patchGuidance } from './sfa-patch.js';
import { CONTAINER_WORKSPACES, containerManager, hostToContainerPath, rootMounts, type AgentContainerSpec } from '../container/containers.js';
import { NETWORK_LEVEL_TEXT, type NetworkLevel } from '../container/network.js';

/** Raw output kept in memory per stream before head/tail truncation. */
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

/** The person's Git identity, passed into containers (and nothing else of this computer's environment). */
export const GIT_IDENTITY_VARS = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

let gitIdentity: Record<string, string> | undefined;

/** The person's Git user.name and user.email (read once), as GIT_AUTHOR_* and GIT_COMMITTER_* variables. */
export function gitIdentityEnv(): Record<string, string> {
  if (gitIdentity) return gitIdentity;
  const read = (key: string) => {
    try {
      const r = spawnSync('git', ['config', '--global', key], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      return r.status === 0 ? r.stdout.trim() : '';
    } catch {
      return '';
    }
  };
  const name = read('user.name');
  const email = read('user.email');
  const [authorName, authorEmail, committerName, committerEmail] = GIT_IDENTITY_VARS;
  gitIdentity = {
    ...(name ? { [authorName]: name, [committerName]: name } : {}),
    ...(email ? { [authorEmail]: email, [committerEmail]: email } : {}),
  };
  return gitIdentity;
}

const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

/** Kills the local process (the docker client) of a command and what it started. */
export function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn(WINDOWS_TASKKILL, ['/pid', String(child.pid), '/f', '/t'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
    setTimeout(() => {
      try {
        if (child.exitCode === null) process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
    }, 2000).unref();
  } catch {
    child.kill('SIGKILL');
  }
}

/** docker exec failed because the container is gone or stopped (exit 125/126 from Docker itself). */
function isContainerGone(r: ShellRunResult): boolean {
  return (r.exitCode === 125 || r.exitCode === 126 || r.exitCode === 1) && /No such container|is not running|container .* is restarting/i.test(r.stderr) && !r.stdout;
}

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  error?: Error;
  truncated: boolean;
}

class BoundedBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  push(chunk: Buffer) {
    if (this.size >= MAX_CAPTURE_BYTES) {
      this.truncated = true;
      return;
    }
    const room = MAX_CAPTURE_BYTES - this.size;
    const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (piece.length < chunk.length) this.truncated = true;
    this.chunks.push(piece);
    this.size += piece.length;
  }
  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

export interface ShellSpawnOptions {
  /** The working folder, in the container. */
  cwd: string;
  /** Variables for the command (only the Git identity is passed on). */
  env: NodeJS.ProcessEnv;
  /** Text for the command's standard input (none: it gets no input). */
  stdin?: string;
  /** The agent's container. */
  container: { cli: DockerCli; name: string };
}

export interface ShellProcess {
  child: ChildProcess;
  /** Stops the command and everything it started (killing the docker client is not enough). */
  kill: () => void;
}

/** Variables passed into an agent container: the person's Git identity and nothing else of this computer's. */
const CONTAINER_ENV = new Set([...GIT_IDENTITY_VARS]);

/**
 * Runs @p command in an agent container: `docker exec` of sfa-exec, which
 * starts it in its own session so `kill` (sfa-kill) can stop everything it
 * started. Ending the docker client alone would leave those running.
 */
export function spawnShell(command: string, options: ShellSpawnOptions, onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => void, onStarted: () => void): ShellProcess {
  const target = options.container;
  const job = randomUUID();
  const env = Object.entries(options.env).filter(([k, v]) => v !== undefined && CONTAINER_ENV.has(k as (typeof GIT_IDENTITY_VARS)[number])).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const { executable, args } = target.cli.argv(['exec', ...(options.stdin !== undefined ? ['-i'] : []), '-u', 'agent', '-w', '/', ...env, '-e', `SFA_CWD=${options.cwd}`, '-e', `SFA_COMMAND=${command}`, target.name, '/run/sfa/bin/sfa-exec', job]);
  const child = spawn(executable, args, { windowsHide: true, detached: process.platform !== 'win32', stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  if (options.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(options.stdin);
  }
  child.stdout?.on('data', (c: Buffer) => onOutput('stdout', c));
  child.stderr?.on('data', (c: Buffer) => onOutput('stderr', c));
  queueMicrotask(onStarted);
  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    void target.cli.run(['exec', target.name, '/run/sfa/bin/sfa-kill', job], { timeoutMs: 30_000 }).then(() => {
      // The command is gone; the docker client ends with it, or is ended here.
      setTimeout(() => killProcessTree(child), 3000).unref();
    });
  };
  return { child, kill };
}

export function runShellCommand(
  command: string,
  options: ShellSpawnOptions & { timeoutMs: number; signal: AbortSignal },
): Promise<ShellRunResult> {
  return new Promise((resolve) => {
    const stdout = new BoundedBuffer();
    const stderr = new BoundedBuffer();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined = undefined;
    let proc: ShellProcess;
    try {
      proc = spawnShell(command, options, (stream, c) => (stream === 'stdout' ? stdout : stderr).push(c), () => {});
    } catch (error) {
      resolve({ stdout: '', stderr: '', exitCode: null, signal: null, timedOut, aborted, error: error as Error, truncated: false });
      return;
    }
    const { child, kill } = proc;
    const finish = (result: Partial<ShellRunResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      resolve({
        stdout: stdout.text(),
        stderr: stderr.text(),
        exitCode: null,
        signal: null,
        timedOut,
        aborted,
        truncated: stdout.truncated || stderr.truncated,
        ...result,
      });
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const onTimeout = () => {
      timedOut = true;
      kill();
    };
    timer = setTimeout(onTimeout, options.timeoutMs);
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
    child.on('error', (error) => finish({ error }));
    child.on('close', (exitCode, signal) => finish({ exitCode, signal }));
  });
}

export interface ShellToolParams {
  target?: 'container' | 'host';
  command?: string;
  description?: string;
  directory?: string;
  timeout_seconds?: number;
  stdin?: string;
  background?: boolean;
  job_action?: 'list' | 'output' | 'stop';
  job_id?: string;
}

/** How long a background start waits for first output by default. */
const DEFAULT_BACKGROUND_WAIT_S = 10;

class ShellToolInvocation extends BaseToolInvocation<ShellToolParams, ToolResult> {
  constructor(
    private readonly ctx: ToolContext,
    params: ShellToolParams,
  ) {
    super(params);
  }

  getDescription(): string {
    if (this.params.job_action) return `${this.params.job_action} background command${this.params.job_id ? ` ${this.params.job_id}` : 's'}`;
    let description = this.params.command ?? '';
    if (this.params.background) description += ' [background]';
    if (this.params.directory) description += ` [in ${this.params.directory}]`;
    if (this.params.description) description += ` (${this.params.description.replace(/\n/g, ' ')})`;
    return description;
  }

  /** Commands run in the agent's container: it is the boundary, so they never ask. */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'allow';
  }

  override async getConfirmationDetails(): Promise<ToolCallConfirmationDetails> {
    const command = this.params.command ?? this.getDescription();
    return { type: 'exec', title: 'Confirm shell command', command, rootCommand: command.trim().split(/\s+/)[0] ?? '', cwd: this.containerCwd() };
  }

  /** Background commands belong to the agent (its container). */
  private jobOwner(): string {
    return this.ctx.agentId;
  }

  private jobText(job: BackgroundJob): string {
    const state = job.endedAt !== undefined
      ? `exited${job.stopped ? ' (stopped)' : ''} with code ${job.exitCode ?? '(none)'}${job.signal ? `, signal ${job.signal}` : ''}${job.error ? `, error: ${job.error}` : ''}`
      : `running for ${Math.round((Date.now() - (job.runningAt ?? job.startedAt)) / 1000)}s`;
    return `Job: ${job.id}\nCommand: ${job.command}\nDirectory: ${job.cwd}\nState: ${state}`;
  }

  private jobOutput(job: BackgroundJob): string {
    const out = readNewOutput(this.jobOwner(), job.id, Math.max(1000, this.ctx.maxOutputChars - 2000));
    if (!out) return '';
    const text = out.text.trimEnd();
    return `\nNew output${out.skipped ? ` (the first ${out.skipped} characters were left out)` : ''}: ${text || '(none)'}`;
  }

  /** `job_action`: list, read or stop background commands. */
  private async executeJobAction(): Promise<ToolResult> {
    const owner = this.jobOwner();
    const fail = (message: string): ToolResult => ({ llmContent: message, returnDisplay: message, error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS } });
    if (this.params.job_action === 'list') {
      const all = listJobs(owner);
      const text = all.length ? all.map((j) => this.jobText(j)).join('\n\n') : 'No background commands.';
      return { llmContent: text, returnDisplay: `${all.filter((j) => j.endedAt === undefined).length} running` };
    }
    if (!this.params.job_id) return fail(`job_action "${this.params.job_action}" needs job_id.`);
    let job = getJob(owner, this.params.job_id);
    if (!job) return fail(`No background command ${this.params.job_id}. Use job_action "list".`);
    if (this.params.job_action === 'stop') {
      await stopJob(owner, job.id);
      job = getJob(owner, job.id) ?? job;
    }
    const text = this.jobText(job) + this.jobOutput(job);
    return { llmContent: truncateForModel(text, this.ctx.maxOutputChars), returnDisplay: job.endedAt !== undefined ? `exit ${job.exitCode ?? job.signal}` : 'running' };
  }

  /** Waits a little for a background job's first output and describes it. */
  private async backgroundResult(job: BackgroundJob, signal: AbortSignal): Promise<ToolResult> {
    const waitMs = Math.min((this.params.timeout_seconds ?? DEFAULT_BACKGROUND_WAIT_S) * 1000, this.ctx.shellTimeoutMs);
    await waitForJob(job.id, waitMs, signal);
    job = getJob(this.jobOwner(), job.id) ?? job;
    const ended = job.endedAt !== undefined;
    const text = `${this.jobText(job)}${this.jobOutput(job)}\n${ended
      ? 'Note: the command has already exited.'
      : `Note: it keeps running in the background. Read its new output with job_action "output" and job_id "${job.id}", stop it with job_action "stop". It ends when SF Agents quits.`}`;
    return {
      llmContent: truncateForModel(text, this.ctx.maxOutputChars),
      returnDisplay: ended ? `exit ${job.exitCode ?? job.signal}` : `running in the background as ${job.id}`,
      ...(ended && job.exitCode !== 0 ? { error: { message: `Background command exited with code ${job.exitCode ?? job.signal}`, type: ToolErrorType.EXECUTION_FAILED } } : {}),
    };
  }

  private formatResult(result: ShellRunResult, cwd: string, timeoutMs: number): ToolResult {
    const stdout = cleanCommandOutput(result.stdout);
    const stderr = cleanCommandOutput(result.stderr);
    // The command itself is in the call; empty stderr says nothing.
    const lines = [`Directory: ${cwd}`, `Stdout: ${stdout || '(empty)'}`, ...(stderr ? [`Stderr: ${stderr}`] : []), `Exit Code: ${result.exitCode ?? '(none)'}`];
    if (result.signal) lines.push(`Signal: ${result.signal}`);
    if (result.error) lines.push(`Error: ${result.error.message}`);
    if (result.truncated) lines.push('Note: output exceeded the capture limit and was cut.');
    if (result.timedOut) lines.push(`Note: command timed out after ${Math.round(timeoutMs / 1000)}s and was killed. For a server or anything else meant to keep running, use background: true.`);
    if (result.aborted) lines.push('Note: command was cancelled.');
    // Shortened (and kept whole) where every tool result is.
    const llmContent = lines.join('\n');

    if (result.aborted) {
      return { llmContent, returnDisplay: 'Command cancelled', error: { message: 'Command was cancelled', type: ToolErrorType.EXECUTION_CANCELLED } };
    }
    if (result.timedOut) {
      return { llmContent, returnDisplay: 'Command timed out', error: { message: `Command timed out after ${timeoutMs}ms`, type: ToolErrorType.EXECUTION_TIMEOUT } };
    }
    if (result.error) {
      return { llmContent, returnDisplay: `Failed: ${result.error.message}`, error: { message: result.error.message, type: ToolErrorType.SHELL_EXECUTE_ERROR } };
    }
    return {
      llmContent,
      returnDisplay: `exit ${result.exitCode ?? result.signal}`,
      metadata: { exitCode: result.exitCode, signal: result.signal },
    };
  }

  /** The working folder in the container: /workspaces unless `directory` names another. */
  private containerCwd(): string {
    const d = this.params.directory?.trim();
    if (!d) return CONTAINER_WORKSPACES;
    if (d.startsWith('/')) return path.posix.normalize(d);
    // A folder on this computer that is mounted (one of the project folders).
    const mapped = path.isAbsolute(d) ? hostToContainerPath(d, containerManager().mountsFor(this.ctx.agentId)) : undefined;
    return mapped ?? path.posix.join(CONTAINER_WORKSPACES, d.replace(/\\/g, '/'));
  }

  /** The agent's container: the project folders (read-only), what is hidden in them, and its network level. */
  private containerSpec(): AgentContainerSpec {
    const c = this.ctx.container;
    return { agentId: this.ctx.agentId, level: c.level, roots: [...c.roots], hidden: [...c.hidden], ...(c.memoryMb ? { memoryMb: c.memoryMb } : {}), ...(c.cpus ? { cpus: c.cpus } : {}) };
  }

  private async executeInContainer(signal: AbortSignal, callId?: string, update?: (output: string) => void): Promise<ToolResult> {
    if (this.params.job_action) return this.executeJobAction();
    const manager = containerManager();
    let name: string;
    try {
      // Creating the container (after an update or a change of folders) can take half a minute:
      // the step says so, and stopping the run stops waiting for it.
      const ready = manager.prepare(this.containerSpec());
      const slow = setTimeout(() => update?.('Starting the agent\'s container…'), 1000);
      let onAbort = () => {};
      const stopped = new Promise<'stopped'>((resolve) => {
        onAbort = () => resolve('stopped');
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        const got = await Promise.race([ready, stopped]);
        if (got === 'stopped') {
          ready.catch(() => {});
          return { llmContent: 'The command was cancelled while the container was starting; it did not run.', returnDisplay: 'Command cancelled', error: { message: 'Command was cancelled', type: ToolErrorType.EXECUTION_CANCELLED } };
        }
        name = got;
      } finally {
        clearTimeout(slow);
        signal.removeEventListener('abort', onAbort);
      }
    } catch (error) {
      const message = `The agent's container could not start: ${error instanceof Error ? error.message : String(error)}`;
      return { llmContent: message, returnDisplay: 'No container', error: { message, type: ToolErrorType.EXECUTION_DENIED } };
    }
    const cwd = this.containerCwd();
    const env = gitIdentityEnv();
    const container = { cli: manager.cli, name };
    const stdin = this.params.stdin !== undefined ? { stdin: this.params.stdin } : {};
    if (this.params.background) {
      // SF Agents' commands the job runs keep working until it ends.
      const jobControl = new AbortController();
      const release = manager.beginCommand(this.ctx.agentId, { cmds: this.ctx.commands ?? {}, callId, signal: jobControl.signal, ...(this.ctx.keepNothing ? {} : { command: this.params.command }) });
      let job: BackgroundJob;
      try {
        job = startJob(this.params.command!, this.jobOwner(), { cwd, env, container, ...stdin, ...(this.ctx.keepNothing ? { keepNothing: true } : {}) }, () => {
          jobControl.abort();
          release();
        });
      } catch (error) {
        release();
        const message = error instanceof Error ? error.message : String(error);
        return { llmContent: message, returnDisplay: `Failed: ${message}`, error: { message, type: ToolErrorType.SHELL_EXECUTE_ERROR } };
      }
      return this.backgroundResult(job, signal);
    }
    const timeoutMs = Math.min(this.params.timeout_seconds ? this.params.timeout_seconds * 1000 : this.ctx.shellTimeoutMs, this.ctx.shellTimeoutMs);
    const images: ToolImage[] = [];
    const commandControl = new AbortController();
    const commandSignal = AbortSignal.any([signal, commandControl.signal, AbortSignal.timeout(timeoutMs)]);
    const release = manager.beginCommand(this.ctx.agentId, { cmds: this.ctx.commands ?? {}, callId, signal: commandSignal, ...(this.ctx.keepNothing ? {} : { command: this.params.command }), images });
    let result: ShellRunResult;
    try {
      result = await runShellCommand(this.params.command!, { cwd, env, container, timeoutMs, signal, ...stdin });
      // The container stopped since it was last checked: check again and run once more.
      if (isContainerGone(result)) {
        manager.forget(this.ctx.agentId);
        const again = { cli: manager.cli, name: await manager.prepare(this.containerSpec()) };
        result = await runShellCommand(this.params.command!, { cwd, env, container: again, timeoutMs, signal, ...stdin });
      }
    } catch (error) {
      const message = `The agent's container could not start: ${error instanceof Error ? error.message : String(error)}`;
      return { llmContent: message, returnDisplay: 'No container', error: { message, type: ToolErrorType.EXECUTION_DENIED } };
    } finally {
      commandControl.abort();
      release();
    }
    const formatted = this.formatResult(result, cwd, timeoutMs);
    return images.length ? { ...formatted, images } : formatted;
  }

  async execute(signal: AbortSignal, _update?: (output: string) => void, context?: ToolCallContext): Promise<ToolResult> {
    const refused = this.params.job_action ? undefined : this.ctx.gate?.(this.params.command ?? '');
    if (refused) return { llmContent: refused, returnDisplay: 'Refused: no plan yet', error: { message: refused, type: ToolErrorType.EXECUTION_DENIED } };
    if (this.params.target === 'host') {
      try {
        const grant = this.ctx.fullControl;
        if (!grant) throw new Error('Only the main agent may use the host shell.');
        const lease = grant.manager.require(grant.owner);
        if (this.params.background || this.params.job_action) throw new Error('Host commands must stay in the foreground and end with the session.');
        const status = grant.manager.status()!;
        const cwd = this.params.directory || status.folders[0]!;
        const combined = AbortSignal.any([signal, lease, AbortSignal.timeout(Math.min(this.ctx.shellTimeoutMs, (this.params.timeout_seconds ?? 120) * 1000))]);
        const text = await runHostShell(this.params.command!, cwd, this.params.stdin, combined, this.ctx.secretEnvNames);
        return { llmContent: text, returnDisplay: 'Host command finished' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { llmContent: message, returnDisplay: message, error: { message, type: ToolErrorType.EXECUTION_DENIED } };
      }
    }
    return this.executeInContainer(signal, context?.callId, _update);
  }
}

/** The shell tool's description when commands run in the agent's container. */
export function shellDescription(ctx: ToolContext): string {
  const level = ctx.container.level;
  const cmds = ctx.commands ?? {};
  const install = level === 'off'
    ? 'There is no network at your level, so you cannot install or download anything; use what is already installed.'
    : 'You can install more with sudo apt-get or a language\'s package manager.';
  const mounts = rootMounts(ctx.container.roots);
  const folders = mounts.length
    ? `The person's project folders, read-only: ${mounts.map((m) => `${m.containerPath} (their ${m.hostPath})`).join(', ')}. Copy or git clone from them rather than changing them; secret files (.env, keys) and SF Agents' own data in them are hidden.`
    : 'No folders of the person\'s are shared with you (/roots is empty); if you need one, ask the person to add it to your Project Folders.';
  const network: Record<NetworkLevel, string> = {
    off: 'Network: none (level "off"). Nothing outside the container is reachable.',
    pkg: `Network: ${NETWORK_LEVEL_TEXT.pkg} (level "pkg"), through a logged proxy already set up for every tool. Anything else, including GitHub and other websites, is refused.`,
    git: `Network: ${NETWORK_LEVEL_TEXT.git} (level "git"), through a logged proxy already set up for every tool. Other websites are refused. Plain ssh does not work, use https.`,
    on: `Network: ${NETWORK_LEVEL_TEXT.on} (level "on"), through a logged proxy already set up for every tool, so curl, pip, git and Playwright reach websites directly. Plain ssh does not work, use https.`,
  };
  const parts = [
    `Executes a command with bash -lc in your own Linux container (Debian 13) and returns stdout, stderr and the exit code. You are user "agent" with passwordless sudo there.`,
    `It has Python 3 (uv, pipx), Node.js 24 (npm, pnpm, Yarn, TypeScript, tsx), Bun, Deno, Playwright with Chromium, Rust, GCC/Clang/CMake, MinGW-w64, Go, .NET 10, Java 21 (Maven, Gradle), PowerShell 7 (pwsh), Ruby, PHP, Lua, Pandoc with LaTeX, Wine (run Windows programs headless with xvfb-run -a wine app.exe), ffmpeg, ImageMagick, git, ripgrep, jq. ${install}`,
    `Work in ${CONTAINER_WORKSPACES} (the default directory): it is shared with the other agents and kept, so clone or copy a project into its own folder there. ${folders} Nothing else of the person's computer is reachable from here.`,
    network[level],
    `${patchGuidance(ctx.patchFormat ?? 'search-replace')} Writing a whole new file with cat > file is fine too.`,
  ];
  if (ctx.fullControl) parts.push(`For work on the person’s computer itself, request a session with sfa-msg control request (JSON on stdin: reason, plan, absolute folders for rollback). Once approved, target: "host" runs commands there with ${process.platform === 'win32' ? 'Windows PowerShell' : 'their login shell'}. The lease ends at idle or its time limit. Host file rollback covers only the named folders, excluding credentials and dependencies. Without an approved session, target "host" is refused.`);
  if (cmds.git) {
    const g = cmds.git;
    const remote = level === 'git' || level === 'on';
    parts.push(`Git: use sfa-git for repositories you work on: \`sfa-git clone <https-url>\`, \`sfa-git task <repo> <task>\` (a worktree at ${CONTAINER_WORKSPACES}/<repo>/<task> on branch sfagents/<task>), \`sfa-git update\`, \`sfa-git finish -m "message"\`, \`sfa-git push\` or \`sfa-git push --main\`, \`sfa-git undo\`, \`sfa-git tasks\`${g.pullRequests?.enabled() ? ', `sfa-git pr open|status` (GitHub pull requests)' : ' (pull requests are turned off in Settings)'}${g.pullInto ? ', and `sfa-git pull-into <folder>` during full control' : ''}. SF Agents commits each task after every run. Plain git works for local work, but it has no credentials: push only with sfa-git (no force push, no deleting remote branches). ${remote ? '`sfa-git ci` pushes the task and waits for its GitHub Actions results (public repositories only).' : 'Clone, update and push need network level "git" or "on", which you do not have; you can only work with repositories already in /workspaces.'} \`sfa-git --help\` has the details.`);
  }
  if (cmds.ui) parts.push(`sfa-ui drives GUI apps in your own private Linux desktop: apps, open <executable>, tree <app>, act <app> <id> <action> [value], click <app> <x> <y>, screenshot <app>, task <app> "goal" --values <json>. Nothing on your own desktop asks the person.${ctx.fullControl && cmds.ui.host && process.platform === 'win32' ? ' Add --host for the person’s own apps, only during an approved full-control session; there, send/delete/submit/pay/publish buttons ask the person.' : ''} Run sfa-ui --help for details.`);
  if (level !== 'on') parts.push('You have no web search and cannot fetch websites (that needs network level "on").');
  if (cmds.artifact) parts.push(`\`sfa-artifact <file> --title "Title"\` shows a file or folder (under ${CONTAINER_WORKSPACES}) as an artifact the user keeps; \`sfa-artifact --port <port> --title "Title"\` shows a web app you run in the container (start it with background: true).`);
  if (cmds.view) parts.push(`To look at an image, a video, a PDF page or a screenshot yourself, run \`sfa-view\` (\`sfa-view --help\` for all of it): \`sfa-view image shot.png\`, \`sfa-view info clip.mp4\` then \`sfa-view sheet clip.mp4\`, \`sfa-view frames clip.mp4 --at 0:12\`, \`sfa-view crop <file> x,y,w,h\`, \`sfa-view diff before.png after.png\`, \`sfa-view pdf doc.pdf --pages 1-2\`${cmds.view.transcribe ? ', `sfa-view transcript clip.mp4`' : ' (speech transcripts are not available)'}. The images come with the result; each costs about 1,000 to 1,600 tokens, and one call shows at most ${cmds.view.maxImages}.`);
  if (cmds.mcp) parts.push(`Your MCP servers (${[...cmds.mcp.servers.keys()].join(', ')}) are reached with \`sfa-mcp\`: \`sfa-mcp list\` shows their tools, \`sfa-mcp list <server>\` their input schemas, and \`sfa-mcp call <server> <tool> '<json arguments>'\` calls one (pipe long arguments with --stdin). Some calls wait for the person's approval.`);
  if (ctx.gate) parts.push('Plan first: before any other command, write the task\'s plan with `sfa-msg plan set` (JSON {"goal": "...", "steps": [{"title": "..."}, {"title": "Check", "command": "npm test"}]} on stdin), or say none is needed with `sfa-msg plan none --reason "..."` (a question, a lookup, a reply). When the work follows a plan document (a file or an attachment), add `--file <path or attachment id>`: SF Agents keeps a copy with the plan and names it on every request, so you can read it again with `sfa-msg plan file` after older exchanges drop from your context. Run it as a command of its own; until then only talking, reading and plan commands run. Keep the plan current with `sfa-msg plan update`, and finish with `sfa-msg done` (or `sfa-msg done --verify "<check command>"`). `sfa-msg --help` lists everything.');
  const own = ['sfa-patch', ...availableHostCommands(cmds)];
  parts.push(`Your SF Agents commands are exactly: ${own.join(', ')}. No other sfa-* command exists for you.`);
  parts.push('Commands are killed after a timeout, and anything a command starts ends with it: run servers and other long-running processes with background: true, then read their output with job_action. Interactive commands are not supported.');
  return parts.join(' ');
}

export class ShellTool extends BaseDeclarativeTool<ShellToolParams, ToolResult> {
  static readonly Name = ToolNames.SHELL;

  /** SF Agents' commands this shell has (sfa-artifact, sfa-mcp). */
  readonly commandNames: readonly string[];

  /** What sfa-msg can do in this run. */
  get messaging(): { toUser: boolean; organizes: boolean } {
    const msg = this.ctx.commands?.msg;
    return { toUser: !!msg?.toUser, organizes: !!msg?.organizes };
  }

  constructor(private readonly ctx: ToolContext) {
    super(ShellTool.Name, 'Shell', shellDescription(ctx),
      Kind.Execute,
      {
        type: 'object',
        properties: {
          ...(ctx.fullControl ? { target: { type: 'string', enum: ['container', 'host'], description: 'Default container. Host requires an active full-control session (sfa-msg control request); host commands cannot run in the background.' } } : {}),
          command: { type: 'string', description: 'Exact command to execute.' },
          description: { type: 'string', description: 'Brief description of the command for the user.' },
          directory: {
            type: 'string',
            description: `Directory in your container to run the command in (default ${CONTAINER_WORKSPACES}). Absolute, or relative to ${CONTAINER_WORKSPACES}.`,
          },
          timeout_seconds: {
            type: 'integer',
            minimum: 1,
            description: `Optional timeout in seconds (maximum ${Math.round(ctx.shellTimeoutMs / 1000)}). With background: how long to wait for first output before returning (default ${DEFAULT_BACKGROUND_WAIT_S}).`,
          },
          stdin: {
              type: 'string',
              description: 'Text sent to the command\'s standard input. Use it to edit files: run `sfa-patch` with the edit as stdin, instead of writing file contents through shell quoting.',
            },
            background: {
              type: 'boolean',
              description: 'Start the command and leave it running (a dev server, a watcher, a long build): returns its first output and a job id. Do not use start, &, nohup or similar for this; they are stopped when the command returns.',
            },
            job_action: {
              type: 'string',
              enum: ['list', 'output', 'stop'],
              description: 'Instead of running a command: "list" the background commands, or read the new "output" of one or "stop" it (with job_id).',
            },
            job_id: { type: 'string', description: 'The background command for job_action "output" or "stop".' },
        },
        required: [],
      },
    );
    this.commandNames = availableHostCommands(ctx.commands ?? {});
  }

  protected override validateToolParamValues(params: ShellToolParams): string | null {
    if (params.job_action) {
      if (!['list', 'output', 'stop'].includes(params.job_action)) return 'job_action must be "list", "output" or "stop".';
      return null;
    }
    if (!params.command?.trim()) return 'Command cannot be empty.';
    return null;
  }

  protected createInvocation(params: ShellToolParams): ToolInvocation<ShellToolParams, ToolResult> {
    return new ShellToolInvocation(this.ctx, params);
  }
}

import type { NetworkLevel } from '../container/network.js';
import { UI_COMMAND, UI_USAGE, runUiCommand, type UiGrant } from '../ui/ui.js';
/**
 * SF Agents' own shell commands: `sfa-artifact`
 * (artifacts) and `sfa-mcp` (MCP servers). They run in SF Agents, not in
 * the agent's container: a small client in the container sends each call over the agent's proxy socket
 * (see ../container), and this handler answers with the agent's own grants.
 */

import { ArtifactError, ARTIFACT_COMMAND, ARTIFACT_USAGE, type ArtifactCommand, type ArtifactContainer } from '../conversation/artifacts.js';
import { GENUI_SPEC } from '../conversation/genui.js';
import { getErrorMessage } from '../utils/errors.js';
import type { WebAccess } from '../web/brightdata.js';
import { MCP_COMMAND, MCP_USAGE, runMcpCommand, type McpGrant } from '../mcp/sfa-mcp.js';
import { runViewCommand, VIEW_COMMAND, VIEW_USAGE, type ViewGrant } from './sfa-view.js';
import type { ToolImage } from './tools.js';
import { GIT_COMMAND, GIT_USAGE, runGitCommand, type GitGrant } from '../git/sfa-git.js';
import { MSG_COMMAND, MSG_USAGE, runMsgCommand, type MsgGrant } from '../agents/sfa-msg.js';

export const HOST_COMMAND_NAMES: readonly string[] = [ARTIFACT_COMMAND, MCP_COMMAND, VIEW_COMMAND, GIT_COMMAND, UI_COMMAND, MSG_COMMAND];

/** Web requests an agent may make per run, unless limits.webRequests says otherwise. */
export const DEFAULT_WEB_REQUESTS = 25;

/** An agent's web access for one run: shared by its commands, so the quota is per run. */
export interface WebGrant {
  access: WebAccess;
  remaining: number;
  /** False when web access is not set up (no Bright Data key), so the prompt says so. */
  ready?: boolean;
}

export const MAX_WEB_RESULT_BYTES = 1024 * 1024;
export const WEB_REQUEST_TIMEOUT_MS = 90_000;

/** What one agent's commands may use in this run. */
export interface HostCommands {
  networkLevel?: () => NetworkLevel;
  /** Web access (network level "on"), with this run's remaining requests. */
  web?: WebGrant;
  /** Artifacts (artifacts.access "create"). */
  artifact?: ArtifactCommand;
  /** MCP servers (tools.mcpServers). */
  mcp?: McpGrant;
  /** sfa-view (every agent has it; the script runs in the container). */
  view?: ViewGrant;
  /** sfa-git, including sfa-git ci (Git workspaces). */
  git?: GitGrant;
  ui?: UiGrant;
  /** sfa-msg: talking with the person and agents, and reading the conversation. */
  msg?: MsgGrant;
}

/** How a command is described where tools are listed (the agent sheet): what it does, and its usage. */
export function hostCommandSchema(name: string): { name: string; description: string; usage: string } {
  if (name === MSG_COMMAND) return { name, description: 'Messages to the person and other agents, questions, reactions, waiting, and the conversation (search, history, sections). A command in the shell tool; text comes on stdin.', usage: MSG_USAGE };
  if (name === UI_COMMAND) return { name, description: 'Drives apps in the agent container, or host apps during an approved full-control session. Uses accessibility patterns and StartLux 4B Instant.', usage: UI_USAGE };
  if (name === GIT_COMMAND) return { name, description: 'Git workspaces: clone, task worktrees, update from main, squash, push (no force), undo a run. A command in the shell tool.', usage: GIT_USAGE };
  if (name === VIEW_COMMAND) return { name, description: 'Shows images, video (contact sheets, frames, crops), image diffs and PDF pages to the model, and transcribes speech. A command in the shell tool.', usage: VIEW_USAGE };
  if (name === MCP_COMMAND) return { name, description: 'The agent\'s MCP servers: lists their tools and calls them. A command in the shell tool.', usage: MCP_USAGE };
  return { name, description: 'Shows a file, a folder or a web app running in the agent\'s container as an artifact, or changes one. A command in the shell tool.', usage: ARTIFACT_USAGE };
}

export type HostCommandReply = { ok: true; text: string; truncated?: boolean; notes?: string[] } | { ok: false; error: string };

/** The commands this agent has, by name. */
export function availableHostCommands(cmds: HostCommands): string[] {
  return [...(cmds.artifact ? [ARTIFACT_COMMAND] : []), ...(cmds.mcp ? [MCP_COMMAND] : []), ...(cmds.view ? [VIEW_COMMAND] : []), ...(cmds.git ? [GIT_COMMAND] : []), ...(cmds.ui ? [UI_COMMAND] : []), ...(cmds.msg ? [MSG_COMMAND] : [])];
}

/**
 * Runs one command (`argv[0]` is its name). `callId` is the shell call it
 * belongs to (an artifact's provenance); `cwd` resolves relative paths.
 */
export async function runHostCommand(
  argv: readonly string[],
  cmds: HostCommands,
  o: { cwd?: string; stdin?: string; callId?: string; signal: AbortSignal; container?: ArtifactContainer; images?: ToolImage[]; containerCwd?: string },
): Promise<HostCommandReply> {
  const [name, ...args] = argv;
  try {
    if (name === MSG_COMMAND) return await runMsgCommand(cmds.msg, args, { ...(o.stdin !== undefined ? { stdin: o.stdin } : {}), ...(o.callId ? { callId: o.callId } : {}), signal: o.signal });
    if (name === UI_COMMAND) return await runUiCommand(cmds.ui, args, { signal: o.signal, ...(o.images ? { images: o.images } : {}) });
    if (name === ARTIFACT_COMMAND) {
      if (!cmds.artifact) return { ok: false, error: 'This agent may not create artifacts (artifacts.access).' };
      if (args.includes('-h') || args.includes('--help')) return { ok: true, text: args.includes('genui') ? GENUI_SPEC : ARTIFACT_USAGE };
      return { ok: true, text: cmds.artifact(args, { cwd: o.cwd, callId: o.callId, stdin: o.stdin, ...(o.container ? { container: o.container } : {}) }) };
    }
    if (name === VIEW_COMMAND) {
      if (!cmds.view) return { ok: false, error: 'This agent cannot show images.' };
      return await runViewCommand(cmds.view, args, { ...(o.stdin !== undefined ? { stdin: o.stdin } : {}), ...(o.images ? { images: o.images } : {}), signal: o.signal });
    }
    if (name === GIT_COMMAND) return await runGitCommand(cmds.git, args, { ...(o.containerCwd ? { cwd: o.containerCwd } : {}), signal: o.signal });
    if (name === MCP_COMMAND) return await runMcpCommand(cmds.mcp, args, { ...(o.stdin !== undefined ? { stdin: o.stdin } : {}), ...(o.callId ? { callId: o.callId } : {}), ...(o.images && cmds.view ? { images: { list: o.images, max: cmds.view.maxImages } } : {}), signal: o.signal });
    return { ok: false, error: `Unknown command ${name}.` };
  } catch (error) {
    return { ok: false, error: error instanceof ArtifactError ? error.message : getErrorMessage(error) };
  }
}

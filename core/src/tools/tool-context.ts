import type { FullControlManager } from '../runtime/full-control.js';
import type { NetworkLevel } from '../container/network.js';
import type { HostCommands } from './host-commands.js';
import type { PatchFormat } from './sfa-patch.js';

/**
 * Everything a built-in tool needs from its owning agent. Replaces upstream's
 * `Config` god-object: tools see only their agent's container and limits,
 * never another agent's.
 */
export interface ToolContext {
  /** The agent's id: it names its container. */
  readonly agentId: string;
  readonly fullControl?: { manager: FullControlManager; owner: object };
  /** Upper bound on the text returned to the model from one tool call. */
  readonly maxOutputChars: number;
  /** Environment variable names removed from spawned processes (MCP servers). */
  readonly secretEnvNames: readonly string[];
  /** Default and maximum shell command timeout in milliseconds. */
  readonly shellTimeoutMs: number;
  /**
   * The agent's container: its network level, the project folders it reads
   * (read-only, at /roots/<name>), and files and folders in them it never sees
   * (secrets, SF Agents' own data).
   */
  readonly container: { readonly level: NetworkLevel; readonly roots: readonly string[]; readonly hidden: readonly string[]; readonly memoryMb?: number; readonly cpus?: number };
  /** The edit format the shell's description teaches (from the model's family). */
  readonly patchFormat?: PatchFormat;
  /** SF Agents' own commands this agent may run (`sfa-artifact`, `sfa-mcp`). */
  readonly commands?: HostCommands;
  /** Incognito: nothing said or run may reach the disk (the network log leaves out the command). */
  readonly keepNothing?: boolean;
  /** Refuses a command before it runs (the plan-first rule): the reason, or undefined to allow it. */
  readonly gate?: (command: string) => string | undefined;
}

/** What the model gets of one tool result; longer output is kept whole and read back with message action "output". */
export const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;

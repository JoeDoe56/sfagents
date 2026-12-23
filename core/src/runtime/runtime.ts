import { networkAtLeast } from '../container/network.js';
import { localStamp } from '../utils/local-time.js';
import { saveMcpFile } from '../mcp/media.js';
import { recordMcpApp } from '../mcp/sfa-mcp.js';
import type { McpAnswer, McpQuestion } from '../mcp/manager.js';
import type { McpReply } from '../mcp/sfa-mcp.js';
import { inCurrentSection } from '../agents/threads.js';
import { buildIndex } from '../conversation/context.js';
import type { ConversationStore } from '../conversation/store.js';
import { shortenToolOutput } from './tool-executor.js';
import { networkLog } from '../container/network-log.js';
import { useJobDatabase } from '../tools/background-jobs.js';
import type { ConversationDatabase } from '../conversation/sqlite-store.js';
import { containerManager, CONTAINER_WORKSPACES } from '../container/containers.js';
import type { MsgExtras, PlanFileRef } from '../agents/sfa-msg.js';
import { UiService, ContainerUiAdapter, WindowsUiAdapter } from '../ui/ui.js';
import { FullControlManager, RollbackJournal } from './full-control.js';
import { GitHubPullRequests } from '../git/github.js';
/**
 * The SF Agents runtime: model turns, the tool loop and child execution.
 *
 * Loop structure follows qwen-code agents/runtime/agent-core.ts
 * `runReasoningLoop` (model turn → tool calls → tool responses → next turn,
 * stopping on a final answer, the turn budget, a timeout or cancellation),
 * reduced to what this milestone needs. Core knows nothing about terminals;
 * front ends consume typed RuntimeEvents and supply a ConfirmationHandler.
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDefinition, ModelChoice } from '../agents/definition.js';
import { artifactAccess, conversationAccess, mcpGrants } from '../agents/definition.js';
import { ORGANIZE_GUIDANCE } from '../conversation/tools.js';
import { ARTIFACT_COMMAND, ARTIFACT_GUIDANCE, artifactCommand, artifactIndex, describeArtifact } from '../conversation/artifacts.js';
import { hostCommandSchema, type HostCommands } from '../tools/host-commands.js';
import type { GitWorkspaces } from '../git/workspaces.js';
import { DEFAULT_VIEW_IMAGES } from '../tools/sfa-view.js';
import { toolImagesMessage, type ShownImage } from '../conversation/attachments.js';
import type { AttachmentRef, MessageRecord } from '../conversation/types.js';
import type { ConversationState } from '../conversation/state.js';
import type { AgentNode, AgentTree } from '../agents/loader.js';
import {
  AGENT_MESSAGING_GUIDANCE,
  MESSAGE_USER_GUIDANCE,
  MessageTool,
  THREAD_MESSAGING_GUIDANCE,
  mailText,
  deliverTo,
  SYSTEM_SENDER,
  type AgentMessenger,
  type ChildRun,
  type MessageOutcome,
  type RunLink,
} from '../agents/message-agent.js';
import { Mailbox, type MailItem } from '../agents/mailbox.js';
import type { SentFields } from '../conversation/types.js';
import { ThreadRecorder, ThreadService, threadMessages, threadKey } from '../agents/threads.js';
import { newRunId, toChatMessages } from '../conversation/service.js';
import { TURN_RESERVE, DEFAULT_MAX_INPUT_TOKENS } from '../conversation/context.js';
import { sectionEntries, summaryDue } from '../conversation/sections.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import { ToolNames } from '../tools/tool-names.js';
import { DEFAULT_MAX_OUTPUT_CHARS, DEFAULT_SHELL_TIMEOUT_MS, type ToolContext } from '../tools/tool-context.js';
import { ShellTool } from '../tools/shell.js';
import { AppSettings } from '../settings/settings.js';
import { sfagentsHome } from '../settings/home.js';
import { memoryBlock, AgentMemory } from '../memory/memory.js';
import { PlanError, PlanStore, commandAllowedBeforePlan, planFinished, showPlan, type PlanSource } from '../conversation/plans.js';
import { canonicalPath, isPathWithinRoot } from '../utils/paths.js';
import { statusReport } from '../conversation/status.js';
import { usageLine, usageReport } from '../usage/usage-report.js';
import type { PlanUsage } from '../providers/usage.js';
import { UsageWarnings } from '../providers/usage-warnings.js';
import type { Scheduler } from '../schedule/scheduler.js';
import { describeWait, type WaitWatcher } from '../schedule/waits.js';
import { runShellCommand, gitIdentityEnv } from '../tools/shell.js';
import { ProviderRegistry } from '../providers/registry.js';
import { patchFormatFor, type PatchFormat } from '../tools/sfa-patch.js';
import { McpManager, type McpToolInfo } from '../mcp/manager.js';
import { KeyringSecretStore } from '../providers/secrets.js';
import { mcpApprover, mcpNeedsApproval, resumeTask, runApprovedCall, type McpGrant, type McpServerGrant } from '../mcp/sfa-mcp.js';
import type { ChatMessage, ModelProvider, ModelStreamEvent, ParsedToolCall, ReasoningEffort, TokenUsage } from '../providers/types.js';
import { ProviderError, addTokenUsage, usageText } from '../providers/types.js';
import { createDefaultProviderFactory, credentialEnvNames, providerChoices, type ProviderFactory } from '../providers/factory.js';
import { executeToolCall } from './tool-executor.js';
import {
  AgentTerminateMode,
  type AgentRunResult,
  type ConfirmationHandler,
  type RuntimeEvent,
  type ToolActivity,
} from './events.js';
import { PersistenceFailure, type RunRecorder, type ViewSource } from './recorder.js';
import { ConversationService, STATE_DIR_NAME, type ReplayTarget } from '../conversation/service.js';
import { buildWorkingContext, contextBreakdown, type ContextBreakdown, type ContextReport, type ContextTool } from '../conversation/context.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';

export const DEFAULT_TOOL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * What a model request adds to the stored messages. The system prompt gets
 * only text that rarely changes (the network level), so providers can keep
 * reusing their cached copy of the prompt. Text that changes every step (the
 * full-control countdown) goes on the newest message instead.
 */
export function withStepContext(messages: readonly ChatMessage[], system: string, step?: string): ChatMessage[] {
  const out = messages.map((m, i) => (i === 0 && m.role === 'system' ? { ...m, content: `${m.content}\n\n${system}` } : m));
  const last = out.at(-1);
  if (!step || !last || out.length < 2) return out;
  const note = `[SF Agents] ${step}`;
  if (last.role === 'tool') out[out.length - 1] = { ...last, content: `${last.content}\n\n${note}` };
  else if (last.role === 'user') out[out.length - 1] = { ...last, content: typeof last.content === 'string' ? `${last.content}\n\n${note}` : [...last.content, { type: 'text', text: note }] };
  return out;
}

/** Lines of a plan file `sfa-msg plan file` prints at once. */
const PLAN_FILE_PAGE_LINES = 400;
const PLAN_FILE_PAGE_CHARS = 40_000;

/** SF Agents' copy of the thread's plan file, numbered, from a line on (a page at a time). */
export function planFileText(plans: PlanStore, thread: string, from = 1): string {
  const file = plans.file(thread);
  if (!file) return 'The plan links no plan file. Link one with sfa-msg plan update --revision <n> --file <path> (or plan set --file).';
  const lines = file.text.split('\n');
  const start = Math.max(1, from);
  if (start > lines.length) return `${file.source.name} has ${lines.length} lines.`;
  const out: string[] = [];
  let chars = 0;
  let n = start;
  for (; n <= lines.length && n - start < PLAN_FILE_PAGE_LINES; n++) {
    const line = `${n}\t${lines[n - 1]}`;
    if (chars + line.length > PLAN_FILE_PAGE_CHARS && out.length) break;
    out.push(line);
    chars += line.length + 1;
  }
  const head = `${file.source.name} (SF Agents' copy, saved ${localStamp(Date.parse(file.source.saved))}; from ${file.source.from}). Lines ${start}–${n - 1} of ${lines.length}:`;
  const more = n <= lines.length ? `\n[More: sfa-msg plan file --from ${n}]` : '';
  return `${head}\n${out.join('\n')}${more}`;
}

/**
 * Keeps a copy of the plan file the agent names: an attachment of the conversation (its id or name), or a file
 * its shell can read (in /workspaces or a project folder, not one the container hides).
 */
export function keepPlanFile(plans: PlanStore, conversation: ConversationService, ref: PlanFileRef): PlanSource {
  const arg = ref.arg.trim();
  for (let i = conversation.state.messages.length - 1; i >= 0; i--) {
    const a = conversation.state.messages[i]!.attachments?.find((x) => x.id === arg || x.name === arg);
    if (!a) continue;
    const data = conversation.readAttachment(a);
    if (!data) throw new PlanError(`The attachment ${a.name} is no longer stored.`);
    return plans.keepFile(a.name, `attachment ${a.id}`, data);
  }
  const c = ref.container;
  const abs = path.isAbsolute(arg) ? arg : ref.cwd ? path.resolve(ref.cwd, arg) : undefined;
  const shown = abs ? (c?.show?.(abs) ?? arg) : arg;
  if (!abs || !c) throw new PlanError(`${arg} is neither an attachment of this conversation nor a file in your workspace.`);
  const real = canonicalPath(abs);
  const inside = (roots: readonly string[]) => roots.some((r) => isPathWithinRoot(real, canonicalPath(r)));
  if (!inside([...c.writeRoots, ...c.readRoots]) || (!inside(c.writeRoots) && c.hidden.some((h) => isPathWithinRoot(real, canonicalPath(h))))) {
    throw new PlanError(`${shown} is not one of your files: a plan file is in /workspaces, a project folder under /roots, or an attachment.`);
  }
  let data: Buffer;
  try {
    data = fs.readFileSync(real);
  } catch {
    throw new PlanError(`There is no file at ${shown}.`);
  }
  return plans.keepFile(path.basename(real), shown, data);
}

/** The local date and time, as the model reads it ("Now: Monday, 21 December 2026, 07:05 (UTC+01:00)"). */
export function nowLine(now: Date = new Date()): string {
  const date = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const off = -now.getTimezoneOffset();
  const zone = `UTC${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
  return `Now: ${date}, ${time} (${zone})`;
}

/** The note on each request: the date and time, then the context and plan usage when known. */
export function requestNote(usage: string | undefined, now: Date = new Date()): string {
  return usage ? `${nowLine(now)} · ${usage}` : nowLine(now);
}

export { appendToLast } from '../providers/request-note.js';

export interface RuntimeOptions {
  /** Detailed lines about model requests and usage (the Logs tab and log file). */
  log?: (line: string) => void;
  fullControl?: FullControlManager;
  ui?: UiService;
  pullRequests?: () => boolean;
  /** Adds the local date and time to the note on each model request (every agent of this runtime). */
  dateNote?: boolean;
  fullControlMinutes?: () => number;
  onFullControlChange?: (status: import('./full-control.js').FullControlStatus | null) => void;
  tree: AgentTree;
  /** Defaults to OpenRouter / OpenAI-compatible providers keyed from `env`. */
  providerFactory?: ProviderFactory;
  confirm?: ConfirmationHandler;
  /** Shows a question an MCP server asks during an agent's call. Without it such questions are cancelled. */
  askPerson?: (request: { agentPath: readonly string[]; question: McpQuestion }, signal: AbortSignal) => Promise<McpAnswer>;
  /** Approve every tool call that would otherwise ask (CLI --yes). */
  approveAll?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Speech to text for `sfa-view transcript` (the web app's dictation model). */
  transcribe?: (wav: Buffer, signal: AbortSignal) => Promise<string>;
  /** Inject an MCP manager (tests); defaults to one built from tree.mcp. */
  mcpManager?: McpManager;
  /**
   * Persistent conversation for root sessions. Without one, each session
   * keeps an ephemeral in-memory conversation.
   */
  conversation?: ConversationService;
  /** Git workspaces for sfa-git (including sfa-git ci), and the checkpoint after each run. */
  git?: GitWorkspaces;
  /**
   * The plan-first rule: in a stored conversation, every shell command except
   * talking, reading and the plan commands is refused until the run has
   * written a plan or `sfa-msg plan none` (the web app turns it on).
   */
  requirePlan?: boolean;
  /** Waits for `sfa-msg wait --until` (the web app's watcher). */
  waits?: WaitWatcher;
  /** Scheduled tasks for `sfa-msg schedule` (the web app's scheduler). */
  scheduler?: Scheduler;
  /** The 5-hour and weekly windows and key spend of an agent's current account, for `sfa-msg usage`. */
  usageFor?: (agent: string) => PlanUsage | undefined;
}

interface RunParams {
  node: AgentNode;
  agentPath: readonly string[];
  /** Mutable conversation; the system message is added if missing. */
  messages: ChatMessage[];
  task: string;
  signal: AbortSignal;
  emit: (event: RuntimeEvent) => void;
  /** Records the run at its message boundaries (persistent or ephemeral conversation). */
  recorder?: RunRecorder;
  /** The main conversation, for agents granted conversation access. */
  conversation?: ConversationService;
  /**
   * Builds the turn's working context once the system prompt and tools are
   * known (root sessions). Replaces `messages` and adds system-prompt text.
   */
  prepareContext?: (fixedText: string) => { messages: ChatMessage[]; systemExtra?: string; report?: ContextReport };
  /** The one-line usage text for each request (added to the newest message of that request only, never to the history). */
  usageNote?: () => string | undefined;
  /**
   * Picks the system prompt for this run from the one just built (`full`)
   * and the same without its changing parts (`base`): the session reuses
   * the previous run's prompt while nothing that matters changed, so the
   * provider's prompt cache, which starts with the system prompt, carries
   * over from one reply to the next.
   */
  stableSystem?: (fresh: { base: string; full: string }) => string;
  /** Overrides the agent's configured reasoning effort for this run (the root session's setting). */
  reasoning?: ReasoningEffort;
  /** One of the agent's "models" to reply with instead of its default (the root session's setting). */
  modelChoice?: ModelChoice;
  /** "main": replying in the main conversation; "thread": answering another agent. */
  role?: 'main' | 'thread';
  /** For a thread: the agent it is talking to. */
  threadWith?: string;
  /**
   * Messages the person sent since the run started, already recorded and
   * converted (root sessions). Read between model requests, so the model
   * sees them at its next step, and before the run would end.
   */
  inbox?: () => ChatMessage[];
  /** Resolves when the person's next message is waiting (root sessions that can answer). */
  waitForPerson?: (signal: AbortSignal) => Promise<void>;
  /** How other agents reach this run while it works (made by messageAgent for thread runs). */
  link?: RunLink;
}

/** Resolves once `p` settles and the bookkeeping after it (a few ticks) is done. */
function settled(p: Promise<unknown>): Promise<void> {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  return p.then(tick, tick).then(tick).then(tick);
}

/** A link for a run nobody can reach (context estimates, one-off tool lists). */
function idleLink(agent: string): RunLink {
  return { agent, mailbox: new Mailbox(), signal: new AbortController().signal, children: new Map() };
}

/** Identity of the provider/model an agent uses, as recorded in run_start. */
export function replayTarget(definition: Readonly<AgentDefinition>): ReplayTarget {
  return {
    provider: definition.provider === 'openai-compatible' ? `openai-compatible:${definition.providerOptions?.baseUrl}` : definition.provider,
    model: definition.model,
  };
}

function addUsage(total: TokenUsage, add?: TokenUsage): void {
  addTokenUsage(total, add);
}

/** Steps a run takes without any message before a new exchange starts. */
const BOUNDARY_STEPS = 25;
const MAX_BOUNDARY_TASK_CHARS = 4000;

/** Starts a new exchange in a long run. It repeats the request, which may leave the context with the older steps. */
function boundaryText(steps: number, task: string): string {
  const shown = task.length > MAX_BOUNDARY_TASK_CHARS ? `${task.slice(0, MAX_BOUNDARY_TASK_CHARS)}\n[cut: ${task.length} characters in all]` : task;
  return `[Note from SF Agents, not a new message: you are ${steps} steps into this run. Carry on where you are; older steps may leave your context. The run started with:]\n${shown}`;
}

/** Tokens a usage report counts against budgets: input plus output. */
export function budgetTokens(u?: TokenUsage): number {
  if (!u) return 0;
  return u.totalTokens ?? (u.promptTokens ?? 0) + (u.completionTokens ?? 0);
}

/** The local date (YYYY-MM-DD) daily budgets count against. */
export function budgetDay(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Told to the agent once when a budget is reached: it gets one more turn to wrap up. */
export const BUDGET_WRAP_UP = 'Budget reached: {what}. Wrap up now: update your plan (sfa-msg plan update) so the work can continue later, tell whoever is waiting what is done and what is left, then end your turn. No further work in this run.';

/** Rough tokens a request carries (characters / 4), to compare with what the provider reports. */
export function estimateRequestTokens(messages: readonly ChatMessage[], tools: readonly unknown[]): number {
  let chars = JSON.stringify(tools).length;
  for (const m of messages) chars += JSON.stringify(m).length;
  return Math.round(chars / 4);
}

/** Whether the agent's shell has `sfa-artifact` (it then gets the artifact guidance). */
/** What the system prompt explains, from the tools an agent has. */
function features(tools: ReadonlyMap<string, AnyDeclarativeTool>): { artifacts: boolean; toUser: boolean; organizes: boolean } {
  const shell = tools.get(ToolNames.SHELL);
  const messaging = shell instanceof ShellTool ? shell.messaging : { toUser: false, organizes: false };
  return { artifacts: hasArtifactCommand(tools), ...messaging };
}

function hasArtifactCommand(tools: ReadonlyMap<string, AnyDeclarativeTool>): boolean {
  const shell = tools.get(ToolNames.SHELL);
  return shell instanceof ShellTool && shell.commandNames.includes(ARTIFACT_COMMAND);
}

/** The person's operating system, named for the model. */
function hostOsName(): string {
  if (process.platform === 'win32') return `Windows (${os.release()})`;
  if (process.platform === 'darwin') return `macOS (Darwin ${os.release()})`;
  return `${process.platform === 'linux' ? 'Linux' : process.platform} (${os.release()})`;
}

export function buildSystemPrompt(node: AgentNode, toolNames: readonly string[], extra?: string, link?: RunLink, features: { artifacts?: boolean; toUser?: boolean; organizes?: boolean } = {}): string {
  const d = node.definition;
  const env = [
    `Agent id: ${node.id}`,
    `Date: ${new Date().toISOString().slice(0, 10)}`,
    `The person's computer: ${hostOsName()} (your commands do not run there; see the shell tool)`,
    `Shell: your own Linux container. Its folders, network (level "${d.network}") and SF Agents commands are listed in the shell tool's description; those are all you have.`,
    `Tools available to you: ${toolNames.length ? toolNames.join(', ') : '(none)'}`,
  ];
  const partner = link?.partner?.id;
  const agents = [...new Set([...node.grants.keys(), ...(partner ? [partner] : [])])];
  if (toolNames.includes(ToolNames.SHELL) && agents.length) env.push(`Agents you can message with sfa-msg: ${agents.join(', ')}`);
  let guidance = features.organizes ? `\n\n${ORGANIZE_GUIDANCE}` : '';
  if (toolNames.includes(ToolNames.SHELL) && node.grants.size > 0) guidance += `\n\n${AGENT_MESSAGING_GUIDANCE}`;
  if (partner && toolNames.includes(ToolNames.SHELL)) guidance += `\n\n${THREAD_MESSAGING_GUIDANCE}`;
  if (features.toUser && toolNames.includes(ToolNames.SHELL)) guidance += `\n\n${MESSAGE_USER_GUIDANCE}`;
  if (features.artifacts) guidance += `\n\n${ARTIFACT_GUIDANCE}`;
  return `${d.systemPrompt.trim()}\n\n<environment>\n${env.join('\n')}\n</environment>${guidance}${extra ? `\n\n${extra}` : ''}`;
}

/** What an agent answering another agent in a thread is told about it. */
function threadNote(node: AgentNode, other: string, omitted: number, index?: string): string {
  return `<thread>
You are "${node.id}", answering "${other}" in your persistent thread with it. Its messages arrive as user messages; answer with sfa-msg reply in the shell (the text on stdin). Answer what it asked, terse and structured for an agent to use. If you need something from it while you work, message it (it keeps working too, and its answer arrives as a message); it may also send you follow-ups while you work.${omitted ? ` ${omitted} earlier exchange(s) of this thread are not shown; sfa-msg history and sfa-msg sections fetch read them.` : ''}
</thread>${index ? `\n\n${index}` : ''}`;
}

interface PendingBase {
  id: string;
  agent: string;
  agentPath: readonly string[];
  /** The agent works in a thread with this partner (absent: in its conversation with the person). */
  thread?: { partner: string; key: string };
}

interface PendingMcpCall extends PendingBase {
  kind: 'mcp';
  server: string;
  tool: string;
  params: Record<string, unknown>;
  /** Allowed, and running when this was stored. */
  running?: boolean;
  /** The server runs it as this task, which can be followed after a restart. */
  task?: string;
}

/** A request that waits for the person's approval, kept in the database until it is settled. */
export type PendingCall = PendingMcpCall | (PendingBase & { kind: 'full_control' });

/** Whether something can reach the agent after its run ended: it can be woken itself, or the agent it works for can. */
function canWake(link: RunLink): boolean {
  return !!link.wake || (!!link.partner && canWake(link.partner.link));
}

/** An agent's "Always Allow" choices, kept in the database. */
class SavedApprovals extends Set<string> {
  private readonly db: ConversationDatabase;
  private readonly agent: string;

  constructor(db: ConversationDatabase, agent: string) {
    super();
    this.db = db;
    this.agent = agent;
    for (const tool of db.approvals(agent)) super.add(tool);
  }

  override add(tool: string): this {
    if (!this.has(tool)) this.db.putApproval(this.agent, tool);
    return super.add(tool);
  }

  override delete(tool: string): boolean {
    this.db.deleteApproval(this.agent, tool);
    return super.delete(tool);
  }
}

export class AgentRuntime implements AgentMessenger {
  /** The project's agents; replaced by reload() when their files change. */
  tree: AgentTree;
  mcp: McpManager;
  private readonly providerFactory: ProviderFactory;
  private readonly confirm?: ConfirmationHandler;
  private readonly askPerson?: RuntimeOptions['askPerson'];
  private readonly approveAll: boolean;
  private readonly transcribe?: (wav: Buffer, signal: AbortSignal) => Promise<string>;
  private secretEnvNames: readonly string[];
  /** Keyring entries for `${keyring:NAME}` references in mcp.json. */
  private readonly mcpSecrets = new KeyringSecretStore();
  private readonly env: NodeJS.ProcessEnv;
  private readonly ownsMcp: boolean;
  /** MCP managers replaced by reload(), closed once no run uses them. */
  private retired: McpManager[] = [];
  private activeRuns = 0;
  /** "Always allow" decisions, per agent id, for the life of the runtime. */
  private readonly sessionApprovals = new Map<string, Set<string>>();
  /** The persistent threads between agents. */
  readonly threads: ThreadService;
  private disposed = false;
  readonly conversation?: ConversationService;
  readonly git?: GitWorkspaces;
  private readonly scheduler?: Scheduler;
  private readonly waits?: WaitWatcher;
  private readonly requirePlan: boolean;
  private readonly usageFor?: (agent: string) => PlanUsage | undefined;
  /** Plan-window levels already told to each agent (80%, 95%), per reset period. */
  private readonly agentUsageWarnings = new UsageWarnings();
  readonly fullControl: FullControlManager;
  readonly ui: UiService;
  private readonly pullRequests: () => boolean;
  /** The date and time ride on each request's note (RuntimeOptions.dateNote). */
  private readonly dateNote: boolean;

  /** Detailed lines about model requests and usage. */
  readonly log: (line: string) => void;

  constructor(options: RuntimeOptions) {
    this.log = options.log ?? (() => {});
    this.tree = options.tree;
    this.ui = options.ui ?? new UiService();
    this.pullRequests = options.pullRequests ?? (() => new AppSettings().get<boolean>('agents.pullRequests'));
    this.dateNote = options.dateNote ?? false;
    let warmControl: AbortController | undefined;
    let releaseWarm: (() => void) | undefined;
    this.fullControl = options.fullControl ?? new FullControlManager({ ...(options.confirm ? { confirm: options.confirm } : {}), minutes: options.fullControlMinutes ?? (() => new AppSettings().get<number>('agents.fullControlMinutes')), journal: new RollbackJournal(undefined, [options.tree.agentsDir, options.tree.promptsDir, path.join(options.tree.dataDir, STATE_DIR_NAME), ...options.tree.secretFiles, ...options.tree.protectedFiles, ...(options.conversation?.protectedPaths() ?? []), sfagentsHome()]), onChange: (status) => {
      options.onFullControlChange?.(status);
      if (status) {
        const controller = new AbortController(); warmControl = controller;
        void this.ui.warm(controller.signal).then((release) => { if (controller.signal.aborted) release(); else releaseWarm = release; }).catch(() => undefined);
      } else { warmControl?.abort(); warmControl = undefined; releaseWarm?.(); releaseWarm = undefined; }
    } });
    const env = options.env ?? process.env;
    this.env = env;
    this.secretEnvNames = credentialEnvNames([...this.tree.byId.values()].map((n) => n.definition));
    this.ownsMcp = !options.mcpManager;
    this.mcp = options.mcpManager ?? new McpManager(this.tree.mcp, { secretEnvNames: this.secretEnvNames, env, secrets: this.mcpSecrets });
    this.providerFactory = options.providerFactory ?? createDefaultProviderFactory(env);
    this.confirm = options.confirm;
    this.askPerson = options.askPerson;
    this.approveAll = options.approveAll ?? false;
    this.transcribe = options.transcribe;
    this.conversation = options.conversation;
    this.threads = new ThreadService(options.conversation?.dir, undefined, options.conversation?.database);
    if (options.conversation?.database) useJobDatabase(options.conversation.database);
    if (options.conversation?.database) {
      networkLog().useDatabase(options.conversation.database);
      this.fullControl.journal.useDatabase(options.conversation.database);
    }
    if (options.git) this.git = options.git;
    if (options.scheduler) this.scheduler = options.scheduler;
    if (options.waits) this.waits = options.waits;
    this.requirePlan = options.requirePlan ?? false;
    if (options.usageFor) this.usageFor = options.usageFor;
  }

  /**
   * Starts a conversation with the root agent: the runtime's persistent
   * conversation when one was given, otherwise a fresh in-memory one.
   */
  createSession(): AgentSession {
    return new AgentSession(this, this.tree.root, this.conversation ?? ConversationService.memory(this.tree.configDir));
  }

  /** Conversations with the person besides the main one (a conversation per agent). */
  private readonly personConversations = new Set<ConversationService>();

  /**
   * A session in another conversation with the person: an agent's own
   * thread (ConversationService.open with `agent`). Each session runs on its
   * own, so one agent can keep working while the person talks to another.
   */
  createAgentSession(agent: string, conversation: ConversationService): AgentSession {
    const node = this.tree.byId.get(agent);
    if (!node) throw new Error(`no agent named "${agent}"`);
    this.personConversations.add(conversation);
    return new AgentSession(this, node, conversation);
  }

  /** Stops treating a conversation as one with the person (its session was closed). */
  releaseAgentSession(conversation: ConversationService): void {
    this.privateEnds.get(conversation)?.abort(new Error('incognito ended'));
    this.personConversations.delete(conversation);
    const threads = this.privateThreads.get(conversation);
    if (!threads) return;
    // Incognito ended: agents still working for it stop, and its threads are dropped.
    this.privateThreads.delete(conversation);
    for (const stopper of this.privateStops.get(conversation)?.values() ?? []) stopper.abort(new Error('incognito ended'));
    threads.close();
  }

  /** Threads with other agents started from an incognito conversation: in memory only, one set per conversation. */
  private readonly privateThreads = new Map<ConversationService, ThreadService>();
  private readonly privateEnds = new WeakMap<ConversationService, AbortController>();

  /** Aborts when an incognito conversation ends. */
  private privateEnd(conversation: ConversationService): AbortController {
    let end = this.privateEnds.get(conversation);
    if (!end) this.privateEnds.set(conversation, (end = new AbortController()));
    return end;
  }

  /** An event from SF Agents for an agent: at its next step, or as a new turn when it sleeps. */
  private tellAgent(agent: string, link: RunLink, text: string, conversation?: ConversationService): void {
    const content = `[${SYSTEM_SENDER}] ${text}`;
    if (link.ended && !link.wake && link.partner) return this.wakeThreadAgent(agent, link.partner.id, link.partner.thread, content, link.partner.link, conversation);
    deliverTo(link, { from: SYSTEM_SENDER, content, record: () => link.recorder?.note?.(SYSTEM_SENDER, content) });
  }

  private readonly privateStops = new WeakMap<ConversationService, Map<string, AbortController>>();

  private readonly privateApprovals = new WeakMap<ConversationService, Map<string, Set<string>>>();

  /** An agent's "Always Allow" choices. Ones made in incognito are forgotten with it; saved ones apply there too. */
  approvalsFor(agent: string, conversation?: ConversationService): Set<string> {
    let saved = this.sessionApprovals.get(agent);
    if (!saved) {
      const db = this.conversation?.database;
      this.sessionApprovals.set(agent, (saved = db ? new SavedApprovals(db, agent) : new Set<string>()));
    }
    if (!this.isPrivate(conversation)) return saved;
    let own = this.privateApprovals.get(conversation);
    if (!own) this.privateApprovals.set(conversation, (own = new Map()));
    let set = own.get(agent);
    if (!set) own.set(agent, (set = new Set(saved)));
    return set;
  }

  private isPrivate(conversation: ConversationService | undefined): conversation is ConversationService {
    return !!conversation && !conversation.file && conversation !== this.conversation;
  }

  /** The agent threads a conversation uses: the stored ones, or incognito's own. */
  threadsOf(conversation: ConversationService | undefined): ThreadService {
    if (!this.isPrivate(conversation)) return this.threads;
    let threads = this.privateThreads.get(conversation);
    if (!threads) this.privateThreads.set(conversation, (threads = new ThreadService(undefined)));
    return threads;
  }

  /** What stops the agents working in those threads, by thread key. */
  private stopsOf(conversation: ConversationService | undefined): Map<string, AbortController> {
    if (!this.isPrivate(conversation)) return this.threadStops;
    let stops = this.privateStops.get(conversation);
    if (!stops) this.privateStops.set(conversation, (stops = new Map()));
    return stops;
  }

  /** True for a conversation the person reads: the main one or an agent's own. */
  isPersonConversation(conversation: ConversationService | undefined): boolean {
    return !!conversation && (conversation === this.conversation || this.personConversations.has(conversation));
  }

  /** Builds the tool registry one agent may use, from its definition only. */
  async buildTools(
    node: AgentNode,
    agentPath: readonly string[],
    emit: (event: RuntimeEvent) => void,
    recorder?: RunRecorder,
    conversation?: ConversationService,
    role: 'main' | 'thread' = 'main',
    link: RunLink = idleLink(node.id),
  ): Promise<Map<string, AnyDeclarativeTool>> {
    const d = node.definition;
    const current = () => this.tree.byId.get(node.id)?.definition;
    const level = () => current()?.network ?? 'off';
    const runtime = this;
    // Access defaults depend on where the agent works (see conversationAccess).
    const depth = role === 'main' ? 0 : 1;
    const tools = new Map<string, AnyDeclarativeTool>();
    // SF Agents' own commands: sfa-artifact (artifacts.access "create") and the others in host-commands.ts.
    const commands: HostCommands = {
      networkLevel: level,
      ...(conversation?.file ? { artifact: artifactCommand(conversation, artifactAccess(d, depth), role === 'main' ? recorder?.runId : undefined) } : {}),
    };
    if (!commands.artifact) delete commands.artifact;
    commands.view = { maxImages: d.limits?.viewImages ?? DEFAULT_VIEW_IMAGES, ...(this.transcribe ? { transcribe: this.transcribe } : {}) };
    const runId = role === 'main' ? recorder?.runId : undefined;
    const apps = conversation && artifactAccess(d, depth) === 'create' ? { conversation, ...(runId ? { run: runId } : {}) } : undefined;
    const mcp = await this.mcpGrant(node, agentPath, emit, conversation, link, apps);
    if (mcp) commands.mcp = mcp;
    if (this.git) {
      const confirm = this.confirm;
      const approveAll = this.approveAll;
      commands.git = {
        ...(role === 'main' && agentPath.length === 1 ? { pullInto: async (repo: string, task: string, folder: string) => {
          const lease = this.fullControl.require(link);
          if (!this.projectFolders(node.id).includes(folder)) throw new Error('Pick one of this agent’s Project Folders.');
          return this.git!.pullInto(repo, task, folder, async (q) => this.fullControl.approveAction(link, node.id, q, link.signal), AbortSignal.any([link.signal, lease]));
        } } : {}),
        workspaces: this.git,
        pullRequests: new GitHubPullRequests(this.git, this.pullRequests),
        agentId: node.id,
        get level() { return level(); },
        approve: async (question) => {
          if (approveAll) return true;
          if (!confirm) return false;
          const answer = await confirm({ agentPath: [...agentPath], toolName: 'sfa-git', details: { type: 'info', title: 'Git', prompt: question } }, new AbortController().signal);
          return answer !== 'deny';
        },
      };
    }
    const planGate = this.planGate(conversation, role, link);
    const ctx: ToolContext = {
      agentId: node.id,
      ...(role === 'main' && agentPath.length === 1 ? { fullControl: { manager: this.fullControl, owner: link } } : {}),
      maxOutputChars: d.limits?.maxToolOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      secretEnvNames: this.secretEnvNames,
      shellTimeoutMs: (d.limits?.shellTimeoutSeconds ?? DEFAULT_SHELL_TIMEOUT_MS / 1000) * 1000,
      get container() { return { level: level(), roots: runtime.projectFolders(node.id), hidden: runtime.hiddenPaths(), ...current()?.container }; },
      patchFormat: this.patchFormat(d),
      commands,
      ...(conversation && !conversation.file ? { keepNothing: true } : {}),
      ...(planGate ? { gate: planGate } : {}),
    };
    const hostGrant = role === 'main' && agentPath.length === 1 ? { manager: this.fullControl, owner: link } : undefined;
    commands.ui = {
      container: new ContainerUiAdapter(() => ({ agentId: node.id, ...ctx.container })),
      ...(hostGrant ? { host: new WindowsUiAdapter(), fullControl: hostGrant } : {}), service: this.ui,
    };

    // The agent replying to the person can talk with them mid-turn (and ask them questions).
    const toUser = role === 'main' && this.isPersonConversation(conversation);
    // The handler behind sfa-msg: talking with the person and agents, and (in the persistent conversation) searching and filing it. Not a model tool.
    const messageTool = new MessageTool(this, node, this.tree.byId, agentPath, emit, conversation, link, toUser, conversation?.file ? conversationAccess(d, depth) : 'none', role === 'main' && agentPath.length === 1 ? { manager: this.fullControl, owner: link, keep: () => this.keepFullControl(node.id, agentPath, conversation) } : undefined);
    const partner = link?.partner;
    commands.msg = {
      run: (params, signal, callId, answer) => messageTool.validateBuildAndExecute(params as never, signal, callId || answer ? { callId: callId ?? '', ...(answer ? { answer } : {}) } : undefined),
      extras: this.msgExtras(node, conversation, role, link, ctx),
      toUser: messageTool.canMessageUser,
      organizes: !!messageTool.conversationActions?.organizes,
      ...(partner ? { answer: { to: partner.id, sent: () => void (partner.replied = true) } } : {}),
    };
    // Built last: its description lists the commands it has, sfa-msg included.
    tools.set(ToolNames.SHELL, new ShellTool(ctx));
    return tools;
  }

  /**
   * The plan-first rule for one run: until the thread's plan changes during
   * this run (plan set, update or none), only talking, reading and the plan
   * commands run. Undefined when the rule is off or there is no stored thread.
   */
  private planGate(conversation: ConversationService | undefined, role: 'main' | 'thread', link: RunLink): ((command: string) => string | undefined) | undefined {
    if (!this.requirePlan || !conversation?.file) return undefined;
    const db = conversation.database ?? this.conversation?.database;
    const thread = role === 'thread' ? link.partner?.thread : conversation.threadId;
    if (!db || !thread) return undefined;
    const plans = new PlanStore(db);
    const at = plans.view(thread);
    // An unfinished plan carries over: "continue" or a question on the side goes on with it, no new plan needed.
    if (at.plan && !planFinished(at.plan)) return undefined;
    const start = at.revision;
    return (command) => {
      if (plans.view(thread).revision > start) return undefined;
      const r = commandAllowedBeforePlan(command);
      return r.allowed ? undefined : r.reason;
    };
  }

  /** The thread's plan for the next request, so the agent always sees its goal and step. Nothing without a plan, or once its check is done. */
  private planNote(conversation: ConversationService | undefined, role: 'main' | 'thread', link: RunLink): string | undefined {
    if (!conversation?.file) return undefined;
    const db = conversation.database ?? this.conversation?.database;
    const thread = role === 'thread' ? link.partner?.thread : conversation.threadId;
    if (!db || !thread) return undefined;
    const view = new PlanStore(db).view(thread);
    if (!view.plan || view.plan.steps.at(-1)?.state === 'done') return undefined;
    return `<current_plan>\n${showPlan(view)}\n</current_plan>`;
  }

  /** Runs a scheduled task's script in the agent's container; returns what it printed (stdout). */
  async runScheduleScript(agentId: string, script: string, signal: AbortSignal = AbortSignal.timeout(DEFAULT_SHELL_TIMEOUT_MS)): Promise<string> {
    const node = this.tree.byId.get(agentId);
    if (!node) throw new Error(`No agent ${agentId}.`);
    const d = node.definition;
    const manager = containerManager();
    const name = await manager.prepare({ agentId, level: d.network ?? 'off', roots: this.projectFolders(agentId), hidden: this.hiddenPaths(), ...(d.container?.memoryMb ? { memoryMb: d.container.memoryMb } : {}), ...(d.container?.cpus ? { cpus: d.container.cpus } : {}) });
    const timeoutMs = (d.limits?.shellTimeoutSeconds ?? DEFAULT_SHELL_TIMEOUT_MS / 1000) * 1000;
    const r = await runShellCommand(script, { cwd: CONTAINER_WORKSPACES, env: gitIdentityEnv(), container: { cli: manager.cli, name }, timeoutMs, signal });
    if (r.exitCode !== 0) throw new Error(`the script failed (${r.timedOut ? 'timed out' : `exit ${r.exitCode ?? r.signal}`}): ${(r.stderr || r.stdout).trim().slice(-500)}`);
    return r.stdout;
  }

  /** plan, memory, usage, schedules and done for one agent's sfa-msg. */
  private msgExtras(node: AgentNode, conversation: ConversationService | undefined, role: 'main' | 'thread', link: RunLink, ctx: ToolContext): MsgExtras {
    const extras: MsgExtras = {};
    // Incognito (no file) neither reads nor writes memory, and keeps no plan.
    if (!conversation?.file) return extras;
    const db = conversation.database ?? this.conversation?.database;
    const thread = role === 'thread' ? link.partner?.thread : conversation.threadId;
    const plans = db && thread ? new PlanStore(db) : undefined;
    if (plans && thread) {
      const link = (ref: PlanFileRef | undefined): PlanSource | undefined => (ref ? keepPlanFile(plans, conversation, ref) : undefined);
      extras.plan = {
        show: () => plans.show(thread),
        set: (text, revision, file) => `Plan saved (revision ${plans.set(thread, text, revision, link(file)).revision}).\n${plans.show(thread)}`,
        update: (text, revision, file) => {
          let patch: { goal?: string; steps?: unknown };
          try {
            patch = JSON.parse(text) as typeof patch;
          } catch (error) {
            throw new Error(`The change is not valid JSON: ${getErrorMessage(error)}`);
          }
          return `Plan updated (revision ${plans.update(thread, patch, revision, link(file)).revision}).\n${plans.show(thread)}`;
        },
        file: (from) => planFileText(plans, thread, from),
        history: () =>
          plans
            .history(thread)
            .map((h) => `Replaced ${localStamp(Date.parse(h.replaced))}\n${showPlan({ thread, revision: h.revision, plan: h.plan })}`)
            .join('\n\n') || 'No earlier plans in this thread.',
        none: (reason) => `Noted: no plan or check needed (${reason.trim()}). Finish with sfa-msg done when the task is complete.`,
      };
      const none = extras.plan.none;
      extras.plan.none = (reason, abandon) => {
        plans.none(thread, reason, abandon);
        return none(reason);
      };
    }
    const memory = new AgentMemory(this.tree.dataDir, node.id);
    const snap = (m: { text: string; revision: number; bytes: number; capBytes: number }, verb: string) => `${verb} (revision ${m.revision}, ${m.bytes} of ${m.capBytes} bytes).`;
    extras.memory = {
      show: () => {
        const m = memory.show();
        return `Memory (revision ${m.revision}, ${m.bytes} of ${m.capBytes} bytes):\n${m.text.trim() || '(empty)'}`;
      },
      add: (text, revision) => snap(memory.add(text, revision), 'Added to memory'),
      edit: (oldText, newText, revision) => snap(memory.edit(oldText, newText, revision), 'Memory edited'),
      write: (text, revision) => snap(memory.write(text, revision), 'Memory written'),
    };
    extras.usage = async () => {
      const plan = this.usageFor?.(node.id);
      return usageReport({ agent: node.id, ...(plan ? { plan } : {}) });
    };
    const scheduler = this.scheduler;
    if (scheduler) {
      const line = (r: { id: string; cron: string; kind: string; body: string; paused: boolean; nextRun: number | null }) =>
        `${r.id}  ${r.cron}  ${r.kind}${r.paused ? ' (paused)' : ''}  next ${r.nextRun ? localStamp(r.nextRun) : 'never'}  ${r.body.split('\n')[0]!.slice(0, 80)}`;
      extras.schedules = {
        add: (cron, kind, body) => `Scheduled ${line(scheduler.add({ agent: node.id, cron, ...(kind === 'note' ? { note: body } : { script: body }) }))}`,
        remove: (id) => {
          scheduler.remove(id, node.id);
          return `Removed ${id}.`;
        },
        list: () => scheduler.list(node.id).map(line).join('\n') || 'No scheduled tasks.',
      };
    }
    extras.status = (agent, instance) => {
      const child = [...link.children.values()].find((c) => c.agent === agent && (instance === undefined || c.instance === instance));
      if (!child && !node.grants.has(agent)) return `You did not start "${agent}" and may not message it, so its status is not yours to read.`;
      const key = child?.thread ?? threadKey(node.id, agent, instance ?? 1);
      const state = this.threads.read(key);
      if (!state) return `${agent}: no thread ${key} yet (it has not been messaged).`;
      const running = child || this.threadStops.has(key);
      const tdb = db ?? this.conversation?.database;
      const plan = tdb ? new PlanStore(tdb).view(key) : undefined;
      const r = statusReport({ agent, state, ...(running ? { running: { since: state.records.at(-1)?.time ?? new Date().toISOString() } } : {}), ...(plan && plan.revision > 0 ? { plan } : {}) });
      const lines = [`${agent} (thread ${key}): ${r.state}${r.since ? ` since ${r.since}` : ''}`];
      lines.push(r.plan ? showPlan(r.plan) : 'Plan: none written.');
      if (r.steps.length) {
        lines.push('Latest steps:');
        for (const st of r.steps) lines.push(`  ${st.time.slice(11, 19)} ${st.status ?? ''} ${st.text.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
      if (r.section) lines.push(`Section: ${r.section.title}${r.section.summary ? ` — ${r.section.summary.slice(0, 400)}` : ''}`);
      return lines.join('\n');
    };
    const waits = this.waits;
    // In a thread with another agent the wait is kept as "thread:<key>:<partner>": it wakes the agent in that thread.
    const waitThread = role === 'thread' ? (link.partner ? `thread:${link.partner.thread}:${link.partner.id}` : undefined) : conversation.threadId;
    if (waits && waitThread) {
      const line = (w: { id: string; kind: string; target: string; firesAt: number | null; note: string }) => `${w.id}  ${describeWait(w as never)}${w.note ? `  ${w.note.split('\n')[0]!.slice(0, 80)}` : ''}`;
      extras.waits = {
        add: (spec, note, timeoutSeconds) => {
          const cap = node.definition.limits?.selfWakesPerDay;
          const wdb = db ?? this.conversation?.database;
          if (cap !== undefined && wdb && wdb.agentUsage(node.id, budgetDay()).selfWakes >= cap) throw new Error(`You may wake yourself ${cap} time(s) a day (limits.selfWakesPerDay) and have used them; wait for the person or another agent instead.`);
          const w = waits.add(node.id, waitThread, spec, note, timeoutSeconds);
          wdb?.addAgentUsage(node.id, budgetDay(), 0, 1);
          const hook = w.address ? ` Its address, shown only now: ${w.address} (one POST to it wakes you, and its body comes with the message; a service elsewhere reaches it only if SF Agents has a public address).` : '';
          return `Registered ${line(w)}.${hook} End your turn now; you wake when it fires (messages from the person still wake you sooner).`;
        },
        list: () => waits.list(node.id).map(line).join('\n') || 'No waits.',
        remove: (id) => {
          waits.remove(id, node.id);
          return `Removed ${id}.`;
        },
      };
    }
    extras.done = async (verify, signal) => {
      const view = plans && thread ? plans.view(thread) : undefined;
      if (verify !== undefined) {
        if (!view?.plan) return { ok: false, error: `done --verify needs a plan whose last step is the check. ${view?.none ? 'You said no plan was needed; write one with sfa-msg plan set to add a check.' : 'Write one with sfa-msg plan set.'}` };
        const check = plans!.checkCommand(thread!);
        if (!check) return { ok: false, error: 'The plan names no real check command. Put it on the last step with sfa-msg plan update (for example "command": "npm test"), then run sfa-msg done --verify.' };
        if (verify.trim() && verify.trim() !== check) return { ok: false, error: `Not run: done --verify runs only the plan's check, which is: ${check}\nRun sfa-msg done --verify without a command, or change the check with sfa-msg plan update first.` };
        verify = check;
        const manager = containerManager();
        const c = ctx.container;
        const name = await manager.prepare({ agentId: node.id, level: c.level, roots: [...c.roots], hidden: [...c.hidden], ...(c.memoryMb ? { memoryMb: c.memoryMb } : {}), ...(c.cpus ? { cpus: c.cpus } : {}) });
        const r = await runShellCommand(verify, { cwd: CONTAINER_WORKSPACES, env: gitIdentityEnv(), container: { cli: manager.cli, name }, timeoutMs: ctx.shellTimeoutMs, signal });
        const tail = `${r.stdout}${r.stderr}`.trim().split('\n').slice(-30).join('\n');
        if (r.exitCode !== 0) return { ok: false, error: `Not done: the check "${verify}" failed (${r.timedOut ? 'timed out' : `exit ${r.exitCode ?? r.signal}`}). Fix it and try again.\n${tail}` };
        const steps = view.plan.steps.map((s, i, all) => (i === all.length - 1 ? { ...s, state: 'done' as const } : s));
        plans!.update(thread!, { steps }, view.revision);
        return { ok: true, text: `Done: the check "${verify}" passed. End your turn now.\n${tail}` };
      }
      if (!view?.plan && !view?.none && plans) return { ok: false, error: 'Write a plan first (sfa-msg plan set), or say none is needed: sfa-msg plan none --reason "…".' };
      return { ok: true, text: 'Done. End your turn now.' };
    };
    return extras;
  }

  /**
   * The agent's MCP servers for `sfa-mcp`: the servers in mcp.json it was
   * granted. A server that does not start shows up in `sfa-mcp list` as
   * unavailable; a granted tool the server lacks is a warning.
   */
  private async mcpGrant(
    node: AgentNode,
    agentPath: readonly string[],
    emit: (event: RuntimeEvent) => void,
    conversation?: ConversationService,
    link?: RunLink,
    /** Where tools' own pages are kept as artifacts. */
    apps?: { conversation: ConversationService; run?: string },
  ): Promise<McpGrant | undefined> {
    const d = node.definition;
    const servers = new Map<string, McpServerGrant>();
    for (const [server, grantedTools] of mcpGrants(d)) {
      const cfg = this.tree.mcp.servers[server];
      if (!cfg) continue;
      if (cfg.network && !networkAtLeast(d.network, cfg.network)) {
        emit({ type: 'warning', agentPath, message: `MCP server "${server}" needs network level "${cfg.network}", but this agent has "${d.network}", so it is not available to this agent.` });
        continue;
      }
      servers.set(server, {
        ...(grantedTools ? { tools: grantedTools } : {}),
        trusted: cfg.trust === true,
        ...(cfg.callLimit !== undefined ? { callLimit: cfg.callLimit, used: { calls: 0 } } : {}),
      });
      if (!grantedTools?.size || !this.mcp.isStarted(server)) continue;
      try {
        const names = new Set((await this.mcp.getTools(server)).map((t) => t.name));
        for (const wanted of grantedTools) {
          if (!names.has(wanted)) emit({ type: 'warning', agentPath, message: `MCP server "${server}" does not expose granted tool "${wanted}" (or the server's includeTools/excludeTools filters it).` });
        }
      } catch {
        // sfa-mcp reports it when the agent uses the server
      }
    }
    if (!servers.size) return undefined;
    const sessionApprovals = this.approvalsFor(node.id, conversation);
    const context = { agentPath, autoApprove: d.tools?.autoApprove ?? [], sessionApprovals, approveAll: this.approveAll, ...(this.confirm ? { confirm: this.confirm } : {}) };
    const isPrivate = this.isPrivate(conversation);
    const askPerson = this.askPerson;
    const grant: McpGrant = {
      progress: (callId, text) => emit({ type: 'tool_progress', agentPath, callId, text }),
      ...(askPerson ? { ask: (question, signal) => askPerson({ agentPath, question }, signal) } : {}),
      manager: this.mcp,
      servers,
      approve: mcpApprover(servers, context),
      needsApproval: (server, tool) => mcpNeedsApproval(servers, context, server, tool),
      // Incognito leaves nothing on disk.
      ...(isPrivate ? {} : { saveFile: saveMcpFile }),
      ...(apps ? { showApp: (app, callId) => recordMcpApp(apps.conversation, { ...app, agent: node.id }, { ...(apps.run ? { run: apps.run } : {}), ...(callId ? { callId } : {}) }) } : {}),
    };
    if (link && canWake(link)) {
      // The card outlives the shell call and the turn; stopping the turn or ending incognito withdraws it.
      const signal = isPrivate ? AbortSignal.any([link.signal, this.privateEnd(conversation).signal]) : link.signal;
      const thread = link.partner ? { partner: link.partner.id, key: link.partner.thread } : undefined;
      const own = (server: string, tool: string, params: Record<string, unknown>): PendingMcpCall => ({ id: `c_${newRunId()}`, kind: 'mcp', agent: node.id, agentPath, server, tool, params, ...(thread ? { thread } : {}) });
      const how = { signal, keep: !isPrivate, tell: (text: string) => this.tellAgent(node.id, link, this.shortenEvent(node, text, isPrivate), conversation) };
      grant.later = {
        signal,
        defer: (server, tool, params) => this.deferCall(grant, own(server, tool, params), how),
        detach: (server, tool, params, result) => {
          const call: PendingMcpCall = { ...own(server, tool, params), running: true };
          if (how.keep) this.conversation?.database?.putPendingCall(call.id, call);
          this.tellLater(grant.manager, call, how, result, `${server} ${tool} finished. Its result:`);
          return (task) => {
            if (how.keep) this.conversation?.database?.putPendingCall(call.id, { ...call, task });
          };
        },
      };
    }
    return grant;
  }

  /** The access an MCP app has: its agent's, as it is now. */
  private async appAccess(agent: string, server: string, conversation?: ConversationService) {
    const node = this.tree.byId.get(agent);
    const grant = node ? await this.mcpGrant(node, [node.id], () => undefined, conversation) : undefined;
    const allowed = grant?.servers.get(server);
    if (!grant || !allowed) throw new Error(`${agent} may not use the MCP server "${server}" now.`);
    return { grant, allowed };
  }

  /** A tool call from an MCP app's page. `approved`: the person allowed this call. */
  async callFromApp(o: { agent: string; server: string; tool: string; params: Record<string, unknown>; approved: boolean; conversation?: ConversationService; signal: AbortSignal }) {
    const { grant, allowed } = await this.appAccess(o.agent, o.server, o.conversation);
    const tool = (await grant.manager.getTools(o.server)).find((t) => t.name === o.tool);
    if (!tool || tool.modelOnly || (allowed.tools && !allowed.tools.has(o.tool))) throw new Error(`"${o.tool}" is not available to this app.`);
    if (!o.approved && grant.needsApproval?.(o.server, o.tool)) return { needsApproval: true as const };
    const result = grant.manager.callTool(o.server, o.tool, o.params, o.signal);
    this.holdManager(grant.manager, result.catch(() => undefined));
    return { result: await result };
  }

  /** The server's resources, or one of them, for an MCP app's page. */
  async resourcesForApp(o: { agent: string; server: string; uri?: string; conversation?: ConversationService; signal: AbortSignal }) {
    const { grant } = await this.appAccess(o.agent, o.server, o.conversation);
    if (o.uri === undefined) return { resources: (await grant.manager.listResources(o.server, o.signal)).resources };
    return { contents: await grant.manager.readResource(o.server, o.uri, o.signal) };
  }

  private stopping = false;

  /** SF Agents is quitting: open approvals are neither answered nor forgotten, they come back at the next start. */
  beginShutdown(): void {
    this.stopping = true;
    for (const m of [this.mcp, ...this.retired]) m.keepTasksRunning();
  }

  private shortenEvent(node: AgentNode, text: string, inMemory = false): string {
    return shortenToolOutput(`mcp_${newRunId()}`, text, node.definition.limits?.maxToolOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS, inMemory);
  }

  /** Asks for a call's approval, runs it when allowed, and tells the agent. `keep`: stored until then, so it survives a restart. */
  private deferCall(grant: McpGrant, call: PendingMcpCall, o: { signal: AbortSignal; keep: boolean; tell(text: string): void }): void {
    const db = o.keep ? this.conversation?.database : undefined;
    db?.putPendingCall(call.id, call);
    const onTask = (task: string) => db?.putPendingCall(call.id, { ...call, running: true, task });
    const result = runApprovedCall({ ...grant, onTask }, call.server, call.tool, call.params, o.signal, () => db?.putPendingCall(call.id, { ...call, running: true }));
    this.tellLater(grant.manager, call, o, result, `The person allowed ${call.server} ${call.tool}. Its result:`);
  }

  /** Tells the agent the result of a call that outlived its shell command, then forgets the stored call. */
  private tellLater(manager: McpManager, call: PendingMcpCall, o: { signal: AbortSignal; keep: boolean; tell(text: string): void }, result: Promise<McpReply>, intro: string): void {
    this.holdManager(manager, result);
    result
      .then((r) => {
        if (this.stopping) return;
        if (!o.signal.aborted) o.tell(r.ok ? `${intro}\n${r.text}` : r.error);
        if (o.keep) this.conversation?.database?.deletePendingCall(call.id);
      })
      .catch((error) => this.log(`approval: ${call.server} ${call.tool} for ${call.agent}: ${getErrorMessage(error)}`));
  }

  /** Remembers that a full-control request is open; call the result once it is answered or withdrawn. */
  private keepFullControl(agent: string, agentPath: readonly string[], conversation: ConversationService | undefined): (() => void) | undefined {
    const db = this.isPrivate(conversation) ? undefined : this.conversation?.database;
    if (!db) return undefined;
    const call: PendingCall = { id: `c_${newRunId()}`, kind: 'full_control', agent, agentPath };
    db.putPendingCall(call.id, call);
    return () => {
      if (!this.stopping) db.deletePendingCall(call.id);
    };
  }

  /**
   * What waited for approval when SF Agents stopped: MCP calls are asked for
   * again. A call that was already running is never repeated, and full
   * control has to be requested anew; the agent is told so.
   */
  async resumePendingCalls(tell: (call: PendingCall, text: string) => void): Promise<void> {
    const db = this.conversation?.database;
    for (const call of (db?.pendingCalls() ?? []) as PendingCall[]) {
      const drop = (text: string) => {
        tell(call, text);
        db!.deletePendingCall(call.id);
      };
      const node = this.tree.byId.get(call.agent);
      if (!node) {
        this.log(`approval: ${call.agent} is not in the agents folder; its open request was dropped`);
        db!.deletePendingCall(call.id);
        continue;
      }
      if (call.kind === 'full_control') {
        drop('SF Agents restarted before the person answered your full-control request, so it was withdrawn. Request it again if you still need it.');
        continue;
      }
      const what = `${call.server} ${call.tool}`;
      if (call.running && !call.task) {
        drop(`SF Agents stopped while ${what} was running, so its result is unknown: it may or may not have taken effect. Check before you call it again.`);
        continue;
      }
      const grant = await this.mcpGrant(node, call.agentPath, () => undefined);
      const allowed = grant?.servers.get(call.server);
      if (!grant || !allowed || (allowed.tools && !allowed.tools.has(call.tool))) {
        drop(call.task ? `${what} was running when SF Agents stopped, and you no longer have that tool, so its result is unknown.` : `${what} was not run: you no longer have that tool.`);
        continue;
      }
      const how = { signal: new AbortController().signal, keep: true, tell: (text: string) => tell(call, this.shortenEvent(node, text)) };
      if (call.task) this.tellLater(grant.manager, call, how, resumeTask(grant, call.server, call.tool, call.task, how.signal), `${what} finished. Its result:`);
      else this.deferCall(grant, call, how);
    }
  }

  /** One agent's mounted folders; without an id, the union for the person's file/review UI. */
  projectFolders(agentId?: string): string[] {
    const folders = agentId === undefined
      ? [...new Set([...this.tree.byId.values()].flatMap((n) => n.definition.folders ?? []))]
      : this.tree.byId.get(agentId)?.definition.folders ?? [];
    return folders.filter((f) => {
      try {
        return fs.statSync(f).isDirectory();
      } catch {
        return false;
      }
    });
  }

  /**
   * What agents never see inside the project folders: SF Agents' own data
   * (the project's data folder with agents, prompts, mcp.json, .env and the
   * conversation, and the per-user folder). Secret files such as .env and
   * keys are hidden too, wherever they are (see findSecretFiles).
   */
  hiddenPaths(): string[] {
    return [...new Set([
      this.tree.dataDir,
      this.tree.agentsDir,
      this.tree.promptsDir,
      ...this.tree.secretFiles,
      ...this.tree.protectedFiles,
      ...(this.conversation?.dir ? [this.conversation.dir] : []),
      ...(this.conversation?.protectedPaths() ?? []),
      ...[...this.personConversations].flatMap((c) => [...(c.dir ? [c.dir] : []), ...c.protectedPaths()]),
      sfagentsHome(),
    ].map((p) => path.resolve(p)))];
  }

  /** The edit format for the model an agent replies with: apply_patch for GPT and Codex, search/replace for the rest. */
  private patchFormat(d: Readonly<AgentDefinition>): PatchFormat {
    try {
      const registry = new ProviderRegistry();
      const choice = providerChoices(d, registry)[0];
      const record = choice ? registry.find(choice.provider) : undefined;
      return patchFormatFor(choice?.model ?? d.model, record?.kind === 'openai' ? 'codex' : undefined);
    } catch {
      return patchFormatFor(d.model);
    }
  }

  private provider(definition: Readonly<AgentDefinition>): ModelProvider {
    return this.providerFactory(definition);
  }

  /** Runs one agent until it answers, fails, times out, runs out of turns or is cancelled. */
  /**
   * Takes newly loaded agents (their files or mcp.json changed). Runs in
   * progress keep their definitions, except network levels take effect on the
   * next request and revoke existing tunnels. The next turn uses all new
   * definitions. MCP servers restart only when mcp.json
   * changed, and the old connections close once no run uses them.
   */
  reload(tree: AgentTree): { mcpChanged: boolean } {
    const mcpChanged = JSON.stringify(tree.mcp.servers) !== JSON.stringify(this.tree.mcp.servers);
    for (const id of this.tree.byId.keys()) containerManager().setNetworkLevel(id, tree.byId.get(id)?.definition.network ?? 'off');
    this.tree = tree;
    this.secretEnvNames = credentialEnvNames([...tree.byId.values()].map((n) => n.definition));
    if (mcpChanged && this.ownsMcp) {
      this.retired.push(this.mcp);
      this.mcp = new McpManager(tree.mcp, { secretEnvNames: this.secretEnvNames, env: this.env, secrets: this.mcpSecrets });
      this.closeRetired();
    }
    return { mcpChanged };
  }

  /** Calls that outlive their turn, per manager: a replaced manager stays open for them. */
  private readonly heldManagers = new Map<McpManager, number>();

  private holdManager(manager: McpManager, until: Promise<unknown>): void {
    this.heldManagers.set(manager, (this.heldManagers.get(manager) ?? 0) + 1);
    const release = () => {
      const left = this.heldManagers.get(manager)! - 1;
      if (left) this.heldManagers.set(manager, left);
      else this.heldManagers.delete(manager);
      this.closeRetired();
    };
    until.then(release, release);
  }

  private closeRetired(): void {
    if (this.activeRuns > 0 || !this.retired.length) return;
    const old = this.retired.filter((m) => !this.heldManagers.has(m));
    this.retired = this.retired.filter((m) => this.heldManagers.has(m));
    for (const m of old) void m.dispose();
  }

  async run(params: RunParams): Promise<AgentRunResult> {
    this.activeRuns++;
    params.link ??= idleLink(params.node.id);
    try {
      return await this.runAgent(params);
    } finally {
      this.activeRuns--;
      if (params.link) this.fullControl.endRun(params.link);
      // Every task this agent touched gets a checkpoint commit, so the run can be undone and reviewed.
      if (this.git) await this.git.checkpointAgent(params.node.id, params.conversation && !params.conversation.file ? 'incognito' : params.task.replace(/\s+/g, ' ').slice(0, 72)).catch(() => undefined);
      this.closeRetired();
    }
  }

  private async runAgent(params: RunParams): Promise<AgentRunResult> {
    const { node, agentPath, messages, emit, recorder } = params;
    const record = (write: (r: RunRecorder) => void) => {
      if (!recorder) return;
      try {
        write(recorder);
      } catch (error) {
        throw new PersistenceFailure(getErrorMessage(error));
      }
    };
    const d = withModel(node.definition, params.modelChoice);
    const started = Date.now();
    const usage: TokenUsage = {};
    const activity: ToolActivity[] = [];
    let turns = 0;
    let lastText = '';

    // There is no time limit on a run: it ends when the agent is done or the person stops it.
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(params.signal.reason);
    params.signal.addEventListener('abort', onParentAbort, { once: true });
    if (params.signal.aborted) controller.abort(params.signal.reason);
    const signal = controller.signal;
    // Agents this run starts without waiting stop when it does.
    const children = new AbortController();
    signal.addEventListener('abort', () => children.abort(signal.reason), { once: true });
    const link: RunLink = params.link ?? { agent: node.id, mailbox: new Mailbox(), signal, children: new Map() };
    link.signal = children.signal;
    link.ended = false;
    link.said = undefined;
    if (recorder) link.recorder = recorder;
    if (params.waitForPerson) link.waitForPerson = params.waitForPerson;

    const finish = (status: AgentTerminateMode, error?: string): AgentRunResult => {
      this.log(`model: ${agentPath.join(' > ')} run ended (${status}${error ? `: ${error}` : ''}) after ${turns} turn(s), ${Math.round((Date.now() - started) / 1000)} s; ${usageText(usage)}`);
      this.fullControl.endRun(link);
      params.signal.removeEventListener('abort', onParentAbort);
      // Agents it started keep working when the run ends and their results wake the agent
      // (link.wake, a sleeping session); a cancelled run, or one nothing can wake, stops them.
      if (link.children.size && (!link.wake || status === AgentTerminateMode.CANCELLED)) {
        children.abort(new Error('The agent that started this one stopped.'));
        for (const c of [...link.children.values()]) this.stopThread(c.thread, params.conversation);
      }
      link.ended = true;
      // Mail that arrived after the last step wakes the agent rather than being lost.
      if (link.wake) for (const item of link.mailbox.take()) link.wake(item);
      let result: AgentRunResult = {
        agentId: node.id,
        status,
        // What the agent sent the person is the run's answer; its own text only when it sent nothing.
        text: link.said ?? lastText,
        ...(error ? { error } : {}),
        turns,
        toolCalls: activity,
        usage,
        durationMs: Date.now() - started,
      };
      if (recorder && startRecorded) {
        try {
          recorder.end(result);
        } catch (e) {
          const note = `The end of this run could not be recorded: ${getErrorMessage(e)}`;
          result = { ...result, status: AgentTerminateMode.ERROR, error: result.error ? `${result.error} ${note}` : note };
        }
      }
      emit({ type: 'agent_end', agentPath, result });
      return result;
    };
    let startRecorded = false;
    const storageStop = (e: PersistenceFailure) =>
      finish(AgentTerminateMode.ERROR, `Conversation storage failed: ${e.message}. Stopped before any further action.`);
    const stopReason = (): [AgentTerminateMode, string] => [AgentTerminateMode.CANCELLED, 'Cancelled.'];

    emit({ type: 'agent_start', agentPath, task: params.task });

    let provider: ModelProvider;
    let tools: Map<string, AnyDeclarativeTool>;
    try {
      provider = this.provider(d);
      tools = await this.buildTools(node, agentPath, emit, recorder, params.conversation, params.role ?? 'main', link);
    } catch (error) {
      const message = getErrorMessage(error);
      emit({ type: 'error', agentPath, message });
      return finish(AgentTerminateMode.ERROR, message);
    }

    try {
      record((r) => r.start(node));
      startRecorded = true;
    } catch (e) {
      if (e instanceof PersistenceFailure) return storageStop(e);
      throw e;
    }

    const activeNames = () => [...tools.keys()];
    const declarations = () => activeNames().map((name) => tools.get(name)!.schema);
    /** Builds the messages from what is stored, and the system prompt; nothing changes when it throws. */
    const applyContext = () => {
      const base = buildSystemPrompt(node, activeNames(), undefined, link, features(tools));
      const prepared = params.prepareContext?.(base + JSON.stringify(declarations()));
      let systemExtra = prepared?.systemExtra || undefined;
      if (params.conversation?.file && artifactAccess(node.definition, (params.role ?? 'main') === 'main' ? 0 : 1) !== 'none') {
        const index = artifactIndex(params.conversation);
        if (index) systemExtra = systemExtra ? `${systemExtra}\n\n${index}` : index;
      }
      // The agent's long-term memory goes right after the system prompt in every request.
      // Incognito (a conversation with no file, kept in memory) neither reads nor writes it.
      const memory = params.conversation?.file ? memoryBlock(this.tree.dataDir, node.id) : '';
      if (memory) systemExtra = systemExtra ? `${memory}\n\n${systemExtra}` : memory;
      const full = buildSystemPrompt(node, activeNames(), systemExtra, link, features(tools));
      const systemPrompt = params.stableSystem ? params.stableSystem({ base, full }) : full;
      if (prepared) messages.splice(0, messages.length, ...prepared.messages);
      if (messages[0]?.role === 'system') messages[0] = { role: 'system', content: systemPrompt };
      else messages.unshift({ role: 'system', content: systemPrompt });
      if (prepared?.report) emit({ type: 'context', agentPath, ...prepared.report });
    };
    try {
      applyContext();
    } catch (error) {
      const message = getErrorMessage(error);
      emit({ type: 'error', agentPath, message });
      return finish(AgentTerminateMode.ERROR, message);
    }
    const approvals = this.approvalsFor(node.id, params.conversation);
    /** Steps since the last message reached the run (or since the last boundary). */
    let quietSteps = 0;

    try {
    const recordTurn = record;
    // Messages the person sent meanwhile join the run before the next request.
    // So do messages from other agents (replies, questions, follow-ups).
    const takeInbox = (): boolean => {
      const arrived = params.inbox?.() ?? [];
      for (const item of link.mailbox.take()) {
        // A follow-up from the agent it answers wants an answer of its own.
        if (link.partner && item.from === link.partner.id) link.partner.replied = false;
        recordTurn(() => item.record?.());
        emit({ type: 'agent_message', agentPath, from: item.from, ...(item.thread ? { thread: item.thread } : {}), text: item.content });
        arrived.push({ role: 'user', content: item.content });
      }
      if (!arrived.length) return false;
      quietSteps = 0;
      messages.push(...arrived);
      return true;
    };
    // Added to the system prompt of every request of the run.
    const networkNote = () => `Network level now: ${this.tree.byId.get(node.id)?.definition.network ?? 'off'} (the current editor setting overrides earlier network descriptions).`;
    // Budgets (limits.tokensPerWake / tokensPerDay): counted per turn; at a limit the agent
    // is told once to wrap up and gets one more turn, then the run ends.
    const budgetDb = params.conversation?.database ?? this.conversation?.database;
    // Incognito runs are not listed one by one.
    const usageRun = this.isPrivate(params.conversation) ? undefined : (recorder?.runId ?? newRunId());
    const perWake = d.limits?.tokensPerWake;
    const perDay = d.limits?.tokensPerDay;
    let wrapUpSent = false;
    // Warnings the agent reads as a note on its next turn: context near its budget,
    // a 5-hour or weekly window past 80% or 95%, an API key's limit running low.
    const contextBudget = d.context?.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
    let contextLevel = 0;
    let keyWarned = false;
    // The size of the last request, for the usage line of the next one.
    let lastRequestTokens = 0;
    /** The short usage line every request carries: context, the account's windows or key, today's budget. */
    const usageLineNow = (): string | undefined => {
      const plan = this.usageFor?.(node.id);
      const parts = [
        lastRequestTokens ? usageLine({ context: { used: lastRequestTokens, budget: contextBudget, reserve: 0, categories: [] } }) : '',
        plan ? usageLine({ plan }) : (params.usageNote?.() ?? ''),
        perDay !== undefined && budgetDb ? `Budget today ${Math.round(budgetDb.agentUsage(node.id, budgetDay()).tokens / 1000)}k of ${Math.round(perDay / 1000)}k tokens` : '',
        perWake !== undefined ? `This wake ${Math.round(budgetTokens(usage) / 1000)}k of ${Math.round(perWake / 1000)}k tokens` : '',
      ].filter(Boolean);
      return parts.length ? parts.join(' · ') : undefined;
    };
    const usageWarnings = (requestTokens: number): string[] => {
      const out: string[] = [];
      const pct = Math.round((requestTokens / contextBudget) * 100);
      const level = pct >= 95 ? 95 : pct >= 80 ? 80 : 0;
      if (level > contextLevel) {
        contextLevel = level;
        out.push(`Context is at ${pct}% of your ${contextBudget}-token budget. Keep the plan current (sfa-msg plan update) so nothing is lost when older exchanges drop to section labels.`);
      }
      const plan = this.usageFor?.(node.id);
      if (plan) {
        for (const w of this.agentUsageWarnings.check(node.id, plan)) {
          const win = w.window === '5-hour' ? plan.fiveHour : plan.weekly;
          const reset = win?.resetsAt ? ` (resets ${localStamp(win.resetsAt)})` : '';
          out.push(`Your account's ${w.window} usage window is at ${w.percent}%${reset}. Save your state in the plan; wrap up${w.level >= 95 ? ' now' : ' soon'} or wait for the reset.`);
        }
        const c = plan.credits;
        if (!keyWarned && c?.limit !== undefined && c.remaining !== undefined && c.limit > 0 && c.remaining / c.limit <= 0.1) {
          keyWarned = true;
          out.push(`The API key's limit is nearly used: $${c.remaining.toFixed(2)} left of $${c.limit.toFixed(2)}. Save your state in the plan and wrap up.`);
        }
      }
      return out;
    };
    const countBudget = (spent?: TokenUsage): string | undefined => {
      const t = budgetTokens(spent);
      if (budgetDb && t > 0) {
        budgetDb.addAgentUsage(node.id, budgetDay(), t);
        if (usageRun) budgetDb.putRunUsage(usageRun, node.id, started, budgetTokens(usage), usage);
      }
      if (perWake !== undefined && budgetTokens(usage) >= perWake) return `this run used ${budgetTokens(usage)} of its ${perWake} tokens (limits.tokensPerWake)`;
      if (perDay !== undefined && budgetDb && budgetDb.agentUsage(node.id, budgetDay()).tokens >= perDay) return `today's ${perDay} tokens are used (limits.tokensPerDay; resets at midnight)`;
      return undefined;
    };
    if (perDay !== undefined && budgetDb && budgetDb.agentUsage(node.id, budgetDay()).tokens >= perDay) {
      const message = `${node.id} has used its ${perDay} tokens for today (limits.tokensPerDay); it can work again after midnight, or raise the limit in its agent file.`;
      emit({ type: 'warning', agentPath, message });
      return finish(AgentTerminateMode.ERROR, message);
    }
    // No turn limit: a run ends when the agent finishes, is stopped, or hits a budget.
    for (;;) {
      if (signal.aborted) return finish(...stopReason());
      takeInbox();
      turns++;
      let done: Extract<ModelStreamEvent, { type: 'done' }> | undefined;
      let turnText = '';
      const who = agentPath.join(' > ');
      const step = this.fullControl.holds(link) ? this.fullControl.context(link) : undefined;
      const baseMessages = withStepContext(messages, networkNote(), step);
      // The plan, time and usage go with this request only: never stored in the run's history,
      // and sent by the provider after what its prompt cache keeps.
      const usageNow = usageLineNow();
      const requestMessages = baseMessages;
      const note = [this.planNote(params.conversation, params.role ?? 'main', link), this.dateNote ? requestNote(usageNow) : usageNow].filter(Boolean).join('\n\n');
      // The step note stays in the run's history as sent: a message that
      // changed after it was sent would break the provider's prompt cache
      // from that message on, for every later request of the run.
      if (step && messages.length > 1) messages[messages.length - 1] = baseMessages[baseMessages.length - 1]!;
      const requestTools = declarations();
      const estimate = estimateRequestTokens(note ? [...requestMessages, { role: 'user', content: note }] : requestMessages, requestTools);
      const requestStarted = Date.now();
      lastRequestTokens = estimate;
      this.log(`model: ${who} turn ${turns}: request to ${provider.id} (${d.model || 'default model'}${(params.reasoning ?? d.reasoning) ? `, effort ${params.reasoning ?? d.reasoning}` : ''}): ${requestMessages.length} messages, ${requestTools.length} tools, about ${estimate} tokens by estimate`);
      try {
        for await (const event of provider.stream({
          model: d.model,
          messages: requestMessages,
          ...(note ? { note } : {}),
          tools: requestTools,
          reasoning: params.reasoning ?? d.reasoning,
          temperature: d.temperature,
          maxOutputTokens: d.maxOutputTokens,
          signal,
        })) {
          if (event.type === 'log') {
            this.log(`model: ${who}: ${event.text}`);
          } else if (event.type === 'text') {
            turnText += event.text;
            emit({ type: 'text', agentPath, text: event.text });
          } else if (event.type === 'reasoning') {
            emit({ type: 'reasoning', agentPath, text: event.text });
          } else if (event.type === 'notice') {
            emit({ type: 'warning', agentPath, message: event.text });
          } else {
            done = event;
          }
        }
      } catch (error) {
        // A failed request can still have used tokens (a limit hit mid-run).
        const spent = error instanceof ProviderError ? error.usage : undefined;
        if (spent) {
          addUsage(usage, spent);
          emit({ type: 'model_usage', agentPath, usage: spent, estimatedTokens: estimate });
          countBudget(spent);
        }
        this.log(`model: ${who} turn ${turns}: ${signal.aborted || isAbortError(error) ? 'stopped' : 'failed'} after ${Date.now() - requestStarted} ms: ${getErrorMessage(error)}${spent ? ` (used ${usageText(spent)})` : ''}`);
        if (signal.aborted || isAbortError(error)) return finish(...stopReason());
        const message = getErrorMessage(error);
        emit({ type: 'error', agentPath, message });
        if (turnText) lastText = turnText;
        return finish(AgentTerminateMode.ERROR, message);
      }
      if (!done) {
        const message = 'Model stream ended without a final message.';
        emit({ type: 'error', agentPath, message });
        return finish(AgentTerminateMode.ERROR, message);
      }
      addUsage(usage, done.usage);
      if (done.usage) emit({ type: 'model_usage', agentPath, usage: done.usage, estimatedTokens: estimate });
      const overBudget = countBudget(done.usage);
      const warnings = usageWarnings(done.usage?.promptTokens ?? estimate);
      this.log(`model: ${who} turn ${turns}: ${done.finishReason ?? 'done'} in ${Date.now() - requestStarted} ms, ${done.toolCalls.length ? `tool calls ${done.toolCalls.map((c) => c.name).join(', ')}` : 'no tool calls'}; ${usageText(done.usage)}; run so far ${usageText(usage)}`);
      const assistantMessage = done.message;
      const finishReason = done.finishReason;
      recordTurn((r) => r.assistant(assistantMessage, finishReason));
      messages.push(done.message);
      if (done.message.content) lastText = done.message.content;

      if (done.toolCalls.length === 0) {
        // A message that arrived while the model answered gets its own answer in this run.
        if (done.finishReason !== 'length' && takeInbox()) continue;
        if (done.finishReason === 'length') {
          return finish(AgentTerminateMode.GOAL, 'The model hit its output token limit; the answer may be incomplete.');
        }
        // Agents it started are still working: the turn waits for what they send, then goes on.
        // A session that can be woken (link.wake) ends its turn instead: their results wake it.
        if (link.children.size > 0 && !link.wake) {
          let arrived = false;
          while (link.children.size > 0 && !(arrived = takeInbox())) {
            try {
              await Promise.race([
                link.mailbox.changed(signal),
                ...(params.waitForPerson ? [params.waitForPerson(signal)] : []),
                // A reply already taken by a waiting call ends that agent's work without a message.
                ...[...link.children.values()].map((c) => settled(c.done)),
              ]);
            } catch {
              return finish(...stopReason());
            }
          }
          if (arrived || takeInbox()) continue;
        }
        // A message that arrived meanwhile gets its answer in this run too.
        if (takeInbox()) continue;
        return finish(AgentTerminateMode.GOAL);
      }

      const execContext = {
        agentId: node.id,
        agentPath,
        tools,
        autoApprove: d.tools?.autoApprove ?? [],
        sessionApprovals: approvals,
        approveAll: this.approveAll,
        confirm: this.confirm,
        toolTimeoutMs: (d.limits?.toolTimeoutSeconds ?? DEFAULT_TOOL_TIMEOUT_MS / 1000) * 1000,
        maxOutputChars: d.limits?.maxToolOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
        ...(params.conversation && !params.conversation.file ? { keepNothing: true } : {}),
        emit,
        beforeExecute: (callId: string, tool: string) => recordTurn((r) => r.toolStart(callId, tool)),
      };
      const pending: ParsedToolCall[] = [...done.toolCalls];
      // Images the calls show (sfa-view) follow all of this step's results.
      const shown: Array<{ callId: string; images: ShownImage[] }> = [];
      while (pending.length > 0) {
        if (signal.aborted) {
          // Keep the conversation valid: every tool call gets a response.
          for (const c of pending) {
            const cancelled = { role: 'tool' as const, tool_call_id: c.id, content: 'Cancelled before execution.' };
            recordTurn((r) => r.toolResult(cancelled, c.name, 'not_started'));
            messages.push(cancelled);
          }
          return finish(...stopReason());
        }
        // Calls run one at a time, in order.
        const call = pending.shift()!;
        const outcome = await executeToolCall(call, execContext, signal);
        recordTurn((r) => r.toolResult(outcome.message, call.name, outcome.status, outcome.images));
        messages.push(outcome.message);
        if (outcome.images?.length) shown.push({ callId: call.id, images: outcome.images.map((i) => ({ label: i.label ?? 'image', mime: i.mime, data: i.data })) });
        activity.push(outcome.activity);
      }
      if (shown.length) messages.push(toolImagesMessage(shown));
      if (warnings.length) {
        for (const w of warnings) emit({ type: 'warning', agentPath, message: w });
        messages.push({ role: 'user', content: `[usage warning] ${warnings.join(' ')}` });
      }
      if (overBudget) {
        if (wrapUpSent) {
          const message = `Stopped: ${overBudget}.`;
          emit({ type: 'warning', agentPath, message });
          return finish(AgentTerminateMode.GOAL, message);
        }
        wrapUpSent = true;
        emit({ type: 'warning', agentPath, message: `Budget reached (${overBudget}); the agent was told to wrap up.` });
        messages.push({ role: 'user', content: BUDGET_WRAP_UP.replace('{what}', overBudget) });
      }
      quietSteps++;
      // A long stretch without messages goes on in a new exchange, so older steps leave the context by the
      // same rules as older messages. Not in a step whose warning is only in this run's own messages.
      if (quietSteps >= BOUNDARY_STEPS && params.prepareContext && recorder?.boundary && !warnings.length && !overBudget && !signal.aborted) {
        quietSteps = 0;
        const mark = boundaryText(turns, params.task);
        recordTurn((r) => r.boundary?.(mark));
        try {
          applyContext();
          this.log(`model: ${who}: new exchange after ${turns} steps`);
        } catch (error) {
          messages.push({ role: 'user', content: mark });
          this.log(`model: ${who}: the context could not be rebuilt after ${turns} steps, so it goes on as it was: ${getErrorMessage(error)}`);
        }
      }
    }
    } catch (e) {
      if (e instanceof PersistenceFailure) return storageStop(e);
      throw e;
    }
  }

  /**
   * AgentMessenger: `from` writes to `to` in their thread. When `to` is
   * already working in that thread for `from`, the message joins its run
   * at its next step. Otherwise `to` starts answering with the thread as its
   * context: with `wait`, its reply (or the first message it sends `from`)
   * is returned; without, this returns at once and the reply arrives in the
   * writer's mailbox. The exchange is recorded in the thread's file, and the
   * thread is listed as an artifact of the main conversation the first time
   * it is used there.
   */
  /** Runs working in a thread now, by thread key: aborting one stops that agent's run (and the agents it started). */
  private readonly threadStops = new Map<string, AbortController>();

  /** Stops the run working in thread `key`; false when nothing runs there. */
  stopThread(key: string, conversation?: ConversationService): boolean {
    const stopper = this.stopsOf(conversation).get(key);
    if (!stopper) return false;
    stopper.abort(new Error('stopped from the agent tree'));
    return true;
  }

  /**
   * A wait registered in an agent-to-agent thread fired: `agent` works in its
   * thread `key` with `partner` again, as if the partner had written `text`.
   * With the partner's session link, the reply wakes the partner as usual.
   */
  wakeThreadAgent(agent: string, partner: string, key: string, text: string, partnerLink?: RunLink, conversation: ConversationService | undefined = this.conversation): void {
    const to = this.tree.byId.get(agent);
    const from = this.tree.byId.get(partner);
    if (!to || !from) return;
    const instance = Number(/--(\d+)$/.exec(key)?.[1] ?? 1);
    void this.messageAgent({
      from,
      fromPath: [partner],
      to,
      max: Math.max(instance, from.grants.get(agent) ?? 1),
      message: text,
      thread: instance,
      wait: false,
      signal: new AbortController().signal,
      emit: () => undefined,
      event: true,
      ...(conversation ? { conversation } : {}),
      ...(partnerLink ? { link: partnerLink } : {}),
    }).catch((error) => this.log(`wait: waking ${agent} in ${key} failed: ${getErrorMessage(error)}`));
  }

  /** A thread's records (the message tool's "thread" action). */
  openThread(key: string, conversation?: ConversationService): ConversationStore | undefined {
    return this.threadsOf(conversation).openExisting(key);
  }

  readThread(key: string, conversation?: ConversationService): ConversationState | undefined {
    return this.threadsOf(conversation).read(key);
  }

  async messageAgent(params: {
    from: AgentNode;
    fromPath: readonly string[];
    to: AgentNode;
    max: number;
    message: string;
    thread?: number;
    wait?: boolean;
    signal: AbortSignal;
    emit: (event: RuntimeEvent) => void;
    callId?: string;
    /** An event from SF Agents (a wait, an approval), not something the writer said: not recorded as sent by it. */
    event?: boolean;
    conversation?: ConversationService;
    link?: RunLink;
  }): Promise<MessageOutcome> {
    const { from, signal } = params;
    // The newest definition of the agent written to (its file may have changed since the writer started).
    const to = this.tree.byId.get(params.to.id);
    if (from.grants.get(params.to.id) === undefined || !to) {
      throw new Error(`"${from.id}" may not message "${params.to.id}"${to ? '' : ' (it is no longer in the agents folder)'}`);
    }
    const writer = params.link;
    const wait = params.wait !== false || !writer;
    const sent = (thread: string) => {
      if (params.event) return;
      const message: SentFields = { op: 'send', to: to.id, thread, text: params.message, ...(params.callId ? { callId: params.callId } : {}) };
      const id = writer?.recorder?.sent?.(message);
      params.emit({ type: 'sent', agentPath: params.fromPath, ...(id ? { id } : {}), message });
    };

    // Still working for this writer: the message joins its run.
    const running = writer ? [...writer.children.values()].filter((c) => c.agent === to.id) : [];
    let child = params.thread !== undefined ? running.find((c) => c.instance === params.thread) : undefined;
    // No thread given and every thread it may use is busy with its own work: the newest one.
    if (!child && params.thread === undefined && running.length >= params.max) child = running[running.length - 1];
    if (child && writer) {
      const content = mailText(from.id, child.instance, params.message);
      const c = child;
      deliverTo(c.link, { from: from.id, thread: c.thread, content, record: () => c.record(params.message) });
      sent(c.thread);
      if (!wait) return { kind: 'delivered', agent: to.id, thread: c.thread, instance: c.instance };
      return this.awaitChild(c, writer, signal);
    }

    const lease = await this.threadsOf(params.conversation).acquire(from.id, to.id, params.max, signal, params.thread);
    let started: ChildRun | undefined;
    try {
      const run = newRunId();
      const store = lease.store;
      // The thread the writer is itself working in (when another agent started it): the tree draws this thread under that one.
      const parentThread = writer?.partner?.thread;
      store.append({ kind: 'message', id: `m${store.state.nextSeq}`, run, role: 'user', agent: from.id, content: params.message, ...inCurrentSection(store.state), ...(parentThread ? { extra: { parentThread } } : {}) });
      params.conversation?.noteThread?.(lease.relPath, `${from.id} ↔ ${to.id}${lease.instance > 1 ? ` (${lease.instance})` : ''}`);
      sent(lease.key);
      const recorder = new ThreadRecorder(store, run, to.id, this.tree.configDir);
      const d = to.definition;
      const budget = d.context?.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
      const target = replayTarget(d);
      const prepareContext = (fixedText: string) => {
        const usable = Math.floor(budget * (1 - TURN_RESERVE)) - Math.ceil(fixedText.length / 4) - 200;
        const oldBudget = d.context?.oldMessagesPercent === undefined ? undefined : Math.floor(budget * d.context.oldMessagesPercent / 100);
        const { messages, omitted } = threadMessages(store.state, to.id, target, Math.max(1000, usable), oldBudget);
        return { messages, systemExtra: threadNote(to, from.id, omitted, store.state.sections.size ? buildIndex(store.state, 1000, true).text : undefined) };
      };
      // How the writer and this run reach each other while both work.
      const childLink: RunLink = {
        agent: to.id,
        mailbox: new Mailbox(),
        signal,
        children: new Map(),
        ...(writer ? { partner: { id: from.id, thread: lease.key, instance: lease.instance, link: writer } } : {}),
      };
      // The run stops with its writer, or on its own from the agent tree (stopThread).
      const stopper = new AbortController();
      const stops = this.stopsOf(params.conversation);
      stops.set(lease.key, stopper);
      const runSignal = AbortSignal.any([writer ? writer.signal : signal, stopper.signal]);
      const done = this.run({
        node: to,
        agentPath: [...params.fromPath, to.id],
        messages: [],
        task: params.message,
        signal: runSignal,
        emit: params.emit,
        recorder,
        conversation: params.conversation,
        prepareContext,
        role: 'thread',
        threadWith: from.id,
        link: childLink,
      });
      started = {
        agent: to.id,
        thread: lease.key,
        instance: lease.instance,
        link: childLink,
        record: (text) => store.append({ kind: 'message', id: `m${store.state.nextSeq}`, run, role: 'user', agent: from.id, content: text, ...inCurrentSection(store.state) }),
        done,
      };
      const c = started;
      if (writer) writer.children.set(lease.key, c);
      void done
        .then(
          async (result) => {
            if (!writer) return;
            // A writer waiting for this reply gets it as its call's result instead.
            await new Promise((resolve) => setImmediate(resolve));
            if (c.collected) return;
            // It answered with sfa-msg reply. Without one, its closing text goes back, so no work is lost.
            if (result.status === AgentTerminateMode.GOAL && childLink.partner?.replied) return;
            const status = result.status === AgentTerminateMode.GOAL ? 'replied' : `${result.status.toLowerCase()}${result.error ? `: ${result.error}` : ''}`;
            const content = mailText(to.id, c.instance, result.text || '(no reply text)', status);
            deliverTo(writer, { from: to.id, thread: c.thread, content, record: () => writer.recorder?.note?.(to.id, content) });
          },
          () => undefined,
        )
        .finally(() => {
          if (stops.get(c.thread) === stopper) stops.delete(c.thread);
          writer?.children.delete(c.thread);
          lease.release();
        });
      if (!wait) return { kind: 'started', agent: to.id, thread: lease.key, instance: lease.instance };
      return await this.awaitChild(c, writer, signal);
    } catch (error) {
      if (!started) lease.release();
      throw error;
    }
  }

  /** The child's final reply, or the first message it sends the writer meanwhile. */
  private async awaitChild(child: ChildRun, writer: RunLink | undefined, signal: AbortSignal): Promise<MessageOutcome> {
    if (!writer) return { kind: 'replied', result: await child.done, thread: child.thread, instance: child.instance };
    const inner = new AbortController();
    const onAbort = () => inner.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const first = await Promise.race([
        child.done.then((result) => ({ result })),
        writer.mailbox.next((m) => m.from === child.agent && m.thread === child.thread, inner.signal).then((mail) => ({ mail })),
      ]);
      if ('result' in first) {
        child.collected = true;
        return { kind: 'replied', result: first.result, thread: child.thread, instance: child.instance };
      }
      return { kind: 'message', agent: child.agent, thread: child.thread, instance: child.instance, message: first.mail.content };
    } finally {
      signal.removeEventListener('abort', onAbort);
      inner.abort();
    }
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  async dispose(): Promise<void> {
    this.fullControl.stop('runtime closed');
    this.ui.stop();
    if (this.disposed) return;
    this.disposed = true;
    this.threads.close();
    for (const t of this.privateThreads.values()) t.close();
    await Promise.all([this.mcp.dispose(), ...this.retired.map((m) => m.dispose())]);
  }
}

/** A message for the replying agent (the person's, or a note SF Agents writes for them). */
export interface InboxItem {
  content: string;
  attachments?: AttachmentRef[];
  replyTo?: string;
  event?: 'reaction' | 'resume' | 'schedule' | 'agent';
  /** Sent from a GenUI view. */
  from?: ViewSource;
}

export interface SendOptions {
  signal?: AbortSignal;
  attachments?: AttachmentRef[];
  replyTo?: string;
  /** The input is a note SF Agents wrote (a reaction), not the person's typing. */
  event?: 'reaction' | 'resume' | 'schedule' | 'agent';
  /** The input was sent from a GenUI view. */
  from?: ViewSource;
  /** Messages that arrived since; the model takes them between its steps. */
  inbox?: () => InboxItem[];
  /** Resolves when the person's next message is waiting in the inbox (so the agent can wait for an answer). */
  waitForInput?: (signal: AbortSignal) => Promise<void>;
  /** Called when a message from the inbox is recorded (the model is about to read it). */
  onInput?: (record: MessageRecord) => void;
  /** Extra system text for this run (read receipts), read when the context is built. */
  note?: () => string | undefined;
}

/** A context breakdown with its token figures scaled to the provider's own counts. */
function scaleBreakdown(b: ContextBreakdown, ratio: number): ContextBreakdown {
  const t = (n: number) => Math.round(n * ratio);
  const used = t(b.used);
  return {
    ...b,
    used,
    free: Math.max(0, b.budget - b.reserve - used),
    categories: b.categories.map((c) => ({ ...c, tokens: t(c.tokens), ...(c.items ? { items: c.items.map((i) => ({ ...i, tokens: t(i.tokens) })) } : {}) })),
  };
}

/**
 * A conversation with the root agent, backed by a ConversationService
 * (persistent or in-memory). Each turn's provider context is rebuilt from
 * stored history rather than kept in a growing in-memory array.
 */
/** A system prompt kept between requests, and what its section and artifact indexes show. */
interface SystemEpoch {
  key: string;
  parts: Record<'base' | 'floor' | 'stub' | 'reset', string>;
  prompt: string;
  sections: Map<string, string>;
  artifacts: Set<string>;
}

/** An agent's definition replying with one of its models: that entry's model and accounts. */
export function withModel(definition: Readonly<AgentDefinition>, choice: ModelChoice | undefined): Readonly<AgentDefinition> {
  if (!choice || !choice.providers.length) return definition;
  return { ...definition, provider: choice.providers[0]!.provider, providers: choice.providers, model: choice.model };
}

export class AgentSession {
  private busy = false;
  private lastMessages: ChatMessage[] = [];
  /** Reasoning effort chosen for this session (overrides the root agent's setting). */
  reasoning: ReasoningEffort | undefined;
  /** The one-line usage text added to each request of the root agent (never stored in its history). */
  usageNote: (() => string | undefined) | undefined;
  /**
   * The model chosen for this session, one of the agent's "models" (by its
   * model id and first provider). Ignored when the agent no longer lists it.
   */
  model: { provider: string; model: string } | undefined;
  /** The agent's models entry this session replies with (undefined: the default). */
  modelChoice(): ModelChoice | undefined {
    const want = this.model;
    if (!want) return undefined;
    return this.node.definition.models.find((m) => m.model === want.model && m.providers[0]?.provider.toLowerCase() === want.provider.toLowerCase());
  }
  /** The root agent's most recent model request, as the provider reported it. */
  lastRequest: { usage: TokenUsage; at: number; estimatedTokens?: number } | undefined;
  /** Provider-reported input tokens per estimated token, from recent requests (calibrates the context figures), for one agent and model. */
  tokenRatio: { key: string; value: number } | undefined;
  /** What the current or last run of this session used, all requests together. */
  runUsage: { usage: TokenUsage; started: number; requests: number } | undefined;

  private agentId: string;
  /** Where the working context starts (older exchanges are dropped in batches, see buildWorkingContext). */
  private contextFloor: number | undefined;
  /** Where stubbed tool output ends, and what came before the messages when it was set. */
  private contextStub: { seq: number | undefined; fixed: string } | undefined;
  /**
   * The system prompt reused while its parts stay the same (see
   * RunParams.stableSystem), with the sections and artifacts its index shows
   * (later changes go to the model as notes on new messages instead).
   */
  private systemEpoch: SystemEpoch | undefined;

  /**
   * Wakes the agent with mail that arrives after its turn ended (a result of
   * an agent it started, a message from one). Set by the web app; without
   * it, a turn waits for the agents it started before it ends.
   */
  onWake: ((item: MailItem) => void) | undefined;
  /** The session's run link, kept across turns: agents started in one turn reach the agent in the next. */
  private readonly link: RunLink;
  /** The run link other agents reach this session's agent through (across turns). */
  get runLink(): RunLink {
    return this.link;
  }

  constructor(
    private readonly runtime: AgentRuntime,
    node: AgentNode,
    readonly conversation: ConversationService,
  ) {
    this.agentId = node.id;
    // Asleep until its first run: mail that comes before it (after a restart, say) wakes the agent.
    this.link = { agent: node.id, mailbox: new Mailbox(), signal: new AbortController().signal, children: new Map(), ended: true };
    Object.defineProperty(this.link, 'wake', { get: () => (this.onWake ? (item: MailItem) => this.onWake!(item) : undefined), enumerable: true });
  }

  /**
   * The agent replying in the conversation (any of the project's agents; see
   * setAgent), in its newest definition. If its file was removed, the
   * project's default agent takes over.
   */
  get node(): AgentNode {
    return this.runtime.tree.byId.get(this.agentId) ?? this.runtime.tree.root;
  }

  /**
   * Hands the conversation to another agent: later turns are its, with the
   * same history. Not while a turn is running.
   */
  setAgent(name: string): AgentNode {
    const node = this.runtime.tree.byId.get(name);
    if (!node) throw new Error(`no agent named "${name}"`);
    if (this.busy && node.id !== this.node.id) throw new Error('Cannot change the agent while a turn is running');
    this.agentId = node.id;
    return node;
  }

  /** The provider messages of the most recent turn (for inspection and tests). */
  get messages(): ChatMessage[] {
    return this.lastMessages;
  }

  get running(): boolean {
    return this.busy;
  }

  /**
   * What the next request would carry, split by part (system prompt, tool
   * families per tool, section index and notes, messages), against the
   * working-context budget. MCP servers the agent uses are connected if they
   * are not already.
   */
  /** Records one root request's usage: the last request, the run's total, and how estimates compare with real counts. */
  private noteUsage(usage: TokenUsage, estimated?: number): void {
    const at = Date.now();
    this.lastRequest = { usage, at, ...(estimated ? { estimatedTokens: estimated } : {}) };
    if (this.runUsage) {
      addTokenUsage(this.runUsage.usage, usage);
      this.runUsage.requests++;
    }
    const real = usage.promptTokens;
    if (estimated && estimated > 500 && real && real > 0) {
      const ratio = Math.min(4, Math.max(0.25, real / estimated));
      const key = this.ratioKey();
      // Smoothed, so one odd request does not swing the figures.
      this.tokenRatio = this.tokenRatio?.key === key ? { key, value: this.tokenRatio.value * 0.5 + ratio * 0.5 } : { key, value: ratio };
    }
  }

  private ratioKey(): string {
    return `${this.node.id}\u0000${this.node.definition.model}`;
  }

  async contextUsage(): Promise<ContextBreakdown & { lastRequest?: { usage: TokenUsage; at: number; estimatedTokens?: number }; run?: { usage: TokenUsage; started: number; requests: number; running: boolean }; calibration?: number }> {
    const definition = this.node.definition;
    const conversation = this.conversation;
    const tools = await this.runtime.buildTools(this.node, [this.node.id], () => undefined, undefined, conversation);
    const list: ContextTool[] = [...tools.entries()].map(([name, tool]) => ({
      name,
      group: name === ToolNames.MESSAGE ? 'agents' : (Object.values(ToolNames) as string[]).includes(name) ? 'builtin' : 'conversation',
      schema: tool.schema,
    }));
    // SF Agents' commands are part of the shell tool; listed so they can be found.
    const shell = tools.get(ToolNames.SHELL);
    if (shell instanceof ShellTool) {
      for (const name of shell.commandNames) list.push({ name, group: 'builtin', partOf: ToolNames.SHELL, schema: hostCommandSchema(name) });
      // MCP tools are reached through sfa-mcp: listed by server, costing nothing until used.
      for (const [server, granted] of mcpGrants(definition)) {
        if (!this.runtime.tree.mcp.servers[server]) continue;
        let tools: McpToolInfo[] = [];
        try {
          tools = await this.runtime.mcp.getTools(server);
        } catch {
          continue;
        }
        for (const t of tools) if (!granted || granted.has(t.name)) list.push({ name: `${server}.${t.name}`, group: 'mcp', server, partOf: ToolNames.SHELL, schema: { name: t.name, description: t.description, parameters: t.inputSchema } });
      }
    }
    const retrievable = conversation.file !== undefined && conversationAccess(definition, 0) !== 'none';
    const index = conversation.file && artifactAccess(definition, 0) !== 'none' ? artifactIndex(conversation) : undefined;
    const breakdown = contextBreakdown(conversation.state, replayTarget(definition), definition.context ?? {}, buildSystemPrompt(this.node, [...tools.keys()], undefined, undefined, features(tools)), list, {
      retrievable,
      resolveAttachment: (ref) => conversation.readAttachment(ref),
      ...(index ? { extraSystem: index } : {}),
    });
    // The estimates (characters / 4) scaled by how the provider actually counted recent requests.
    const ratio = this.tokenRatio?.key === this.ratioKey() ? this.tokenRatio.value : undefined;
    const scaled = ratio ? scaleBreakdown(breakdown, ratio) : breakdown;
    return {
      ...scaled,
      ...(ratio ? { calibration: Math.round(ratio * 1000) / 1000 } : {}),
      ...(this.lastRequest ? { lastRequest: this.lastRequest } : {}),
      ...(this.runUsage ? { run: { ...this.runUsage, running: this.busy } } : {}),
    };
  }

  /** The main thread's context bookkeeping, set aside while a "fresh" mode is on. */
  private modeSaved: { floor: number | undefined; stub: { seq: number | undefined; fixed: string } | undefined; epoch: SystemEpoch | undefined } | undefined;

  /** The sections and artifacts a section/artifact index written now would show. */
  private structure(): { sections: Map<string, string>; artifacts: Set<string> } {
    const state = this.conversation.state;
    return {
      sections: new Map(sectionEntries(state).map((e) => [e.id, e.title])),
      artifacts: new Set([...state.artifactViews.values()].filter((v) => v.type !== 'agent_transcript').map((v) => v.id)),
    };
  }

  /**
   * Sections and artifacts added, renamed or removed since the system prompt's
   * index was written, as a note for the next message. Rewriting the system
   * prompt for them would make the provider reread the whole context.
   */
  private indexUpdate(): string {
    const epoch = this.systemEpoch;
    const state = this.conversation.state;
    if (!epoch || state.activeMode?.mode === 'fresh') return '';
    const now = this.structure();
    const changed = [...now.sections].filter(([id, title]) => epoch.sections.get(id) !== title).map(([id, title]) => `[${id}] ${title}`);
    const removed = [...epoch.sections.keys()].filter((id) => !now.sections.has(id)).map((id) => `[${id}]`);
    const added = [...now.artifacts].filter((id) => !epoch.artifacts.has(id)).map((id) => describeArtifact(state.artifactViews.get(id)!));
    epoch.sections = now.sections;
    epoch.artifacts = now.artifacts;
    const lines = [
      changed.length ? `Sections added or renamed: ${changed.join('; ')}` : '',
      removed.length ? `Sections removed or merged away: ${removed.join(', ')}` : '',
      added.length ? `Artifacts added: ${added.join('; ')}` : '',
    ].filter(Boolean);
    return lines.length ? `<index_update>\nSince the indexes in the system prompt were written:\n${lines.join('\n')}\n</index_update>` : '';
  }

  /** Starts a temporary mode (see ConversationService.startMode). Returns its id. */
  startMode(mode: 'aside' | 'fresh'): string {
    if (this.busy) throw new Error('Cannot change modes while a turn is running');
    const id = this.conversation.startMode(mode);
    // An aside builds on the thread's context as it is (the provider's cache keeps serving it); a fresh one starts empty.
    if (mode === 'fresh') {
      this.modeSaved = { floor: this.contextFloor, stub: this.contextStub, epoch: this.systemEpoch };
      this.contextFloor = undefined;
      this.contextStub = undefined;
      this.systemEpoch = undefined;
    }
    return id;
  }

  /** Ends the temporary mode; the thread's context is as it was before it. */
  endMode(resolution: 'keep' | 'discard' | 'merge' | 'summary', summary?: string): void {
    if (this.busy) throw new Error('Cannot change modes while a turn is running');
    this.conversation.endMode(resolution, summary);
    if (this.modeSaved) {
      this.contextFloor = this.modeSaved.floor;
      this.contextStub = this.modeSaved.stub;
      this.systemEpoch = this.modeSaved.epoch;
      this.modeSaved = undefined;
    }
  }

  /** /clear: later turns start from a fresh working context; history is kept. */
  resetContext(): void {
    if (this.busy) throw new Error('Cannot reset the context while a turn is running');
    this.conversation.resetContext();
    this.contextFloor = undefined;
    this.contextStub = undefined;
    this.systemEpoch = undefined;
  }

  /**
   * Sends one user message. The message is stored before the model request
   * starts. Yields events as they happen and returns the structured result
   * of the root agent's turn.
   */
  async *send(input: string, options: SendOptions = {}): AsyncGenerator<RuntimeEvent, AgentRunResult> {
    if (this.busy) throw new Error('A turn is already running in this session');
    this.busy = true;
    try {
      // One definition for the whole turn, even if the agent's file changes meanwhile.
      const node = this.node;
      const recorder = this.conversation.beginRootRun(node);
      this.runUsage = { usage: {}, started: Date.now(), requests: 0 };
      // Read receipts and the like are stored with the message they came with,
      // so later replies show that message exactly as the model first saw it.
      const st = this.conversation.state;
      // A summary that is due is asked for here, so the agent writes it with its reply rather than after a refusal.
      const due = st.currentSection && !st.activeMode && conversationAccess(node.definition, 0) === 'organize' && summaryDue(st, false) ? `\nThe summary of ${st.currentSection} is due: include "section_summary" in your next message to the person.` : '';
      const note = [options.note?.(), st.currentSection && !st.activeMode ? `<current_section>${st.currentSection}${due}</current_section>` : '', this.indexUpdate()].filter(Boolean).join('\n') || undefined;
      recorder.user(input, options.attachments, options.replyTo, options.event, options.from, note);
      const messages: ChatMessage[] = [];
      this.lastMessages = messages;
      const definition = node.definition;
      const conversation = this.conversation;
      const retrievable = conversation.file !== undefined && conversationAccess(definition, 0) !== 'none';
      const prepareContext = (fixedText: string) => {
        const state = conversation.state;
        // Whatever sits before the messages: when it changes, the provider rereads everything anyway.
        // (New sections and artifacts do not count: they reach the model as notes, see indexUpdate.)
        const fixed = [fixedText, state.lastResetSeq].join('\u0000');
        const prepared = buildWorkingContext(state, replayTarget(definition), definition.context ?? {}, fixedText, {
          retrievable,
          resolveAttachment: (ref) => conversation.readAttachment(ref),
          ...(this.contextFloor !== undefined ? { floorSeq: this.contextFloor } : {}),
          ...(this.contextStub?.seq !== undefined ? { stubBefore: this.contextStub.seq } : {}),
          rebuild: this.contextStub !== undefined && this.contextStub.fixed !== fixed,
        });
        this.contextFloor = prepared.floorSeq;
        this.contextStub = { seq: prepared.stubBefore, fixed };
        return prepared;
      };
      const stableSystem = ({ base, full }: { base: string; full: string }): string => {
        const state = conversation.state;
        const parts = { base, floor: String(this.contextFloor ?? ''), stub: String(this.contextStub?.seq ?? ''), reset: String(state.lastResetSeq) };
        const key = Object.values(parts).join('\u0000');
        const old = this.systemEpoch;
        if (old?.key === key) return old.prompt;
        // Every new system prompt makes the provider reread (and cache) the whole context: say why, for the logs.
        const why = !old ? 'first request of this session' : (Object.keys(parts) as Array<keyof typeof parts>).filter((k) => old.parts[k] !== parts[k]).map((k) => ({ base: 'base prompt or tools changed', floor: 'older messages dropped', stub: 'old tool output stubbed', reset: 'context reset' })[k]).join(', ');
        this.runtime.log(`model: ${node.id}: new system prompt (${why}); the provider rereads the whole context once`);
        this.systemEpoch = { key, parts, prompt: full, ...this.structure() };
        return full;
      };
      // Messages sent while the run works: recorded when the model takes them, then shown to it.
      const inbox = options.inbox
        ? () =>
            options.inbox!().flatMap((item) => {
              const id = recorder.user(item.content, item.attachments, item.replyTo, item.event, item.from);
              const record = id ? conversation.state.messages.find((m) => m.id === id) : undefined;
              if (!record) return [];
              options.onInput?.(record);
              return toChatMessages(conversation.state, replayTarget(definition), 0, [record], (ref) => conversation.readAttachment(ref));
            })
        : undefined;
      const queue: RuntimeEvent[] = [];
      let wake: (() => void) | undefined;
      const emit = (event: RuntimeEvent) => {
        if (event.type === 'model_usage' && event.agentPath.length === 1) this.noteUsage(event.usage, event.estimatedTokens);
        queue.push(event);
        wake?.();
      };
      let result: AgentRunResult | undefined;
      let failure: unknown;
      const running = this.runtime
        .run({
          node,
          agentPath: [node.id],
          messages,
          task: input,
          signal: options.signal ?? new AbortController().signal,
          emit,
          recorder,
          conversation: this.conversation,
          prepareContext,
          stableSystem,
          role: 'main',
          link: this.link,
          ...(this.usageNote ? { usageNote: this.usageNote } : {}),
          ...(inbox ? { inbox } : {}),
          ...(inbox && options.waitForInput ? { waitForPerson: options.waitForInput } : {}),
          ...(this.reasoning ? { reasoning: this.reasoning } : {}),
          ...(this.modelChoice() ? { modelChoice: this.modelChoice() } : {}),
        })
        .then(
          (r) => {
            result = r;
          },
          (e) => {
            failure = e;
          },
        )
        .finally(() => wake?.());
      while (true) {
        while (queue.length > 0) yield queue.shift()!;
        if (result || failure) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (queue.length > 0 || result || failure) resolve();
        });
        wake = undefined;
      }
      await running;
      while (queue.length > 0) yield queue.shift()!;
      if (failure) throw failure;
      return result!;
    } finally {
      this.busy = false;
    }
  }

  /** Runs one message to completion, forwarding events to `onEvent`. */
  async run(
    input: string,
    options: { signal?: AbortSignal; attachments?: AttachmentRef[]; onEvent?: (event: RuntimeEvent) => void } = {},
  ): Promise<AgentRunResult> {
    const it = this.send(input, { signal: options.signal, attachments: options.attachments });
    while (true) {
      const next = await it.next();
      if (next.done) return next.value;
      options.onEvent?.(next.value);
    }
  }
}

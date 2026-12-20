/**
 * The status of one agent (Plan.md, "Parents can see their children's status"):
 * its state and since when, its plan, its latest steps and the current
 * section's summary. Built from data the server already has; the states
 * `sleeping` and `waiting` are not produced yet (no sleep or wait data exists),
 * so they are reported as not available.
 */

import type { ConversationState } from './state.js';
import { sectionEntries } from './sections.js';
import type { PlanView } from './plans.js';

export type AgentStateKind = 'working' | 'idle' | 'sleeping' | 'waiting';

export interface StatusStep {
  tool: string;
  text: string;
  status?: string;
  time: string;
}

export interface StatusReport {
  agent: string;
  state: AgentStateKind;
  /** When the current state began (ISO time), if known. */
  since?: string;
  /** Sleeping and waiting are not available yet: the reason, when they are reported. */
  unavailable?: string;
  plan?: PlanView;
  steps: StatusStep[];
  section?: { title: string; summary?: string };
}

export interface StatusInput {
  agent: string;
  /** The agent has a reply running now, and since when. */
  running?: { since: string };
  state: ConversationState;
  plan?: PlanView;
  /** How many latest steps to include. */
  steps?: number;
}

export function statusReport(input: StatusInput): StatusReport {
  const limit = input.steps ?? 5;
  const steps: StatusStep[] = [];
  for (let i = input.state.records.length - 1; i >= 0 && steps.length < limit; i--) {
    const r = input.state.records[i]!;
    if (r.kind !== 'message' || r.role !== 'tool') continue;
    steps.unshift({ tool: r.callId ?? '', text: r.content.slice(0, 200), ...(r.status ? { status: r.status } : {}), time: r.time });
  }
  const report: StatusReport = {
    agent: input.agent,
    state: input.running ? 'working' : 'idle',
    ...(input.running ? { since: input.running.since } : {}),
    steps,
    unavailable: 'sleeping and waiting states are not available yet',
  };
  if (input.plan) report.plan = input.plan;
  const last = [...input.state.messages].reverse().find((m) => m.role === 'assistant' || m.role === 'user');
  if (last) {
    const s = sectionEntries(input.state).at(-1);
    if (s) report.section = { title: s.title, ...(s.summary ? { summary: s.summary } : {}) };
  }
  return report;
}

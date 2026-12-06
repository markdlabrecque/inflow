// Run state. This is what state.json holds: the one record of a run. Pure data, no engine calls.
import type { Config } from '../../cli/src/config-types.ts';

export type TicketStatus = 'waiting' | 'active' | 'escalated' | 'blocked' | 'merging' | 'merged' | 'dropped';

/** What a ticket is doing right now. `launched` flips when the executor has started the work. */
export type Step =
  | { kind: 'starting'; launched: boolean }
  | { kind: 'agent'; stage: string; visit: number; launched: boolean; agentId: string | null; nudged: boolean; startedAt: number | null }
  | { kind: 'gates'; stage: string; visit: number; launched: boolean; startedAt: number | null }
  | { kind: 'resolve'; visit: number; launched: boolean; agentId: string | null; nudged: boolean; startedAt: number | null }
  | { kind: 'merge'; launched: boolean }
  | { kind: 'finishing'; launched: boolean }
  /** Removing the worktree and label of a dropped ticket. `started` says whether it got that far. */
  | { kind: 'dropping'; launched: boolean; started: boolean };

/** A decision on an escalated or blocked ticket. */
export type Decision =
  | { kind: 'retry'; guidance?: string }
  | { kind: 'goto'; stage: string; guidance?: string }
  | { kind: 'block'; reason?: string }
  | { kind: 'drop'; dependents?: 'drop' | 'detach'; reason?: string }
  | { kind: 'ask_user'; question?: string };

export type HistoryEntry = {
  at: number;
  /** Who caused it: the engine (scheduler), an agent, a gate run, the merge, or a person or the main conversation. */
  source: 'scheduler' | 'agent' | 'gates' | 'merge' | 'pane' | 'command' | 'main';
  event: string;
  stage?: string;
  detail?: string;
};

export type Ticket = {
  iid: string;
  ref: string;
  title: string;
  url: string;
  /** iids of batch tickets this one waits for. */
  dependsOn: string[];
  status: TicketStatus;
  /** The stage the ticket is in, or the built-in "merge" / "resolve_conflicts". */
  stage: string | null;
  step: Step | null;
  visits: Record<string, number>;
  /** A file the next stage should read first: a failed gate log or a summary that sent the ticket back. */
  lastFailure: string | null;
  /** Text from a person or the main conversation, added to the next agent prompt once. */
  guidance: string | null;
  escalation: { reason: string; stage: string | null; at: number } | null;
  lastSummary: string | null;
  mergeCommit: string | null;
  /** The last decision on an escalation, and who made it. Optional: runs saved before milestone 3 lack it. */
  resolution?: { by: HistoryEntry['source']; decision: Decision['kind']; at: number } | null;
  /** Who dropped the ticket and why. */
  dropped?: { by: HistoryEntry['source']; reason: string; at: number } | null;
  warnings: string[];
  /** Label writes that failed after their retries, for /inflow sync-labels. Optional: older runs lack it. */
  labelFailures?: Array<'start' | 'merged' | 'dropped'>;
  history: HistoryEntry[];
};

export type Report = { outcome: string; summary: string; file: string };

export type RunState = {
  version: 1;
  runId: string;
  /** running: work continues. paused: loaded after a restart or reload, waiting for /inflow resume. */
  status: 'running' | 'paused' | 'complete';
  integration: { root: string; branch: string; startHead: string; lastMergeHead: string | null };
  /** The validated config at start. Routing never reads the YAML again during a run. */
  config: Config;
  /** Ticket iids in command-line order. */
  order: string[];
  tickets: Record<string, Ticket>;
  /** iids waiting to merge, oldest first. The head is the one merging when its step is launched. */
  mergeQueue: string[];
  /** Reports from the report tool, by agent id, until the agent's turn completes. */
  reports: Record<string, Report>;
  /** Agents the run stopped waiting for (timeouts, retries). Their completion is ignored. */
  abandonedAgents: string[];
  /** Agents still running that the run stopped waiting for; the executor tries to stop each once. */
  stopQueue?: string[];
  createdAt: number;
  completedAt: number | null;
};

export function newTicket(t: { iid: string; ref: string; title: string; url: string; dependsOn: string[] }): Ticket {
  return {
    ...t,
    status: 'waiting',
    stage: null,
    step: null,
    visits: {},
    lastFailure: null,
    guidance: null,
    escalation: null,
    lastSummary: null,
    mergeCommit: null,
    warnings: [],
    history: [],
  };
}

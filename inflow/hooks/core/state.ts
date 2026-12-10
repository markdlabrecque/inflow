// Run state. This is what state.json holds: the one record of a run. Pure data, no engine calls.
import type { Config } from '../../cli/src/config-types.ts';

/** cancelled: the run was cancelled before the bead merged; its worktree and branch are removed. */
export type TicketStatus = 'waiting' | 'active' | 'escalated' | 'blocked' | 'merging' | 'merged' | 'dropped' | 'cancelled';

/**
 * What a ticket is doing right now. `launched` flips when the executor has started the work. `remindedAgent` is the
 * agent already reminded to report; `nudged` says a fresh agent took over from one that still didn't; `interrupted`
 * that one took over from an agent that died with its session. `guidance` is what the agent was given, for that case.
 */
export type Step =
  | { kind: 'starting'; launched: boolean }
  | { kind: 'agent'; stage: string; visit: number; launched: boolean; agentId: string | null; nudged: boolean; remindedAgent?: string; interrupted?: boolean; guidance?: string; startedAt: number | null }
  | { kind: 'gates'; stage: string; visit: number; launched: boolean; startedAt: number | null }
  | { kind: 'resolve'; visit: number; launched: boolean; agentId: string | null; nudged: boolean; remindedAgent?: string; interrupted?: boolean; guidance?: string; startedAt: number | null }
  /** Waiting for no-mistakes and the pull request (the pull_request stage). Its decisions are an agent step. */
  | { kind: 'pr'; visit: number; launched: boolean; startedAt: number | null }
  | { kind: 'merge'; launched: boolean }
  | { kind: 'finishing'; launched: boolean }
  /**
   * Removing the worktree and label of a dropped bead. `started` says whether it got that far; `detach`
   * lists beads whose edge to this one is removed in beads too (--dependents=detach).
   */
  | { kind: 'dropping'; launched: boolean; started: boolean; detach?: string[] };

/** A decision on an escalated or blocked ticket. */
export type Decision =
  | { kind: 'retry'; guidance?: string }
  /** Accept the failed no-mistakes step the escalation names. */
  | { kind: 'approve'; reason?: string }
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

/** The model the implement stage runs on for a bead, when the bead's own model is in use. */
export type ModelState = {
  /** The model the next implement attempt uses. */
  current: 'haiku' | 'sonnet' | 'opus';
  /** Failed attempts on `current`: gates failed, or a later stage sent the bead back to implement. */
  fails: number;
  stepUps: { from: string; to: string; at: number }[];
};

/** A no-mistakes finding and where it was raised: ids are only unique within a round. */
export type PrFinding = { id: string; action: string; severity: string; file?: string; line?: number; description: string; step: string; round: number; runId: string };

/** Who decided a finding. runId is the no-mistakes run. "pr drive" copies these to pr.json. */
export type PrDecision = Pick<PrFinding, 'id' | 'step' | 'round' | 'runId' | 'file' | 'description'> & {
  by: 'agent' | 'person';
  note: string;
  /** The person accepted the failed step. It counts for this no-mistakes run, step and commit (head) only. */
  approved?: true;
  head?: string | null;
};

/** A no-mistakes step that did not pass, at one commit. */
export type FailedStep = { step: string; round: number; runId: string; head: string | null };

/** A bead's pull request. Set when the bead first enters the pull_request stage. */
export type PrState = {
  number: number | null;
  url: string | null;
  /** The pull request may merge. False again as soon as the bead enters any stage. */
  ready: boolean;
  /** ids of the ask-user findings at the current gate. */
  askUser: string[];
  /** The gate no-mistakes stopped at last, with every finding. */
  gate: { step: string; round: number; runId: string; /** Absent in older runs. */ head?: string | null; findings: PrFinding[] } | null;
  decisions: PrDecision[];
  /** New no-mistakes runs because a branch moved or a CI repair was unchecked, since a person decided or code changed. */
  rechecks?: number;
};

/**
 * One bead in the run. The names (`Ticket`, `iid`, `tickets`) are kept from the ticket-run design:
 * `iid` holds the bead id, and `ticket` the tracker ticket the bead came from, if any.
 */
export type Ticket = {
  iid: string;
  /** How the bead is shown: its id. */
  ref: string;
  title: string;
  /** The tracker ticket's URL, or empty. */
  url: string;
  /** The tracker ticket key (group/repo#12), or null for a bead with no ticket. */
  ticket?: string | null;
  /** The bead's implementer model. Null when inflow.yaml sets stages.implement.model, or there is no implement stage. */
  model?: ModelState | null;
  /** Bead ids this one stopped waiting for when they were dropped with --dependents=detach. */
  detached?: string[];
  /** ids of beads in this run this one waits for. */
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
  /**
   * needsPerson: findings only the person may decide. asked: the main conversation has called ask_user for them.
   * failedStep: the step an approve accepts; needsPerson is then set too.
   */
  escalation: { reason: string; stage: string | null; at: number; needsPerson?: PrFinding[]; asked?: boolean; failedStep?: FailedStep } | null;
  /** Only with pull requests on, once the bead has been in the pull_request stage. */
  pr?: PrState | null;
  lastSummary: string | null;
  mergeCommit: string | null;
  /** The last decision on an escalation, and who made it. Optional: runs saved before milestone 3 lack it. */
  resolution?: { by: HistoryEntry['source']; decision: Decision['kind']; at: number } | null;
  /** Who dropped the ticket and why. */
  dropped?: { by: HistoryEntry['source']; reason: string; at: number } | null;
  /** Gates that passed in gate stages on this commit. Cleared when a gate run fails or the bead goes back to implement or conflict resolution. Absent in older runs. */
  gatesPassed?: { gates: string[]; commit: string } | null;
  warnings: string[];
  /** A worktree cleanup left in place (changes in it, or git refused). inflow retries it. Optional: older runs lack it. */
  keptWorktree?: { path: string; reason: string; keepBranch: boolean } | null;
  /** Label writes that failed after their retries, for /inflow sync-labels. Optional: older runs lack it. */
  labelFailures?: Array<'start' | 'merged' | 'dropped'>;
  history: HistoryEntry[];
};

export type Report = { outcome: string; summary: string; file: string };

export type RunState = {
  version: 1;
  runId: string;
  /**
   * running: work continues. paused: loaded after a restart or reload, waiting for /inflow resume.
   * complete: every bead merged or dropped. cancelled: stopped for good by /inflow cancel.
   */
  status: 'running' | 'paused' | 'complete' | 'cancelled';
  integration: { root: string; branch: string; startHead: string; lastMergeHead: string | null };
  /** The validated config at start. Routing never reads the YAML again during a run. */
  config: Config;
  /** The plan this run makes. */
  epic?: { id: string; title: string } | null;
  /** Set when pull_requests is enabled. Optional: runs saved before it lack it. */
  pullRequests?: { project: string; defaultBranch: string } | null;
  /** Tickets with beads in this run; openElsewhere means a bead of the ticket is outside the run and still open. */
  trackerTickets?: { key: string; beads: string[]; openElsewhere: boolean }[];
  /** Bead ids in dependency order. */
  order: string[];
  tickets: Record<string, Ticket>;
  /** iids waiting to merge, oldest first. The head is the one merging when its step is launched. */
  mergeQueue: string[];
  /**
   * With pull requests on: the beads in the pull_request stage or merging, in turn. Only the first runs no-mistakes, waits
   * for CI and merges. answered: it joined on a person's decision, so it went ahead of the others. Older runs lack it.
   */
  prQueue?: { iid: string; answered: boolean }[];
  /** Reports from the report tool, by agent id, until the agent's turn completes. */
  reports: Record<string, Report>;
  /** Agents the run stopped waiting for (timeouts, retries). Their completion is ignored. */
  abandonedAgents: string[];
  /** Agents still running that the run stopped waiting for; the executor tries to stop each once. */
  stopQueue?: string[];
  /** Agents that ended a turn without reporting, to be reminded. */
  remindQueue?: string[];
  createdAt: number;
  completedAt: number | null;
};

/** Whether the run has ended, completed or cancelled: nothing runs and nothing resumes it. */
export const isOver = (s: Pick<RunState, 'status'>): boolean => s.status === 'complete' || s.status === 'cancelled';

export function newTicket(t: {
  iid: string;
  ref: string;
  title: string;
  url: string;
  dependsOn: string[];
  ticket?: string | null;
  model?: ModelState | null;
}): Ticket {
  return {
    ticket: null,
    model: null,
    detached: [],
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
    gatesPassed: null,
    warnings: [],
    history: [],
  };
}

// The run's state machine. Every function takes the state, changes it in place and returns nothing
// or the actions the executor must carry out. No engine calls, no clocks: `now` is passed in.
import type { Config, Stage } from '../../cli/src/config-types.ts';
import type { Decision, HistoryEntry, Report, RunState, Ticket } from './state.ts';

export type Action =
  | { kind: 'start'; iid: string }
  /** stage null means the built-in resolve_conflicts stage. */
  | { kind: 'agent'; iid: string; stage: string | null; visit: number; nudge: boolean }
  | { kind: 'gates'; iid: string; stage: string; gates: string[] }
  | { kind: 'merge'; iid: string }
  | { kind: 'finish'; iid: string }
  /** Remove a dropped ticket's worktree (keeping its branch) and, if it started, its in-progress label. */
  | { kind: 'drop'; iid: string; started: boolean }
  /** Try to stop an agent the run no longer waits for. */
  | { kind: 'stop'; agentId: string };

export type StartResult = { status: 'started' } | { status: 'setup_failed'; setupLog: string };
export type GatesResult = { status: 'pass' } | { status: 'fail'; failure: { gate: string | null; reason: string; log: string } };
export type MergeResult =
  | { status: 'merged'; commit: string }
  | { status: 'conflict'; files: string[] }
  | { status: 'gate_failed'; failure: { gate: string | null; reason: string; log: string } };

type Source = HistoryEntry['source'];

const ROUTE_TARGETS = ['merge', 'escalate', 'blocked'];

function log(t: Ticket, now: number, source: Source, event: string, extra: Omit<HistoryEntry, 'at' | 'source' | 'event'> = {}) {
  t.history.push({ at: now, source, event, ...extra });
}

function ticket(s: RunState, iid: string): Ticket {
  const t = s.tickets[iid];
  if (!t) throw new Error(`unknown ticket ${iid}`);
  return t;
}

export function findByAgent(s: RunState, agentId: string): Ticket | null {
  for (const t of Object.values(s.tickets)) {
    if ((t.step?.kind === 'agent' || t.step?.kind === 'resolve') && t.step.agentId === agentId) return t;
  }
  return null;
}

/** The outcomes the report tool accepts from the agent working on this ticket now. */
export function allowedOutcomes(cfg: Config, t: Ticket): string[] {
  if (t.step?.kind === 'resolve') return ['done', 'escalate'];
  if (t.step?.kind !== 'agent') return [];
  const stage = cfg.stages[t.step.stage];
  if (!stage || stage.kind !== 'agent') return [];
  return stage.next ? ['done', 'escalate'] : [...Object.keys(stage.outcomes ?? {}), 'escalate'];
}

/** Move a ticket to a stage or built-in target, applying visit limits. */
export function goTo(s: RunState, t: Ticket, target: string, now: number, source: Source, detail?: string, depth = 0, force = false): void {
  const cfg = s.config;
  if (target === 'escalate') return escalate(s, t, detail ?? 'escalated', now, source);
  if (target === 'blocked') {
    leaveStep(s, t);
    t.status = 'blocked';
    t.stage = null;
    log(t, now, source, 'blocked', { detail });
    return;
  }
  if (target === 'merge') {
    leaveStep(s, t);
    t.status = 'merging';
    t.stage = 'merge';
    t.step = { kind: 'merge', launched: false };
    if (!s.mergeQueue.includes(t.iid)) s.mergeQueue.push(t.iid);
    log(t, now, source, 'queued for merge', { detail });
    return;
  }
  const stage: Stage | undefined = cfg.stages[target];
  if (!stage) return escalate(s, t, `routing named an unknown stage "${target}"`, now, 'scheduler');
  const visit = (t.visits[target] ?? 0) + 1;
  if (visit > stage.maxVisits && !force) {
    log(t, now, 'scheduler', 'visit limit reached', { stage: target, detail: `${stage.maxVisits} visits` });
    const next = stage.onExhausted;
    if (depth >= 3 || next === target || (!ROUTE_TARGETS.includes(next) && !cfg.stages[next])) {
      return escalate(s, t, `visit limit reached for ${target}`, now, 'scheduler');
    }
    return goTo(s, t, next, now, 'scheduler', `visit limit reached for ${target}`, depth + 1);
  }
  leaveStep(s, t);
  t.visits[target] = visit;
  t.status = 'active';
  t.stage = target;
  t.step =
    stage.kind === 'agent'
      ? { kind: 'agent', stage: target, visit, launched: false, agentId: null, nudged: false, startedAt: null }
      : { kind: 'gates', stage: target, visit, launched: false, startedAt: null };
  log(t, now, source, 'entered stage', { stage: target, detail });
}

function enterResolve(s: RunState, t: Ticket, now: number, files: string[], force = false) {
  const visit = (t.visits.resolve_conflicts ?? 0) + 1;
  if (visit > s.config.resolveConflicts.maxVisits && !force) {
    return escalate(s, t, `merge conflicts are still unresolved after ${s.config.resolveConflicts.maxVisits} attempts`, now, 'merge');
  }
  leaveStep(s, t);
  t.visits.resolve_conflicts = visit;
  t.status = 'active';
  t.stage = 'resolve_conflicts';
  t.step = { kind: 'resolve', visit, launched: false, agentId: null, nudged: false, startedAt: null };
  log(t, now, 'merge', 'merge conflict', { stage: 'resolve_conflicts', detail: files.join(', ') });
}

/** Stop waiting for whatever the ticket was doing. */
function leaveStep(s: RunState, t: Ticket) {
  const step = t.step;
  if ((step?.kind === 'agent' || step?.kind === 'resolve') && step.agentId) {
    if (!s.abandonedAgents.includes(step.agentId)) s.abandonedAgents.push(step.agentId);
    delete s.reports[step.agentId];
    // The agent is still running: its own completion clears agentId before routing.
    (s.stopQueue ??= []).push(step.agentId);
  }
  s.mergeQueue = s.mergeQueue.filter((iid) => iid !== t.iid);
  t.step = null;
}

export function escalate(s: RunState, t: Ticket, reason: string, now: number, source: Source): void {
  const stage = t.stage;
  leaveStep(s, t);
  t.status = 'escalated';
  t.escalation = { reason, stage, at: now };
  log(t, now, source, 'escalated', { stage: stage ?? undefined, detail: reason });
}

/**
 * Decide what to do next. Marks every returned action's step as launched, so each action is
 * returned once; the caller must carry it out.
 */
export function schedule(s: RunState, now: number): Action[] {
  if (s.status !== 'running') return [];
  const actions: Action[] = [];
  const tickets = s.order.map((iid) => ticket(s, iid));

  let active = tickets.filter((t) => t.status === 'active').length;
  for (const t of tickets) {
    if (active >= s.config.defaults.maxParallel) break;
    if (t.status !== 'waiting') continue;
    if (!t.dependsOn.every((dep) => s.tickets[dep]?.status === 'merged')) continue;
    t.status = 'active';
    t.step = { kind: 'starting', launched: true };
    log(t, now, 'scheduler', 'started');
    actions.push({ kind: 'start', iid: t.iid });
    active++;
  }

  for (const t of tickets) {
    const step = t.step;
    if (!step || step.launched || t.status !== 'active') continue;
    if (step.kind === 'agent') {
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'agent', iid: t.iid, stage: step.stage, visit: step.visit, nudge: step.nudged });
    } else if (step.kind === 'resolve') {
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'agent', iid: t.iid, stage: null, visit: step.visit, nudge: step.nudged });
    } else if (step.kind === 'gates') {
      const stage = s.config.stages[step.stage];
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'gates', iid: t.iid, stage: step.stage, gates: stage?.kind === 'gate' ? stage.gates : [] });
    } else if (step.kind === 'starting') {
      step.launched = true;
      actions.push({ kind: 'start', iid: t.iid });
    }
  }

  const head = s.mergeQueue[0] ? s.tickets[s.mergeQueue[0]] : undefined;
  if (head?.step?.kind === 'merge' && !head.step.launched) {
    head.step.launched = true;
    actions.push({ kind: 'merge', iid: head.iid });
  }

  for (const t of tickets) {
    if (t.step?.kind === 'finishing' && !t.step.launched) {
      t.step.launched = true;
      actions.push({ kind: 'finish', iid: t.iid });
    }
    if (t.step?.kind === 'dropping' && !t.step.launched) {
      t.step.launched = true;
      actions.push({ kind: 'drop', iid: t.iid, started: t.step.started });
    }
  }

  for (const agentId of s.stopQueue ?? []) actions.push({ kind: 'stop', agentId });
  s.stopQueue = [];

  if (tickets.every((t) => (t.status === 'merged' || t.status === 'dropped') && !t.step)) {
    s.status = 'complete';
    s.completedAt = now;
  }
  return actions;
}

export function onStarted(s: RunState, iid: string, r: StartResult, now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'starting') return;
  if (r.status === 'setup_failed') return escalate(s, t, `worktree setup failed; see ${r.setupLog}`, now, 'scheduler');
  goTo(s, t, s.config.start, now, 'scheduler');
}

/** The agent was spawned. */
export function onAgentSpawned(s: RunState, iid: string, agentId: string): void {
  const step = ticket(s, iid).step;
  if (step?.kind === 'agent' || step?.kind === 'resolve') step.agentId = agentId;
}

/** Validate and store a report-tool call. Returns an error message for the agent, or null. */
export function recordReport(s: RunState, agentId: string, report: Report): string | null {
  const t = findByAgent(s, agentId);
  if (!t) return 'This agent is not running a workflow step, so there is nothing to report to.';
  const allowed = allowedOutcomes(s.config, t);
  if (!allowed.includes(report.outcome)) return `outcome must be one of: ${allowed.join(', ')}`;
  if (!report.summary.trim()) return 'summary must not be empty';
  s.reports[agentId] = report;
  return null;
}

/** The agent's turn ended. Route on its report, or retry once if it never reported. */
export function onAgentFinished(s: RunState, agentId: string, now: number): void {
  const t = findByAgent(s, agentId);
  if (!t) return;
  const step = t.step!;
  if (step.kind !== 'agent' && step.kind !== 'resolve') return;
  const report = s.reports[agentId];
  delete s.reports[agentId];
  if (report) step.agentId = null; // It finished, so leaving the step must not try to stop it.
  const stageName = step.kind === 'agent' ? step.stage : 'resolve_conflicts';

  if (!report) {
    step.agentId = null;
    if (!step.nudged) {
      s.abandonedAgents.push(agentId);
      step.nudged = true;
      step.launched = false;
      step.agentId = null;
      log(t, now, 'agent', 'ended without reporting; retrying once', { stage: stageName });
      return;
    }
    return escalate(s, t, `the ${stageName} agent ended twice without calling the report tool`, now, 'agent');
  }

  t.lastSummary = report.file;
  log(t, now, 'agent', `reported ${report.outcome}`, { stage: stageName, detail: report.summary.slice(0, 300) });
  if (report.outcome === 'escalate') return escalate(s, t, report.summary, now, 'agent');
  if (step.kind === 'resolve') return goTo(s, t, 'merge', now, 'agent');

  const stage = s.config.stages[step.stage];
  if (!stage || stage.kind !== 'agent') return escalate(s, t, `stage ${step.stage} is not an agent stage`, now, 'scheduler');
  const target = stage.next ?? stage.outcomes?.[report.outcome];
  if (!target) return escalate(s, t, `stage ${step.stage} has no route for outcome "${report.outcome}"`, now, 'scheduler');
  if (s.config.stages[target] && (t.visits[target] ?? 0) > 0) t.lastFailure = report.file;
  goTo(s, t, target, now, 'agent');
}

export function onGatesFinished(s: RunState, iid: string, r: GatesResult, now: number): void {
  const t = ticket(s, iid);
  const step = t.step;
  if (step?.kind !== 'gates') return;
  const stage = s.config.stages[step.stage];
  if (!stage || stage.kind !== 'gate') return escalate(s, t, `stage ${step.stage} is not a gate stage`, now, 'scheduler');
  if (r.status === 'pass') {
    t.lastFailure = null;
    log(t, now, 'gates', 'gates passed', { stage: step.stage });
    return goTo(s, t, stage.outcomes.pass, now, 'gates');
  }
  t.lastFailure = r.failure.log;
  log(t, now, 'gates', 'gate failed', { stage: step.stage, detail: `${r.failure.gate ?? 'precheck'}: ${r.failure.reason}` });
  goTo(s, t, stage.outcomes.fail, now, 'gates', `${r.failure.gate ?? 'precheck'} failed`);
}

export function onMergeFinished(s: RunState, iid: string, r: MergeResult, now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'merge') return;
  s.mergeQueue = s.mergeQueue.filter((x) => x !== iid);
  if (r.status === 'merged') {
    t.mergeCommit = r.commit;
    s.integration.lastMergeHead = r.commit;
    t.step = { kind: 'finishing', launched: false };
    log(t, now, 'merge', 'merged', { detail: r.commit });
    return;
  }
  if (r.status === 'conflict') return enterResolve(s, t, now, r.files);
  t.lastFailure = r.failure.log;
  log(t, now, 'merge', 'gate failed at merge', { detail: `${r.failure.gate ?? 'precheck'}: ${r.failure.reason}` });
  const target = s.config.merge.onGateFail;
  if (!target) return escalate(s, t, 'a gate failed at merge and merge.on_gate_fail is not set', now, 'merge');
  goTo(s, t, target, now, 'merge', 'gate failed at merge');
}

/** Labels and cleanup ran after a merge. Warnings don't stop the ticket from counting as merged. */
export function onFinished(s: RunState, iid: string, warnings: string[], now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'finishing') return;
  t.step = null;
  t.stage = null;
  t.status = 'merged';
  t.warnings.push(...warnings);
  log(t, now, 'scheduler', 'finished', { detail: warnings.join('; ') || undefined });
}

/** A step's executor call failed outright (inflow could not run, the spawn was refused). */
export function onStepError(s: RunState, iid: string, message: string, now: number): void {
  escalate(s, ticket(s, iid), message, now, 'scheduler');
}

/** An agent ran past its stage timeout. */
export function onTimeout(s: RunState, iid: string, agentId: string, now: number): void {
  const t = ticket(s, iid);
  const step = t.step;
  if ((step?.kind !== 'agent' && step?.kind !== 'resolve') || step.agentId !== agentId) return;
  escalate(s, t, `the agent ran past its stage timeout`, now, 'scheduler');
}

/** After a reload or restart: steps that were mid-process are relaunched; agents keep running. */
export function prepareResume(s: RunState): void {
  for (const t of Object.values(s.tickets)) {
    const step = t.step;
    if (!step) continue;
    if (step.kind === 'starting' || step.kind === 'gates' || step.kind === 'merge' || step.kind === 'finishing' || step.kind === 'dropping') step.launched = false;
  }
  s.status = 'running';
}

export type Outcome = { ok: boolean; message: string };

const SOURCE_NAMES: Record<Source, string> = {
  scheduler: 'the scheduler',
  agent: 'an agent',
  gates: 'a gate run',
  merge: 'the merge',
  pane: 'the board pane',
  command: 'a /inflow command',
  main: 'the main conversation',
};

/** Tickets in the run that wait on `iid`, directly or through others, and are not finished. */
export function dependentsOf(s: RunState, iid: string): string[] {
  const found = new Set<string>();
  const visit = (id: string) => {
    for (const t of Object.values(s.tickets)) {
      if (t.dependsOn.includes(id) && !found.has(t.iid) && t.status !== 'merged' && t.status !== 'dropped') {
        found.add(t.iid);
        visit(t.iid);
      }
    }
  };
  visit(iid);
  return s.order.filter((x) => found.has(x));
}

/**
 * Apply a decision to an escalated or blocked ticket. The first decision on an escalation wins:
 * once the ticket has left that state, later ones change nothing.
 */
export function resolve(s: RunState, iid: string, d: Decision, now: number, source: Source): Outcome {
  const t = s.tickets[iid];
  if (!t) return { ok: false, message: `#${iid} is not in this run.` };
  if (d.kind === 'drop') return drop(s, iid, { dependents: d.dependents, reason: d.reason ?? 'dropped at escalation' }, now, source);
  if (t.status !== 'escalated' && t.status !== 'blocked') {
    const by = t.resolution ? ` by ${SOURCE_NAMES[t.resolution.by]} (${t.resolution.decision})` : '';
    return { ok: false, message: `#${iid} is ${t.status}, not escalated: already resolved${by}. Nothing changed.` };
  }
  if (d.kind === 'ask_user') {
    log(t, now, source, 'asked the person', { detail: d.question });
    return { ok: true, message: `#${iid} stays escalated until the person decides.` };
  }
  const stage = t.escalation?.stage ?? null;
  const record = () => {
    t.resolution = { by: source, decision: d.kind, at: now };
    log(t, now, source, `resolved: ${d.kind}`, { detail: 'guidance' in d && d.guidance ? d.guidance.slice(0, 300) : undefined });
  };
  if (d.kind === 'block') {
    record();
    t.escalation = null;
    goTo(s, t, 'blocked', now, source, d.reason);
    return { ok: true, message: `#${iid} is blocked. The run can't finish until it is retried, sent to a stage or dropped.` };
  }
  let target: string;
  if (d.kind === 'goto') {
    if (d.stage !== 'merge' && !s.config.stages[d.stage]) {
      return { ok: false, message: `"${d.stage}" is not a stage. Stages: ${[...Object.keys(s.config.stages), 'merge'].join(', ')}.` };
    }
    target = d.stage;
  } else {
    // retry: the stage it escalated in. Escalated before any stage (setup failed): start over.
    target = stage ?? '';
  }
  record();
  t.escalation = null;
  t.guidance = ('guidance' in d && d.guidance?.trim()) || null;
  if (!target) {
    leaveStep(s, t);
    t.status = 'waiting';
    t.stage = null;
    return { ok: true, message: `#${iid} will start again when a slot is free.` };
  }
  // A person's decision gets one more visit even past max_visits, or it would escalate straight back.
  if (target === 'resolve_conflicts') enterResolve(s, t, now, [], true);
  else goTo(s, t, target, now, source, `resolved: ${d.kind}`, 0, true);
  return { ok: true, message: `#${iid} ${d.kind === 'retry' ? 'retries' : 'goes to'} ${target}.` };
}

/**
 * Drop a ticket. Refuses while it is merging, or when unfinished tickets depend on it and
 * `dependents` doesn't say what to do with them.
 */
export function drop(
  s: RunState,
  iid: string,
  opts: { dependents?: 'drop' | 'detach'; reason: string },
  now: number,
  source: Source,
): Outcome {
  const t = s.tickets[iid];
  if (!t) return { ok: false, message: `#${iid} is not in this run.` };
  if (t.status === 'dropped') return { ok: false, message: `#${iid} is already dropped.` };
  if (t.status === 'merged') return { ok: false, message: `#${iid} has already merged.` };
  if ((t.step?.kind === 'merge' && t.step.launched) || t.step?.kind === 'finishing') {
    return { ok: false, message: `#${iid} is merging right now. Try again once the merge finishes.` };
  }
  const deps = dependentsOf(s, iid);
  if (deps.length && !opts.dependents) {
    return {
      ok: false,
      message: `${deps.map((x) => `#${x}`).join(', ')} depend${deps.length === 1 ? 's' : ''} on #${iid}. Say what to do with them: dependents "drop" drops them too, "detach" removes the dependency so they continue.`,
    };
  }
  const dropOne = (x: Ticket, reason: string) => {
    const started = x.status !== 'waiting' || x.step !== null || x.history.some((h) => h.event === 'started');
    leaveStep(s, x);
    x.status = 'dropped';
    x.stage = null;
    x.escalation = null;
    x.dropped = { by: source, reason, at: now };
    x.step = { kind: 'dropping', launched: false, started };
    log(x, now, source, 'dropped', { detail: reason });
  };
  dropOne(t, opts.reason);
  if (opts.dependents === 'drop') {
    for (const d of deps) dropOne(s.tickets[d]!, `depends on #${iid}, which was dropped`);
  } else if (opts.dependents === 'detach') {
    for (const x of Object.values(s.tickets)) {
      if (x.dependsOn.includes(iid)) {
        x.dependsOn = x.dependsOn.filter((y) => y !== iid);
        log(x, now, source, 'dependency removed', { detail: `#${iid} was dropped` });
      }
    }
  }
  const extra = deps.length ? (opts.dependents === 'drop' ? ` Also dropped ${deps.map((x) => `#${x}`).join(', ')}.` : ` ${deps.map((x) => `#${x}`).join(', ')} no longer wait for it.`) : '';
  return { ok: true, message: `Dropped #${iid}. Its branch is kept.${extra}` };
}

/** A dropped ticket's worktree and label were cleaned up, as far as they could be. */
export function onDropped(s: RunState, iid: string, warnings: string[], now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'dropping') return;
  t.step = null;
  t.warnings.push(...warnings);
  log(t, now, 'scheduler', 'cleaned up', { detail: warnings.join('; ') || undefined });
}

/** A person stops an active ticket from the pane: its agent or gate is abandoned and it escalates. */
export function stopByPerson(s: RunState, iid: string, now: number, source: Source): Outcome {
  const t = s.tickets[iid];
  if (!t) return { ok: false, message: `#${iid} is not in this run.` };
  if (t.status !== 'active') return { ok: false, message: `#${iid} is ${t.status}, not active.` };
  escalate(s, t, 'stopped by person', now, source);
  return { ok: true, message: `Stopped #${iid}; it is escalated until you decide.` };
}

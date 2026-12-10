// The run's state machine. Every function takes the state, changes it in place and returns nothing
// or the actions the executor must carry out. No engine calls, no clocks: `now` is passed in.
import type { Config, Stage } from '../../cli/src/config-types.ts';
import { sameCommit } from '../../cli/src/pr/commit.ts';
import type { Decision, FailedStep, HistoryEntry, PrFinding, PrState, Report, RunState, Ticket } from './state.ts';

export type Action =
  /** label: add the in-progress label to the bead's ticket (its first bead to start). */
  | { kind: 'start'; iid: string; label: string | null }
  /** stage null means the built-in resolve_conflicts stage. model undefined: the agent type's own. */
  | { kind: 'agent'; iid: string; stage: string | null; visit: number; nudge: boolean; interrupted?: boolean; model?: string }
  | { kind: 'gates'; iid: string; stage: string; gates: string[] }
  /** Run no-mistakes, or rejoin it, until the pull request is ready or needs a decision. */
  | { kind: 'pr'; iid: string; visit: number }
  | { kind: 'merge'; iid: string }
  /** label: the ticket to mark done, when this was its last open bead. */
  | { kind: 'finish'; iid: string; label: string | null }
  /**
   * Mark a dropped bead in beads, remove its worktree (keeping its branch), remove edges to `detach`,
   * and take the in-progress label off its ticket when no other bead of the ticket is in progress.
   */
  | { kind: 'drop'; iid: string; started: boolean; unlabel: string | null; detach: string[] }
  /** Send an agent that ended its turn without reporting a reminder, which resumes it. */
  | { kind: 'remind'; iid: string; stage: string | null; agentId: string; outcomes: string[] }
  /** Try to stop an agent the run no longer waits for. */
  | { kind: 'stop'; agentId: string };

export type StartResult = { status: 'started' } | { status: 'setup_failed'; setupLog: string };
export type GatesResult = { status: 'pass'; commit?: string } | { status: 'fail'; failure: { gate: string | null; reason: string; log: string; failed?: string[] } };
export type MergeResult =
  | { status: 'merged'; commit: string }
  | { status: 'conflict'; files: string[] }
  | { status: 'pr_changed'; reason: string }
  | { status: 'gate_failed'; failure: { gate: string | null; reason: string; log: string; failed?: string[] } };

type GateFinding = Omit<PrFinding, 'step' | 'round' | 'runId'>;
type Override = FailedStep & { reason: string | null; description: string };
/** What "inflow pr drive" prints. unfixed: ask-user findings approved or declined without a fix. overrides: failed steps that were let through. */
export type PrResult =
  | { status: 'ready'; number: number; url: string; head: string; unfixed?: PrFinding[]; overrides?: Override[] }
  | { status: 'gate'; step: string | null; round: number | null; findings: GateFinding[]; noMistakesRun: string; head?: string | null; url: string | null }
  | { status: 'recheck'; reason: string; url: string | null }
  | { status: 'failed'; reason: string; url: string | null; unfixed?: PrFinding[] }
  | { status: 'timed_out'; waitingFor: string; url: string | null }
  /** Another call for the same bead took over. */
  | { status: 'stopped' };

type Source = HistoryEntry['source'];

const ROUTE_TARGETS = ['merge', 'escalate', 'blocked'];

/** The stage whose model a bead may choose, and the order a bead's model steps up in. */
export const IMPLEMENT = 'implement';
export const LADDER = ['haiku', 'sonnet', 'opus'] as const;
/** Failed attempts on one model before the next implement attempt steps up. */
export const FAILS_PER_MODEL = 2;

/** The built-in stage that sends a bead through no-mistakes, and how often a bead may enter it without a person. */
export const PULL_REQUEST = 'pull_request';
export const PR_MAX_VISITS = 10;
/** How often a bead is checked by a new no-mistakes run without a person, after a branch moved or CI was repaired. */
export const MAX_RECHECKS = 3;

/** Saved runs from before the setting lack it. */
export const prEnabled = (cfg: Config): boolean => cfg.pullRequests?.enabled === true;
/** Whether a stage name means the built-in stage. With the setting off, pull_request can be one of the file's own stages. */
export const isPrStage = (cfg: Config, stage: string | null): boolean => prEnabled(cfg) && stage === PULL_REQUEST;

/** How the agent that answers findings runs: like the stage the pull request replaces. */
export function prAgentSettings(cfg: Config): { model: string; effort: string; timeoutMs: number } {
  const st = cfg.pullRequests.replaces ? cfg.stages[cfg.pullRequests.replaces] : undefined;
  if (st?.kind === 'agent') return { model: st.model, effort: st.effort, timeoutMs: st.timeoutMs };
  return { model: 'opus', effort: 'high', timeoutMs: cfg.defaults.stageTimeoutMs };
}

/**
 * The model an agent stage runs on for this bead. For implement: stages.implement.model when the file
 * sets it, then the bead's model, then defaults.model. Every other stage follows inflow.yaml.
 * undefined means "inherit": the agent type's own setting decides.
 */
export function stageModel(s: RunState, t: Ticket, stage: string | null): string | undefined {
  const pick = (m: string) => (m === 'inherit' ? undefined : m);
  if (stage === null) return pick(s.config.resolveConflicts.model);
  const st = s.config.stages[stage];
  if (!st || st.kind !== 'agent') return undefined;
  if (stage === IMPLEMENT && !st.modelSet) return t.model?.current ?? pick(s.config.defaults.model);
  return pick(st.model);
}

/** Whether a bead uses its own model: implement exists and the file doesn't set its model. */
export function usesBeadModel(cfg: Config): boolean {
  const st = cfg.stages[IMPLEMENT];
  return !!st && st.kind === 'agent' && !st.modelSet;
}

/**
 * A bead is sent back to implement by a later stage: gates failed (in a gate stage or at merge), or an
 * agent stage asked for changes. Two such failures on one model step the next attempt up a model.
 * A person's retry, a timeout or a crashed agent never gets here.
 */
function noteFailedAttempt(t: Ticket, target: string, source: Source, now: number) {
  if (target !== IMPLEMENT || !t.model) return;
  if (!t.stage || t.stage === IMPLEMENT || !(t.visits[IMPLEMENT] ?? 0)) return;
  if (source !== 'gates' && source !== 'agent' && source !== 'merge') return;
  t.model.fails += 1;
  const i = LADDER.indexOf(t.model.current);
  if (t.model.fails >= FAILS_PER_MODEL && i >= 0 && i < LADDER.length - 1) {
    const from = t.model.current;
    const to = LADDER[i + 1]!;
    t.model.current = to;
    t.model.fails = 0;
    t.model.stepUps.push({ from, to, at: now });
    log(t, now, 'scheduler', 'model stepped up', { stage: IMPLEMENT, detail: `${from} to ${to} after ${FAILS_PER_MODEL} failed attempts` });
  }
}

const LIVE: Ticket['status'][] = ['active', 'escalated', 'blocked', 'merging'];
const others = (s: RunState, t: Ticket) => Object.values(s.tickets).filter((x) => x.iid !== t.iid && !!t.ticket && x.ticket === t.ticket);

/** The ticket to label in progress: this bead's, when it is the first of its ticket to start. */
function startLabel(s: RunState, t: Ticket): string | null {
  if (!t.ticket) return null;
  return others(s, t).some((x) => x.history.some((h) => h.event === 'started')) ? null : t.ticket;
}

/** The ticket to label done: this bead's, when every other bead of the ticket has merged. */
function doneLabel(s: RunState, t: Ticket): string | null {
  if (!t.ticket) return null;
  const elsewhere = s.trackerTickets?.find((x) => x.key === t.ticket)?.openElsewhere ?? false;
  return !elsewhere && others(s, t).every((x) => x.status === 'merged') ? t.ticket : null;
}

/** The ticket to take the in-progress label off: this bead's, when no other bead of it is in progress. */
function dropLabel(s: RunState, t: Ticket, started: boolean): string | null {
  if (!t.ticket || !started) return null;
  return others(s, t).some((x) => LIVE.includes(x.status)) ? null : t.ticket;
}

function log(t: Ticket, now: number, source: Source, event: string, extra: Omit<HistoryEntry, 'at' | 'source' | 'event'> = {}) {
  t.history.push({ at: now, source, event, ...extra });
}

function ticket(s: RunState, iid: string): Ticket {
  const t = s.tickets[iid];
  if (!t) throw new Error(`unknown ticket ${iid}`);
  return t;
}

/**
 * What a waiting bead waits for: the unmerged beads it depends on, or, when none are left, a slot
 * (the run's maxParallel limit). Shown the same way by the text status and run_status.
 */
export function waitingFor(s: RunState, t: Ticket): string {
  const on = t.dependsOn.filter((d) => s.tickets[d]?.status !== 'merged');
  return on.length ? `waiting on ${on.join(', ')}` : 'waiting for a free slot';
}

const hasTurn = (s: RunState, t: Ticket) => s.prQueue?.[0]?.iid === t.iid;

/** The beads ahead of one that waits for its turn at no-mistakes and the merge. Empty when it waits for none. */
export function waitsBehind(s: RunState, t: Ticket): string[] {
  if (!prEnabled(s.config) || (t.step?.kind !== 'pr' && t.step?.kind !== 'merge')) return [];
  const queue = (s.prQueue ?? []).map((q) => q.iid);
  return queue.slice(0, Math.max(queue.indexOf(t.iid), 0));
}

/**
 * The pull request queue. A run saved without one gets it here, before anything joins: the merging beads, then the others
 * in the pull_request stage.
 */
function turns(s: RunState): NonNullable<RunState['prQueue']> {
  if (!s.prQueue) {
    const inStage = s.order.filter((iid) => isPrStage(s.config, s.tickets[iid]!.stage) && s.tickets[iid]!.step);
    s.prQueue = [...new Set([...s.mergeQueue, ...inStage])].map((iid) => ({ iid, answered: false }));
  }
  return s.prQueue;
}

/** Join the queue, or keep the place in it. A person's decision puts the bead behind the current one and those answered earlier. */
function joinTurn(s: RunState, t: Ticket, answered: boolean) {
  const queue = turns(s);
  if (queue.some((q) => q.iid === t.iid)) return;
  let at = queue.length;
  if (answered && at) for (at = 1; queue[at]?.answered; ) at++;
  queue.splice(at, 0, { iid: t.iid, answered });
}

/** Give up the turn, or the place in the queue. */
function leaveTurn(s: RunState, t: Ticket) {
  if (s.prQueue) s.prQueue = s.prQueue.filter((q) => q.iid !== t.iid);
}

/**
 * Whether a running run has stopped with work left: no bead is active or merging, none has a step in
 * progress, none can still start, and at least one is neither merged nor dropped. Read it after `schedule`.
 */
export function isHalted(s: RunState): boolean {
  if (s.status !== 'running') return false;
  const all = Object.values(s.tickets);
  for (const t of all) {
    if (t.step || t.status === 'active' || t.status === 'merging') return false;
    if (t.status === 'waiting' && t.dependsOn.every((d) => s.tickets[d]?.status === 'merged')) return false;
  }
  return all.some((t) => t.status !== 'merged' && t.status !== 'dropped');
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
  if (isPrStage(cfg, t.step.stage)) return ['answered', 'ask_person', 'escalate'];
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
  if (prEnabled(cfg) && (target === PULL_REQUEST || target === cfg.pullRequests.replaces || (target === 'merge' && !t.pr?.ready))) {
    return enterPr(s, t, now, source, detail, force);
  }
  if (target === 'merge') {
    leaveStep(s, t, true);
    if (prEnabled(cfg)) joinTurn(s, t, force);
    t.status = 'merging';
    t.stage = 'merge';
    t.step = { kind: 'merge', launched: false };
    if (!s.mergeQueue.includes(t.iid)) s.mergeQueue.push(t.iid);
    log(t, now, source, 'queued for merge', { detail });
    return;
  }
  const stage: Stage | undefined = cfg.stages[target];
  if (!stage) return escalate(s, t, `routing named an unknown stage "${target}"`, now, 'scheduler');
  if (depth === 0) noteFailedAttempt(t, target, source, now);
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
  if (target === IMPLEMENT) t.gatesPassed = null;
  if (t.pr) t.pr.ready = false;
  if (t.pr && stage.kind === 'agent') t.pr.rechecks = 0;
  t.visits[target] = visit;
  t.status = 'active';
  t.stage = target;
  t.step =
    stage.kind === 'agent'
      ? { kind: 'agent', stage: target, visit, launched: false, agentId: null, nudged: false, startedAt: null }
      : { kind: 'gates', stage: target, visit, launched: false, startedAt: null };
  log(t, now, source, 'entered stage', { stage: target, detail });
}

/** Wait for no-mistakes. Coming back after a gate's findings were answered counts as an entry too. */
function enterPr(s: RunState, t: Ticket, now: number, source: Source, detail: string | undefined, force: boolean) {
  t.pr ??= { number: null, url: null, ready: false, askUser: [], gate: null, decisions: [] };
  t.pr.ready = false;
  const visit = (t.visits[PULL_REQUEST] ?? 0) + 1;
  if (visit > PR_MAX_VISITS && !force) {
    t.stage = PULL_REQUEST; // So a retry comes back here.
    return escalate(s, t, `the pull request is still not merged after ${PR_MAX_VISITS} entries to ${PULL_REQUEST}${detail ? ` (${detail})` : ''}. ${prLink(t.pr, null)}`, now, 'scheduler');
  }
  leaveStep(s, t, true);
  joinTurn(s, t, force);
  t.visits[PULL_REQUEST] = visit;
  t.status = 'active';
  t.stage = PULL_REQUEST;
  t.step = { kind: 'pr', visit, launched: false, startedAt: null };
  log(t, now, source, 'entered stage', { stage: PULL_REQUEST, detail });
}

/** What was checked is not what would be merged: a new no-mistakes run, keeping the turn. */
function recheck(s: RunState, t: Ticket, why: string, now: number, source: Source) {
  const pr = t.pr!;
  pr.ready = false;
  if ((pr.rechecks ?? 0) >= MAX_RECHECKS) {
    t.stage = PULL_REQUEST; // So a retry comes back here.
    return escalate(s, t, `no-mistakes would have to check the bead again, after ${MAX_RECHECKS} rechecks: ${why}. ${prLink(pr, null)}`, now, source);
  }
  pr.rechecks = (pr.rechecks ?? 0) + 1;
  goTo(s, t, PULL_REQUEST, now, source, why);
}

const prLink = (pr: PrState, url: string | null) => (url ?? pr.url ? `Pull request: ${url ?? pr.url}` : 'There is no pull request yet');

const sameGate = (a: Omit<FailedStep, 'head'>, b: Omit<FailedStep, 'head'>) => a.runId === b.runId && a.step === b.step && a.round === b.round;

/** The person's approval of the failed step no-mistakes is stopped at, if there is one. */
export const gateApproval = (pr: PrState | null | undefined) => pr?.decisions.find((d) => d.approved && !!pr.gate && sameGate(d, pr.gate));

/** Whether the agent answering findings may use "respond --action approve" at its gate. */
export const mayApprove = (t: Ticket): boolean => t.pr?.gate?.step === 'review' || !!gateApproval(t.pr);

/** Whether the person decided this finding: here, or when an earlier round of the same run raised the same one. */
const personDecided = (pr: PrState, f: PrFinding) =>
  pr.decisions.some((d) => d.approved && sameGate(d, f)) ||
  pr.decisions.some(
    (d) => d.by === 'person' && d.runId === f.runId && d.step === f.step && ((d.round === f.round && d.id === f.id) || (d.description === f.description && d.file === f.file)),
  );

function recordDecisions(pr: PrState, findings: PrFinding[], by: 'agent' | 'person', note: (f: PrFinding) => string) {
  for (const f of findings) {
    const { id, step, round, runId, file, description } = f;
    pr.decisions = pr.decisions.filter((d) => !(d.runId === runId && d.step === step && d.round === round && d.id === id));
    pr.decisions.push({ id, step, round, runId, ...(file ? { file } : {}), description, by, note: note(f) });
  }
}

/** Whether the text names the id on its own: review-1 is not in "review-12". */
const names = (text: string, id: string) => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

/** "pr drive" returned. A result for an earlier visit, or after the bead left the stage, changes nothing. */
export function onPrFinished(s: RunState, iid: string, visit: number, r: PrResult, now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'pr' || t.step.visit !== visit || r.status === 'stopped') return;
  const pr = t.pr!;
  if (r.url) pr.url = r.url;
  if (r.status === 'gate') {
    const at = { step: r.step ?? 'unknown', round: r.round ?? 0, runId: r.noMistakesRun };
    pr.gate = { ...at, head: r.head ?? null, findings: r.findings.map((f) => ({ ...f, ...at })) };
    pr.askUser = r.findings.filter((f) => f.action === 'ask-user').map((f) => f.id);
    t.step = { kind: 'agent', stage: PULL_REQUEST, visit, launched: false, agentId: null, nudged: false, startedAt: null };
    log(t, now, 'scheduler', 'no-mistakes needs a decision', { stage: PULL_REQUEST, detail: `${at.step}: ${r.findings.map((f) => f.id).join(', ') || 'no findings'}` });
    return;
  }
  pr.gate = null;
  pr.askUser = [];
  if (r.status === 'recheck') return recheck(s, t, r.reason, now, 'scheduler');
  if (r.status === 'timed_out') return escalate(s, t, `timed out waiting for ${r.waitingFor}. ${prLink(pr, r.url)}`, now, 'scheduler');
  const open = (r.unfixed ?? []).filter((f) => !personDecided(pr, f));
  const accept = 'Retry accepts them as they are. To have them fixed, send the bead to a stage that changes code, with guidance';
  if (r.status === 'failed') return escalate(s, t, `${r.reason}. ${prLink(pr, r.url)}${open.length ? `. ${accept}` : ''}`, now, 'scheduler', open);
  pr.number = r.number;
  if (open.length) {
    return escalate(s, t, `the pull request is ready, but findings for the person were left unfixed without the person's decision. ${prLink(pr, r.url)}. ${accept}`, now, 'scheduler', open);
  }
  // One at a time, so an approval is for one step.
  const failed = (r.overrides ?? []).find((o) => !pr.decisions.some((d) => d.approved && d.runId === o.runId && d.step === o.step && sameCommit(d.head, o.head)));
  if (failed) {
    const { step, round, runId, head, reason, description } = failed;
    const finding: PrFinding = { id: step, action: 'ask-user', severity: 'high', description: `${description}${reason ? `\nno-mistakes noted: ${reason}` : ''}`, step, round, runId };
    const what = step === 'override' ? 'a step that did not pass was let through' : `its ${step} step did not pass and was let through`;
    return escalate(s, t, `the pull request is ready, but ${what} without the person's approval for commit ${(head ?? r.head).slice(0, 12)}. ${prLink(pr, r.url)}. To have it fixed, send the bead to a stage that changes code, with guidance`, now, 'scheduler', [finding], { step, round, runId, head });
  }
  pr.ready = true;
  goTo(s, t, 'merge', now, 'scheduler', `pull request #${r.number} is ready`);
}

/** The agent that answers findings reported answered or ask_person. */
function onPrAnswer(s: RunState, t: Ticket, report: Report, now: number) {
  const pr = t.pr!;
  const gate = pr.gate!;
  const askUser = gate.findings.filter((f) => pr.askUser.includes(f.id));
  if (report.outcome === 'answered') {
    const mine = askUser.filter((f) => !personDecided(pr, f));
    recordDecisions(pr, mine, 'agent', (f) => (report.summary.split('\n').find((l) => names(l, f.id)) ?? report.summary).trim().slice(0, 1000));
    return goTo(s, t, PULL_REQUEST, now, 'agent', 'findings answered');
  }
  // A failing test can stop a step with no finding for the person, or with none at all.
  const named = gate.findings.filter((f) => names(report.summary, f.id));
  const whole: PrFinding = { id: gate.step, action: 'ask-user', severity: 'high', description: `no-mistakes stopped at its ${gate.step} step without a finding.`, step: gate.step, round: gate.round, runId: gate.runId };
  const open = [named, askUser, gate.findings, [whole]].find((x) => x.length)!;
  const { step, round, runId, head = null } = gate;
  escalate(s, t, report.summary, now, 'agent', open, step === 'review' ? undefined : { step, round, runId, head });
}

function enterResolve(s: RunState, t: Ticket, now: number, files: string[], force = false) {
  const visit = (t.visits.resolve_conflicts ?? 0) + 1;
  if (visit > s.config.resolveConflicts.maxVisits && !force) {
    return escalate(s, t, `merge conflicts are still unresolved after ${s.config.resolveConflicts.maxVisits} attempts`, now, 'merge');
  }
  leaveStep(s, t);
  t.gatesPassed = null;
  t.visits.resolve_conflicts = visit;
  t.status = 'active';
  t.stage = 'resolve_conflicts';
  t.step = { kind: 'resolve', visit, launched: false, agentId: null, nudged: false, startedAt: null };
  log(t, now, 'merge', 'merge conflict', { stage: 'resolve_conflicts', detail: files.join(', ') });
}

/** Stop waiting for whatever the ticket was doing. keepTurn: it stays in the pull_request stage or goes on to the merge. */
function leaveStep(s: RunState, t: Ticket, keepTurn = false) {
  const step = t.step;
  if ((step?.kind === 'agent' || step?.kind === 'resolve') && step.agentId) {
    if (!s.abandonedAgents.includes(step.agentId)) s.abandonedAgents.push(step.agentId);
    delete s.reports[step.agentId];
    // The agent is still running: its own completion clears agentId before routing.
    (s.stopQueue ??= []).push(step.agentId);
  }
  s.mergeQueue = s.mergeQueue.filter((iid) => iid !== t.iid);
  if (!keepTurn) leaveTurn(s, t);
  t.step = null;
}

/** needsPerson: findings only the person may decide. The main conversation must ask before it resolves the bead. failedStep: what an approve accepts. */
export function escalate(s: RunState, t: Ticket, reason: string, now: number, source: Source, needsPerson: PrFinding[] = [], failedStep?: FailedStep): void {
  const stage = t.stage;
  leaveStep(s, t);
  t.status = 'escalated';
  t.escalation = { reason, stage, at: now, ...(needsPerson.length ? { needsPerson } : {}), ...(failedStep ? { failedStep } : {}) };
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

  // A bead waiting for its turn takes no slot. The one whose turn it is keeps its slot until its merge is pushed.
  const pullRequests = prEnabled(s.config);
  let active = tickets.filter((t) => (t.status === 'active' && !waitsBehind(s, t).length) || (pullRequests && t.step?.kind === 'merge' && hasTurn(s, t))).length;
  for (const t of tickets) {
    if (active >= s.config.defaults.maxParallel) break;
    if (t.status !== 'waiting') continue;
    if (!t.dependsOn.every((dep) => s.tickets[dep]?.status === 'merged')) continue;
    t.status = 'active';
    t.step = { kind: 'starting', launched: true };
    const label = startLabel(s, t);
    log(t, now, 'scheduler', 'started');
    actions.push({ kind: 'start', iid: t.iid, label });
    active++;
  }

  for (const t of tickets) {
    const step = t.step;
    if (!step || step.launched || t.status !== 'active') continue;
    if (step.kind === 'agent') {
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'agent', iid: t.iid, stage: step.stage, visit: step.visit, nudge: step.nudged, ...(step.interrupted ? { interrupted: true } : {}), model: stageModel(s, t, step.stage) });
    } else if (step.kind === 'resolve') {
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'agent', iid: t.iid, stage: null, visit: step.visit, nudge: step.nudged, ...(step.interrupted ? { interrupted: true } : {}), model: stageModel(s, t, null) });
    } else if (step.kind === 'gates') {
      const stage = s.config.stages[step.stage];
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'gates', iid: t.iid, stage: step.stage, gates: stage?.kind === 'gate' ? stage.gates : [] });
    } else if (step.kind === 'pr') {
      if (!hasTurn(s, t)) continue;
      step.launched = true;
      step.startedAt = now;
      actions.push({ kind: 'pr', iid: t.iid, visit: step.visit });
    } else if (step.kind === 'starting') {
      step.launched = true;
      actions.push({ kind: 'start', iid: t.iid, label: startLabel(s, t) });
    }
  }

  const next = pullRequests ? s.prQueue?.[0]?.iid : s.mergeQueue[0];
  const head = next ? s.tickets[next] : undefined;
  if (head?.step?.kind === 'merge' && !head.step.launched) {
    head.step.launched = true;
    actions.push({ kind: 'merge', iid: head.iid });
  }

  for (const t of tickets) {
    if (t.step?.kind === 'finishing' && !t.step.launched) {
      t.step.launched = true;
      actions.push({ kind: 'finish', iid: t.iid, label: doneLabel(s, t) });
    }
    if (t.step?.kind === 'dropping' && !t.step.launched) {
      t.step.launched = true;
      actions.push({ kind: 'drop', iid: t.iid, started: t.step.started, unlabel: dropLabel(s, t, t.step.started), detach: t.step.detach ?? [] });
    }
  }

  for (const agentId of s.remindQueue ?? []) {
    const t = findByAgent(s, agentId);
    if (t?.step?.kind !== 'agent' && t?.step?.kind !== 'resolve') continue;
    t.step.startedAt = now; // The reminded turn gets the whole time limit again.
    actions.push({ kind: 'remind', iid: t.iid, stage: t.step.kind === 'agent' ? t.step.stage : null, agentId, outcomes: allowedOutcomes(s.config, t) });
  }
  s.remindQueue = [];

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

/** What the engine's agent list shows for a stage's agent. A resume knows an agent whose id was never saved by it. */
export const agentDescription = (t: Ticket, stage: string | null, visit: number): string => `${t.ref} ${stage ?? 'resolve_conflicts'}${visit > 1 ? ` (visit ${visit})` : ''}`;

/**
 * The agent was spawned, and has the guidance in its prompt. False when the ticket no longer waits for it (stopped,
 * dropped or cancelled while it started): the caller must stop it.
 */
export function onAgentSpawned(s: RunState, iid: string, agentId: string): boolean {
  const t = ticket(s, iid);
  const step = t.step;
  if (s.status === 'cancelled' || (step?.kind !== 'agent' && step?.kind !== 'resolve') || step.agentId) return false;
  step.agentId = agentId;
  if (t.guidance) step.guidance = t.guidance;
  t.guidance = null;
  return true;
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

/**
 * The agent's turn ended. Route on its report. Without one, remind the same agent once, so it carries on with its work
 * in context; if it still doesn't report, retry once with a fresh agent. `canRemind` false (its turn was cut short, or
 * the reminder could not be sent) skips the reminder.
 */
export function onAgentFinished(s: RunState, agentId: string, now: number, canRemind = true): void {
  const t = findByAgent(s, agentId);
  if (!t) return;
  const step = t.step!;
  if (step.kind !== 'agent' && step.kind !== 'resolve') return;
  const report = s.reports[agentId];
  delete s.reports[agentId];
  if (report) step.agentId = null; // It finished, so leaving the step must not try to stop it.
  const stageName = step.kind === 'agent' ? step.stage : 'resolve_conflicts';

  if (!report) {
    if (canRemind && step.remindedAgent !== agentId) {
      step.remindedAgent = agentId;
      (s.remindQueue ??= []).push(agentId);
      log(t, now, 'agent', 'ended without reporting; reminded', { stage: stageName });
      return;
    }
    step.agentId = null;
    if (!step.nudged) {
      s.abandonedAgents.push(agentId);
      step.nudged = true;
      step.launched = false;
      step.agentId = null;
      log(t, now, 'agent', 'ended without reporting; retrying once with a fresh agent', { stage: stageName });
      return;
    }
    return escalate(s, t, `the ${stageName} agent ended twice without calling the report tool`, now, 'agent');
  }

  t.lastSummary = report.file;
  log(t, now, 'agent', `reported ${report.outcome}`, { stage: stageName, detail: report.summary.slice(0, 300) });
  if (report.outcome === 'escalate') return escalate(s, t, report.summary, now, 'agent');
  if (step.kind === 'resolve') return goTo(s, t, 'merge', now, 'agent');
  if (isPrStage(s.config, step.stage)) return onPrAnswer(s, t, report, now);

  const stage = s.config.stages[step.stage];
  if (!stage || stage.kind !== 'agent') return escalate(s, t, `stage ${step.stage} is not an agent stage`, now, 'scheduler');
  const target = stage.next ?? stage.outcomes?.[report.outcome];
  if (!target) return escalate(s, t, `stage ${step.stage} has no route for outcome "${report.outcome}"`, now, 'scheduler');
  if (s.config.stages[target] && (t.visits[target] ?? 0) > 0) t.lastFailure = report.file;
  goTo(s, t, target, now, 'agent');
}

type GateFailure = { gate: string | null; reason: string; failed?: string[] };
const failedNames = (f: GateFailure) => (f.failed && f.failed.length > 1 ? f.failed.join(', ') : (f.gate ?? 'precheck'));
const failureDetail = (f: GateFailure) =>
  f.failed && f.failed.length > 1 ? `${f.failed.length} gates failed: ${f.failed.join(', ')}` : `${f.gate ?? 'precheck'}: ${f.reason}`;

export function onGatesFinished(s: RunState, iid: string, r: GatesResult, now: number): void {
  const t = ticket(s, iid);
  const step = t.step;
  if (step?.kind !== 'gates') return;
  const stage = s.config.stages[step.stage];
  if (!stage || stage.kind !== 'gate') return escalate(s, t, `stage ${step.stage} is not a gate stage`, now, 'scheduler');
  if (r.status === 'pass') {
    t.lastFailure = null;
    log(t, now, 'gates', 'gates passed', { stage: step.stage });
    const commit = r.commit ?? '';
    if (commit) {
      const prev = t.gatesPassed;
      const gates = prev && prev.commit === commit ? prev.gates : [];
      for (const g of stage.gates) if (!gates.includes(g)) gates.push(g);
      t.gatesPassed = { gates, commit };
    }
    return goTo(s, t, stage.outcomes.pass, now, 'gates');
  }
  t.lastFailure = r.failure.log;
  t.gatesPassed = null;
  const names = failedNames(r.failure);
  log(t, now, 'gates', 'gate failed', { stage: step.stage, detail: failureDetail(r.failure) });
  goTo(s, t, stage.outcomes.fail, now, 'gates', `${names} failed`);
}

export function onMergeFinished(s: RunState, iid: string, r: MergeResult, now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'merge') return;
  s.mergeQueue = s.mergeQueue.filter((x) => x !== iid);
  if (r.status === 'merged') {
    t.mergeCommit = r.commit;
    s.integration.lastMergeHead = r.commit;
    leaveTurn(s, t);
    t.step = { kind: 'finishing', launched: false };
    log(t, now, 'merge', 'merged', { detail: r.commit });
    return;
  }
  if (r.status === 'pr_changed' || (r.status === 'conflict' && prEnabled(s.config))) {
    const why = r.status === 'pr_changed' ? r.reason : `conflicts in ${r.files.join(', ')}`;
    log(t, now, 'merge', 'pull request changed', { detail: why });
    return recheck(s, t, why, now, 'merge');
  }
  if (r.status === 'conflict') return enterResolve(s, t, now, r.files);
  t.lastFailure = r.failure.log;
  t.gatesPassed = null;
  log(t, now, 'merge', 'gate failed at merge', { detail: failureDetail(r.failure) });
  const target = s.config.merge.onGateFail;
  if (!target) return escalate(s, t, `${failedNames(r.failure)} failed at merge and merge.on_gate_fail is not set`, now, 'merge');
  goTo(s, t, target, now, 'merge', `${failedNames(r.failure)} failed at merge`);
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
  const t = ticket(s, iid);
  if (s.status === 'cancelled' || t.status === 'cancelled') return; // The cancel already ended the step.
  // A merged bead is never escalated: the merge is in the integration branch.
  if (t.mergeCommit) {
    t.warnings.push(message);
    return;
  }
  escalate(s, t, message, now, 'scheduler');
}

/** An agent ran past its stage timeout. */
export function onTimeout(s: RunState, iid: string, agentId: string, now: number): void {
  const t = ticket(s, iid);
  const step = t.step;
  if ((step?.kind !== 'agent' && step?.kind !== 'resolve') || step.agentId !== agentId) return;
  escalate(s, t, `the agent ran past its stage timeout`, now, 'scheduler');
}

export type LiveAgent = { id: string; type: string; description: string };
export type KeptAgent = { iid: string; stage: string | null; agentId: string; startedAt: number | null };

/**
 * After a reload or restart: steps that were mid-process are relaunched. `busy` holds the steps whose work is still
 * running in this session: they are left alone, so their work is not started twice. `agents` are the session's live
 * agents: a step whose agent is among them keeps it, and is returned. An agent that is gone is replaced within the same
 * visit, unless it had reported: then its report is used. With pull requests on, a run saved without a queue gets one.
 */
export function prepareResume(s: RunState, now: number, busy: ReadonlySet<object> = new Set(), agents: LiveAgent[] = []): KeptAgent[] {
  const kept: KeptAgent[] = [];
  if (prEnabled(s.config)) turns(s);
  for (const t of Object.values(s.tickets)) {
    const step = t.step;
    if (!step || busy.has(step)) continue;
    if (step.kind !== 'agent' && step.kind !== 'resolve') {
      step.launched = false;
      continue;
    }
    if (!step.launched) continue;
    const stage = step.kind === 'agent' ? step.stage : null;
    if (!step.agentId) {
      const description = agentDescription(t, stage, step.visit);
      const found = agents.find((a) => a.type.startsWith('inflow:') && a.description === description && !s.abandonedAgents.includes(a.id));
      if (found) onAgentSpawned(s, t.iid, found.id);
    }
    const agentId = step.agentId;
    if (agentId && agents.some((a) => a.id === agentId)) {
      kept.push({ iid: t.iid, stage, agentId, startedAt: step.startedAt });
    } else if (agentId && s.reports[agentId]) {
      onAgentFinished(s, agentId, now, false);
    } else {
      if (agentId) {
        s.remindQueue = (s.remindQueue ?? []).filter((id) => id !== agentId);
        s.abandonedAgents.push(agentId);
      }
      step.launched = false;
      step.agentId = null;
      step.interrupted = true;
      t.guidance ??= step.guidance ?? null;
      log(t, now, 'scheduler', 'agent was interrupted; starting a new one', { stage: stage ?? 'resolve_conflicts' });
    }
  }
  s.status = 'running';
  return kept;
}

/**
 * Take back what `schedule` just launched, because the state could not be saved and the actions will not run.
 * A start puts the bead back to waiting; reminders and stops go back on their queues; any other step is unlaunched.
 */
export function undoLaunch(s: RunState, actions: Action[]): void {
  for (const a of actions) {
    if (a.kind === 'remind') {
      (s.remindQueue ??= []).push(a.agentId);
    } else if (a.kind === 'stop') {
      (s.stopQueue ??= []).push(a.agentId);
    } else {
      const t = s.tickets[a.iid];
      if (!t) continue;
      if (a.kind === 'start') {
        t.status = 'waiting';
        t.step = null;
        if (t.history[t.history.length - 1]?.event === 'started') t.history.pop();
      } else if (t.step) {
        t.step.launched = false;
      }
    }
  }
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
  if (!t) return { ok: false, message: `${iid} is not in this run.` };
  const needsPerson = t.status === 'escalated' ? t.escalation?.needsPerson : undefined;
  if (needsPerson && source === 'main' && d.kind !== 'ask_user' && !t.escalation!.asked) {
    return { ok: false, message: `${iid} needs the person's decision on ${needsPerson.map((f) => f.id).join(', ')}. Call resolve with ask_user, ask the person, then resolve it with their answer. Nothing changed.` };
  }
  if (d.kind === 'drop') return drop(s, iid, { dependents: d.dependents, reason: d.reason ?? 'dropped at escalation' }, now, source);
  if (t.status !== 'escalated' && t.status !== 'blocked') {
    const by = t.resolution ? ` by ${SOURCE_NAMES[t.resolution.by]} (${t.resolution.decision})` : '';
    return { ok: false, message: `${iid} is ${t.status}, not escalated: already resolved${by}. Nothing changed.` };
  }
  const failedStep = t.status === 'escalated' ? t.escalation?.failedStep : undefined;
  if (d.kind === 'approve' && !failedStep) {
    return { ok: false, message: `${iid} has no failed no-mistakes step to approve. Nothing changed.` };
  }
  if (d.kind === 'ask_user') {
    log(t, now, source, 'asked the person', { detail: d.question });
    if (needsPerson) t.escalation!.asked = true;
    return { ok: true, message: `${iid} stays escalated until the person decides.` };
  }
  const stage = t.escalation?.stage ?? null;
  const record = () => {
    t.resolution = { by: source, decision: d.kind, at: now };
    log(t, now, source, `resolved: ${d.kind}`, { detail: ('guidance' in d ? d.guidance : d.kind === 'approve' ? d.reason : undefined)?.slice(0, 300) });
  };
  if (d.kind === 'block') {
    record();
    t.escalation = null;
    goTo(s, t, 'blocked', now, source, d.reason);
    return { ok: true, message: `${iid} is blocked. The run can't finish until it is retried, sent to a stage or dropped.` };
  }
  let target: string;
  if (d.kind === 'goto') {
    if (d.stage !== 'merge' && !s.config.stages[d.stage] && !isPrStage(s.config, d.stage)) {
      const builtIn = prEnabled(s.config) ? [PULL_REQUEST, 'merge'] : ['merge'];
      return { ok: false, message: `"${d.stage}" is not a stage. Stages: ${[...Object.keys(s.config.stages), ...builtIn].join(', ')}.` };
    }
    target = d.stage;
  } else {
    // retry and approve: the stage it escalated in. Escalated before any stage (setup failed): start over.
    target = stage ?? '';
  }
  record();
  t.escalation = null;
  t.guidance = ('guidance' in d && d.guidance?.trim()) || null;
  if (t.pr) t.pr.rechecks = 0;
  if (t.pr && failedStep) {
    // The latest answer on this step and commit is the one that counts.
    t.pr.decisions = t.pr.decisions.filter((x) => !(x.approved && sameGate(x, failedStep) && (x.head ?? null) === failedStep.head));
  }
  if (d.kind === 'approve') {
    const description = needsPerson?.map((f) => f.description).join('\n') ?? '';
    t.pr!.decisions.push({ id: failedStep!.step, ...failedStep!, description, by: 'person', approved: true, note: d.reason?.trim() || 'no reason given' });
  } else if (needsPerson && t.pr && !(failedStep && !t.pr.gate) && [PULL_REQUEST, s.config.pullRequests.replaces, 'merge'].includes(target)) {
    // Sent to another stage, the code changes first, so the finding is still open if it comes back.
    recordDecisions(t.pr, needsPerson, 'person', () => t.guidance ?? 'retry, with no comment');
  }
  if (!target) {
    leaveStep(s, t);
    t.status = 'waiting';
    t.stage = null;
    return { ok: true, message: `${iid} will start again when a slot is free.` };
  }
  // A person's decision gets one more visit even past max_visits, or it would escalate straight back.
  if (target === 'resolve_conflicts') enterResolve(s, t, now, [], true);
  else goTo(s, t, target, now, source, `resolved: ${d.kind}`, 0, true);
  return { ok: true, message: `${iid} ${d.kind === 'goto' ? 'goes to' : d.kind === 'approve' ? `goes on with its failed ${failedStep!.step} step approved, in` : 'retries'} ${target}.` };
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
  if (!t) return { ok: false, message: `${iid} is not in this run.` };
  if (t.status === 'dropped') return { ok: false, message: `${iid} is already dropped.` };
  if (t.status === 'merged') return { ok: false, message: `${iid} has already merged.` };
  if ((t.step?.kind === 'merge' && t.step.launched) || t.step?.kind === 'finishing') {
    return { ok: false, message: `${iid} is merging right now. Try again once the merge finishes.` };
  }
  const deps = dependentsOf(s, iid);
  if (deps.length && !opts.dependents) {
    return {
      ok: false,
      message: `${deps.map((x) => `${x}`).join(', ')} depend${deps.length === 1 ? 's' : ''} on ${iid}. Say what to do with them: dependents "drop" drops them too, "detach" removes the dependency so they continue.`,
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
    for (const d of deps) dropOne(s.tickets[d]!, `depends on ${iid}, which was dropped`);
  } else if (opts.dependents === 'detach') {
    const detach: string[] = [];
    for (const x of Object.values(s.tickets)) {
      if (x.dependsOn.includes(iid)) {
        x.dependsOn = x.dependsOn.filter((y) => y !== iid);
        (x.detached ??= []).push(iid);
        detach.push(x.iid);
        log(x, now, source, 'dependency removed', { detail: `${iid} was dropped` });
      }
    }
    if (t.step?.kind === 'dropping') t.step.detach = detach;
  }
  const extra = deps.length ? (opts.dependents === 'drop' ? ` Also dropped ${deps.map((x) => `${x}`).join(', ')}.` : ` ${deps.map((x) => `${x}`).join(', ')} no longer wait for it.`) : '';
  return { ok: true, message: `Dropped ${iid}. Its branch is kept.${extra}` };
}

/** A dropped ticket's worktree and label were cleaned up, as far as they could be. */
export function onDropped(s: RunState, iid: string, warnings: string[], now: number): void {
  const t = ticket(s, iid);
  if (t.step?.kind !== 'dropping') return;
  t.step = null;
  t.warnings.push(...warnings);
  log(t, now, 'scheduler', 'cleaned up', { detail: warnings.join('; ') || undefined });
}

/** A person stops an active ticket: its agent or gate is abandoned and it escalates. */
export function stopByPerson(s: RunState, iid: string, now: number, source: Source): Outcome {
  const t = s.tickets[iid];
  if (!t) return { ok: false, message: `${iid} is not in this run.` };
  if (t.status !== 'active') return { ok: false, message: `${iid} is ${t.status}, not active.` };
  escalate(s, t, 'stopped by person', now, source);
  return { ok: true, message: `Stopped ${iid}; it is escalated until you decide.` };
}

/** A bead the cancel must clean up: its pull request (when it has one), worktree, branch and bead. */
export type Discard = { iid: string; pr: boolean };

export type CancelOutcome = Outcome & {
  /** Agents to stop. */
  agents: string[];
  /** Beads whose worktree may exist now. */
  discard: Discard[];
  /** Beads whose worktree is being created right now: the start cleans them up when it returns. */
  starting: string[];
  /** Tickets to take the in-progress label off. */
  unlabel: string[];
};

/**
 * End the run for good. Every bead that has not merged or been dropped is cancelled; agents are stopped and
 * nothing is scheduled again. Refuses while a merge, a merged bead's finish or a drop's cleanup is under way:
 * the merge is half-pushed, and a drop's bead and label writes would be lost.
 */
export function cancelRun(s: RunState, now: number, source: Source): CancelOutcome {
  const none = { agents: [], discard: [], starting: [], unlabel: [] };
  if (s.status !== 'running' && s.status !== 'paused') return { ok: false, message: `Run ${s.runId} is ${s.status}; there is nothing to cancel.`, ...none };
  // A paused run has nothing in flight in this session: a launched step there is left over from the last one.
  const running = s.status === 'running';
  const busy = Object.values(s.tickets).find((t) => (t.step?.kind === 'merge' && t.step.launched) || t.step?.kind === 'finishing' || t.step?.kind === 'dropping');
  if (busy) {
    const what = busy.step!.kind === 'dropping' ? 'being dropped' : 'merging';
    const then = running ? 'once that finishes' : 'after /inflow resume lets it finish';
    return { ok: false, message: `${busy.iid} is ${what}. Try /inflow cancel again ${then}. Nothing changed.`, ...none };
  }
  const discard: Discard[] = [];
  const starting: string[] = [];
  const labelled = new Set<string>();
  for (const iid of s.order) {
    const t = ticket(s, iid);
    if (t.status === 'merged' || t.status === 'dropped') continue;
    const started = t.status !== 'waiting' || t.step !== null || t.history.some((h) => h.event === 'started');
    if (running && t.step?.kind === 'starting' && t.step.launched) starting.push(iid);
    else if (started) discard.push({ iid, pr: !!t.pr });
    if (started && t.ticket) labelled.add(t.ticket);
    leaveStep(s, t);
    t.status = 'cancelled';
    t.stage = null;
    t.escalation = null;
    log(t, now, source, 'cancelled', { detail: 'the run was cancelled' });
  }
  const agents = [...new Set(s.stopQueue ?? [])];
  s.stopQueue = [];
  s.remindQueue = [];
  s.mergeQueue = [];
  if (s.prQueue) s.prQueue = [];
  s.status = 'cancelled';
  s.completedAt = now;
  const n = discard.length + starting.length;
  return {
    ok: true,
    message: `Cancelled run ${s.runId}.${n ? '' : ' No bead had started, so there was nothing to clean up.'}`,
    agents,
    discard,
    starting,
    unlabel: [...labelled],
  };
}

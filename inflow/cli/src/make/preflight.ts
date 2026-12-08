// `inflow make preflight`: everything that must hold before /inflow:make starts a run. It reports every
// problem it can find and changes nothing, except installing inflow's own copy of bd when it is missing.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { dataDirFromEnv, ensureBd } from '../bd/install.ts';
import { bdRunner, dbState, describeForeign, type BdRunner } from '../bd/run.ts';
import { loadConfig, type Config, type Problem } from '../config.ts';
import { InflowError } from '../errors.ts';
import { exec } from '../exec.ts';
import { currentBranch, headCommit, isIgnored, mergeInProgress, trackedChanges } from '../git.ts';
import { DROPPED_LABEL, listPlans, loadPlan, planHash, planProblems, topoOrder, type Bead, type BeadModel, type Plan } from '../plan/model.ts';
import { makePullRequestHost } from '../pr/index.ts';
import { compareIntegration } from '../pr/remote.ts';
import { activeRun } from '../run-marker.ts';
import { describeTracker, makeTracker, type Detected } from '../tracker/index.ts';

export type RunBead = {
  id: string;
  title: string;
  /** Ids of beads in this run it waits for. */
  dependsOn: string[];
  model: BeadModel;
  modelReason: string;
  /** Tracker ticket key (group/repo#12) and URL, when the bead comes from a ticket. */
  ticket: string | null;
  ticketUrl: string;
  /** Status in beads before the run: open, or in_progress left by a run that never finished. */
  status: string;
};

export type MakePreflight = {
  ok: boolean;
  /** What to tell the person first when the plan itself is missing or unapproved. */
  next: 'install_bd' | 'plan' | 'approve' | 'fix' | null;
  problems: string[];
  warnings: string[];
  integration: { root: string; branch: string; head: string } | null;
  epic: { id: string; title: string } | null;
  /** Beads this run will make, in dependency order. */
  beads: RunBead[];
  /** Beads that can start at once. */
  ready: string[];
  /** Beads left out: dropped in an earlier run, or waiting on one that was. */
  excluded: { id: string; title: string; reason: string }[];
  /** Tickets with a bead in this run, and whether some bead of the ticket stays open outside it. */
  tickets: { key: string; url: string; beads: string[]; openElsewhere: boolean }[];
  tracker: Detected | null;
  /** Set only when pull_requests is enabled. sync is what starting does to the integration branch. */
  pullRequests: {
    project: string;
    defaultBranch: string;
    /** Whether a final pull request into the default branch follows (the integration branch is not the default). */
    finalPr: boolean;
    sync: { action: 'nothing' | 'push_new' | 'push' | 'fast_forward'; commits: number };
    /** Set when GitHub's branch rules or protection may refuse a direct push to the integration branch. */
    branchWarning: string | null;
  } | null;
  config: Config | null;
  configErrors: Problem[];
};

const PLAN_FIRST = 'Run /inflow:plan first: make only runs a plan you have approved.';

function empty(): MakePreflight {
  return { ok: false, next: null, problems: [], warnings: [], integration: null, epic: null, beads: [], ready: [], excluded: [], tickets: [], tracker: null, pullRequests: null, config: null, configErrors: [] };
}

function done(r: MakePreflight): MakePreflight {
  r.ok = r.problems.length === 0;
  if (r.ok) r.next = null;
  else if (!r.next) r.next = 'fix';
  return r;
}

/** The plan make would run: the one named, or the only approved plan with open work. */
function pickPlan(bd: BdRunner, epic: string | undefined, r: MakePreflight): Plan | null {
  if (epic) {
    try {
      return loadPlan(bd, epic);
    } catch (e) {
      r.problems.push(`${(e as Error).message}. ${PLAN_FIRST}`);
      r.next = 'plan';
      return null;
    }
  }
  const open = listPlans(bd)
    .filter((e) => e.status !== 'closed')
    .map((e) => loadPlan(bd, e.id))
    // Dropped beads count as open work here, so the person hears which beads were left out and why.
    .filter((p) => p.beads.some((b) => b.status !== 'closed'));
  if (!open.length) {
    r.problems.push(`There is no plan with open work in this repository. ${PLAN_FIRST}`);
    r.next = 'plan';
    return null;
  }
  const approved = open.filter((p) => p.epic.approved);
  if (approved.length === 1) return approved[0]!;
  if (approved.length > 1) {
    r.problems.push(`There are ${approved.length} approved plans with open work. Name one: /inflow:make <epic id>. ${approved.map((p) => `${p.epic.id} (${p.epic.title})`).join(', ')}`);
    r.next = 'fix';
    return null;
  }
  // Only unapproved plans: report the first; the check below says so.
  return open[0]!;
}

export async function makePreflight(repo: string, opts: { epic?: string; dataDir?: string } = {}): Promise<MakePreflight> {
  const r = empty();

  // 1. bd, and a beads database inflow may use.
  try {
    await ensureBd({ dataDir: opts.dataDir ?? dataDirFromEnv() });
  } catch (e) {
    r.problems.push(`inflow could not install its copy of bd, so nothing was started: ${(e as Error).message}`);
    r.next = 'install_bd';
    return done(r);
  }
  const db = dbState(repo);
  if (db.kind === 'missing') {
    r.problems.push(`This repository has no beads database yet. ${PLAN_FIRST}`);
    r.next = 'plan';
    return done(r);
  }
  if (db.kind === 'foreign') {
    r.problems.push(describeForeign(db));
    return done(r);
  }
  const bd = bdRunner(repo, { dataDir: opts.dataDir });

  // 2. An approved plan with open work, unchanged since approval.
  const plan = pickPlan(bd, opts.epic, r);
  if (!plan) return done(r);
  r.epic = { id: plan.epic.id, title: plan.epic.title };
  if (plan.epic.status === 'closed') {
    r.problems.push(`Plan ${plan.epic.id} is closed. ${PLAN_FIRST}`);
    r.next = 'plan';
    return done(r);
  }
  if (!plan.epic.approved) {
    r.problems.push(`Plan ${plan.epic.id} (${plan.epic.title}) is not approved. Run /inflow:plan to review and approve it.`);
    r.next = 'approve';
    return done(r);
  }
  if (plan.epic.approvedHash !== planHash(plan)) {
    r.problems.push(`Plan ${plan.epic.id} changed after it was approved. Run /inflow:plan to review and approve it again.`);
    r.next = 'approve';
    return done(r);
  }
  for (const p of planProblems(plan)) r.problems.push(`plan ${plan.epic.id}: ${p}`);
  selectBeads(bd, plan, r);
  if (!r.beads.length && !r.problems.length) {
    r.problems.push(`Plan ${plan.epic.id} has no open work${r.excluded.length ? ' that can run; every open bead was dropped or waits on one that was' : ''}. ${PLAN_FIRST}`);
    r.next = 'plan';
  }

  // 3. Config and the integration checkout.
  try {
    const v = loadConfig(repo);
    r.config = v.config;
    r.configErrors = v.errors;
    r.warnings.push(...v.warnings.map((w) => `${w.path}: ${w.message}`));
    if (!v.config) r.problems.push(`.claude/inflow.yaml has ${v.errors.length} problem(s); run /inflow check`);
  } catch (e) {
    r.problems.push(e instanceof InflowError && e.kind === 'config_missing' ? 'There is no .claude/inflow.yaml yet. Run /inflow init.' : (e as Error).message);
  }
  const branch = currentBranch(repo);
  if (!branch) r.problems.push('the checkout is on a detached HEAD; check out the branch to merge into');
  if (mergeInProgress(repo)) r.problems.push('the checkout has an unfinished merge');
  const dirty = trackedChanges(repo);
  if (dirty.length) r.problems.push(`the checkout has uncommitted changes to ${dirty.length} tracked file(s)`);
  if (branch) r.integration = { root: repo, branch, head: headCommit(repo) };
  if (r.config) {
    for (const path of [join('.claude', 'inflow-runs', 'x'), join(r.config.worktree.root, 'x')]) {
      if (!isIgnored(repo, path)) r.warnings.push(`${join(path, '..')} is not gitignored`);
    }
  }

  // 3b. Pull requests: only when the workflow asks for them. Reads GitHub and fetches; changes nothing.
  if (r.config?.pullRequests.enabled) pullRequestChecks(repo, r.config, branch, r);

  // 4. One run per repository, across its worktrees.
  const active = activeRun(repo);
  if (active) r.problems.push(`run ${active.runId} is already active in this repository (${active.root})`);

  // 5. Tracker, only when some bead has a ticket.
  if (r.tickets.length && r.config) {
    try {
      const tracker = makeTracker(repo, r.config);
      r.tracker = describeTracker(tracker);
      tracker.checkAuth();
      const missing = tracker.missingLabels([r.config.tracker.labels.inProgress, r.config.tracker.labels.done]);
      for (const label of missing) r.problems.push(`the label "${label}" does not exist in ${tracker.project}`);
    } catch (e) {
      r.problems.push((e as Error).message);
    }
  }
  return done(r);
}

function onPath(bin: string): boolean {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      // Keep looking.
    }
  }
  return false;
}

/** The pull_requests checks of the preflight. Exported for tests. */
export function pullRequestChecks(repo: string, config: Config, branch: string | null, r: MakePreflight) {
  let project = '';
  let defaultBranch = '';
  let hostOk = false;
  let branchWarning: string | null = null;
  try {
    const host = makePullRequestHost(repo, config);
    project = host.project;
    const info = host.repoInfo();
    defaultBranch = info.defaultBranch;
    hostOk = true;
    if (!info.canPush) r.problems.push(`gh is signed in, but has no permission to push to ${host.project}`);
    if (branch) branchWarning = host.branchWarning(branch);
  } catch (e) {
    r.problems.push(e instanceof InflowError && e.kind === 'pr_host_unsupported' ? `${e.message}.` : (e as Error).message);
  }
  if (!onPath('no-mistakes')) {
    r.problems.push('no-mistakes is not installed or not on PATH; pull_requests needs it');
  } else if (exec('no-mistakes', ['axi'], { cwd: repo }).code !== 0) {
    r.problems.push('"no-mistakes axi" failed in this repository. Run "no-mistakes init" here first');
  }
  let sync: { action: 'nothing' | 'push_new' | 'push' | 'fast_forward'; commits: number } = { action: 'nothing', commits: 0 };
  if (branch && hostOk) {
    try {
      const c = compareIntegration(repo, branch);
      if (c.state === 'missing') sync = { action: 'push_new', commits: c.ahead };
      else if (c.state === 'ahead') sync = { action: 'push', commits: c.ahead };
      else if (c.state === 'behind') sync = { action: 'fast_forward', commits: c.behind };
      else if (c.state === 'diverged') {
        r.problems.push(`${branch} and origin/${branch} have each gained different commits (${c.ahead} local, ${c.behind} remote). Reconcile them yourself first`);
      }
    } catch (e) {
      r.problems.push((e as Error).message);
    }
  }
  if (hostOk) r.pullRequests = { project, defaultBranch, finalPr: !!branch && branch !== defaultBranch, sync, branchWarning };
}

/** Pick the beads to run, leave out dropped ones and what waits on them, and check outside blockers. */
function selectBeads(bd: BdRunner, plan: Plan, r: MakePreflight) {
  const byId = new Map(plan.beads.map((b) => [b.id, b]));
  const out = new Map<string, string>();
  for (const b of plan.beads) {
    if (b.status !== 'closed' && b.labels.includes(DROPPED_LABEL)) out.set(b.id, 'dropped in an earlier run');
  }
  // Anything waiting, directly or not, on a bead left out is left out too.
  let grew = true;
  while (grew) {
    grew = false;
    for (const b of plan.beads) {
      if (out.has(b.id) || b.status === 'closed') continue;
      const blocker = b.blockedBy.find((d) => out.has(d));
      if (blocker) {
        out.set(b.id, `waits on ${blocker}, which was ${out.get(blocker) === 'dropped in an earlier run' ? 'dropped' : 'left out'}`);
        grew = true;
      }
    }
  }
  const run: Bead[] = plan.beads.filter((b) => b.status !== 'closed' && !out.has(b.id));
  for (const b of plan.beads) if (out.has(b.id)) r.excluded.push({ id: b.id, title: b.title, reason: out.get(b.id)! });
  if (r.excluded.length) r.warnings.push(`${r.excluded.length} bead(s) are left out of this run; re-plan with /inflow:plan to include them`);

  // Blockers outside the plan must be closed.
  for (const b of run) {
    for (const d of b.blockedBy) {
      if (byId.has(d)) continue;
      let status = 'missing';
      try {
        status = (bd.json<any[]>(['show', d])[0]?.status as string) ?? 'missing';
      } catch {
        // Reported as missing.
      }
      if (status !== 'closed') r.problems.push(`${b.id} (${b.title}) waits on ${d}, which is outside the plan and ${status === 'missing' ? 'does not exist' : status}`);
    }
    if (b.status === 'in_progress') r.warnings.push(`${b.id} was left in progress by an earlier run; this run starts it again`);
  }

  const inRun = new Set(run.map((b) => b.id));
  const order = topoOrder(
    run.map((b) => b.id),
    new Map(run.map((b) => [b.id, b.blockedBy.filter((d) => inRun.has(d))])),
  );
  const runById = new Map(run.map((b) => [b.id, b]));
  r.beads = order.map((id) => {
    const b = runById.get(id)!;
    return {
      id,
      title: b.title,
      dependsOn: b.blockedBy.filter((d) => inRun.has(d)),
      model: b.meta.model,
      modelReason: b.meta.model_reason,
      ticket: b.meta.ticket,
      ticketUrl: b.ticketUrl,
      status: b.status,
    };
  });
  r.ready = r.beads.filter((b) => b.dependsOn.length === 0).map((b) => b.id);

  const tickets = new Map<string, MakePreflight['tickets'][number]>();
  for (const b of r.beads) {
    if (!b.ticket) continue;
    const t = tickets.get(b.ticket) ?? { key: b.ticket, url: b.ticketUrl, beads: [], openElsewhere: false };
    t.beads.push(b.id);
    tickets.set(b.ticket, t);
  }
  for (const b of plan.beads) {
    const t = b.meta.ticket ? tickets.get(b.meta.ticket) : undefined;
    if (t && !inRun.has(b.id) && b.status !== 'closed') t.openElsewhere = true;
  }
  r.tickets = [...tickets.values()];
}

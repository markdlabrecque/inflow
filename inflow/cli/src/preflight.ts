import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, type Config, type Problem } from './config.ts';
import { InflowError } from './errors.ts';
import { currentBranch, headCommit, isIgnored, mergeInProgress, trackedChanges } from './git.ts';
import { buildGraph, type GraphResult } from './graph.ts';
import { activeRunFile } from './paths.ts';
import { describeTracker, makeTracker, type Detected } from './tracker/index.ts';

export type PreflightResult = {
  ok: boolean;
  problems: string[];
  warnings: string[];
  integration: { root: string; branch: string; head: string } | null;
  tracker: Detected | null;
  graph: GraphResult | null;
  configErrors: Problem[];
};

/** Every check that must pass before a run starts. Reports all problems it can find instead of stopping at the first. */
export function preflight(opts: { repo: string; tickets: string[]; after?: string[]; ignoreEdges?: string[] }): PreflightResult {
  const { repo } = opts;
  const problems: string[] = [];
  const result: PreflightResult = {
    ok: false,
    problems,
    warnings: [],
    integration: null,
    tracker: null,
    graph: null,
    configErrors: [],
  };

  // 1. Config
  let cfg: Config | null = null;
  try {
    const v = loadConfig(repo);
    cfg = v.config;
    result.configErrors = v.errors;
    result.warnings.push(...v.warnings.map((w) => `${w.path}: ${w.message}`));
    if (!cfg) problems.push(`.claude/inflow.yaml has ${v.errors.length} problem(s); run inflow check`);
  } catch (e) {
    problems.push((e as Error).message);
  }

  // 2. Integration checkout
  const branch = currentBranch(repo);
  if (!branch) problems.push('the checkout is on a detached HEAD; check out the branch to merge into');
  if (mergeInProgress(repo)) problems.push('the checkout has an unfinished merge');
  const dirty = trackedChanges(repo);
  if (dirty.length) problems.push(`the checkout has uncommitted changes to ${dirty.length} tracked file(s)`);
  if (branch) result.integration = { root: repo, branch, head: headCommit(repo) };
  if (cfg) {
    for (const path of [join('.claude', 'inflow-runs', 'x'), join(cfg.worktree.root, 'x')]) {
      if (!isIgnored(repo, path)) result.warnings.push(`${join(path, '..')} is not gitignored`);
    }
  }

  // 7. One run per repository
  const active = activeRunFile(repo);
  if (existsSync(active)) problems.push(`run ${readFileSync(active, 'utf8').trim()} is already active in this repository`);

  if (!cfg) return finish(result);

  // 3–6. Tracker, labels, tickets, graph
  try {
    const tracker = makeTracker(repo, cfg);
    result.tracker = describeTracker(tracker);
    tracker.checkAuth();
    const missing = tracker.missingLabels([cfg.tracker.labels.inProgress, cfg.tracker.labels.done]);
    for (const label of missing) problems.push(`the label "${label}" does not exist in ${tracker.project}`);
    const graph = buildGraph(tracker, { tickets: opts.tickets, after: opts.after, ignoreEdges: opts.ignoreEdges });
    result.graph = graph;
    result.warnings.push(...graph.warnings);
    for (const p of graph.problems) problems.push(describeGraphProblem(p));
  } catch (e) {
    if (!(e instanceof InflowError)) throw e;
    problems.push(e.message);
  }
  if (!opts.tickets.length) problems.push('no tickets given');
  return finish(result);
}

function finish(r: PreflightResult): PreflightResult {
  r.ok = r.problems.length === 0;
  return r;
}

export function describeGraphProblem(p: GraphResult['problems'][number]): string {
  switch (p.kind) {
    case 'not_origin_project':
      return `${p.ticket} is not in the origin project; every ticket in a batch must be`;
    case 'ticket_not_found':
      return `${p.ticket} was not found`;
    case 'ticket_closed':
      return `${p.ticket} is closed`;
    case 'bad_reference':
      return `"${p.value}" is not a ticket reference`;
    case 'after_outside_batch':
      return `--after ${p.edge} names a ticket outside the batch`;
    case 'external_open':
      return `${p.ticket} is blocked by ${p.dependency}, which is open and not in the batch; add it to the batch or pass --ignore-edge`;
    case 'dependency_not_found':
      return `${p.ticket} is blocked by ${p.dependency}, which was not found`;
    case 'cycle':
      return `dependency cycle: ${p.cycle.join(' -> ')}`;
  }
}

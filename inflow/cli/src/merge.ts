import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { InflowError } from './errors.ts';
import { runGates, type GateRunResult } from './gates.ts';
import {
  conflictedFiles,
  currentBranch,
  git,
  gitRaw,
  headCommit,
  headTree,
  isAncestor,
  mergeInProgress,
  resolveCommit,
  trackedChanges,
} from './git.ts';
import { branchName, runDir, beadDir, worktreePath } from './paths.ts';
import { plain } from './plain.ts';
import { adoptPushed } from './pr/adopt.ts';
import { makePullRequestHost } from './pr/index.ts';
import type { PullRequestHost } from './pr/host.ts';
import { findMerge, pushMerge, undoMerge, whyChanged, whyNotAt } from './pr/merge.ts';
import { readPrRecord } from './pr/record.ts';
import { compareIntegration, syncIntegration } from './pr/remote.ts';
import { renderTemplate } from './template.ts';

export type MergeResult =
  | { status: 'merged'; commit: string; tree: string; integrationHead: string; gates: GateRunResult['results'] }
  | { status: 'conflict'; files: string[]; integrationHead: string }
  /** Pull request mode only: nothing was merged, and the bead has to be checked by no-mistakes again. */
  | { status: 'pr_changed'; reason: string }
  | { status: 'gate_failed'; failure: NonNullable<GateRunResult['failure']>; tree: string; results: GateRunResult['results'] };

const MAX_ATTEMPTS = 3;

/**
 * Merge a ticket into the integration branch, one ticket at a time:
 *
 * 1. Merge the integration head into the ticket branch, in the ticket worktree. A conflict stops here.
 * 2. Run every required gate that has no pass recorded for the ticket branch's tree.
 * 3. Confirm the integration head hasn't moved and its checkout is clean. If it moved, start again.
 * 4. git merge --no-ff the ticket branch into the integration branch.
 * 5. Confirm the merge commit's tree is the tree the gates passed on. If not, undo the merge.
 *
 * With pullRequest, mergePullRequest does it instead. A merge an earlier call made is returned, not made again.
 */
export async function mergeTicket(opts: {
  repo: string;
  cfg: Config;
  runId: string;
  ticket: string;
  integrationBranch: string;
  /** From the --pull-request flag, never the workflow file: a merge can change that file during a run. */
  pullRequest?: boolean;
}): Promise<MergeResult> {
  const { repo, cfg, runId, ticket, integrationBranch, pullRequest = false } = opts;
  const lock = join(runDir(repo, runId), 'merge.lock');
  mkdirSync(runDir(repo, runId), { recursive: true });
  removeDeadLock(lock);
  try {
    mkdirSync(lock);
  } catch {
    throw new InflowError('merge_locked', `another merge is running (${lock} exists)`);
  }
  try {
    writeFileSync(join(lock, 'pid'), String(process.pid));
    return await mergeLocked(repo, cfg, runId, ticket, integrationBranch, pullRequest);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Remove the lock of a merge that died, so running it again can finish it. One without a pid file is left alone. */
function removeDeadLock(lock: string) {
  const file = join(lock, 'pid');
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, 'utf8'));
  if (!pid) return;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') rmSync(lock, { recursive: true, force: true });
  }
}

async function mergeLocked(repo: string, cfg: Config, runId: string, ticket: string, integrationBranch: string, pullRequest: boolean): Promise<MergeResult> {
  const branch = branchName(cfg, runId, ticket);
  const worktree = worktreePath(repo, cfg, runId, ticket);
  if (!existsSync(worktree)) throw new InflowError('worktree_missing', `${worktree} does not exist`);
  const beadFile = join(beadDir(repo, runId, ticket), 'bead.json');
  if (!existsSync(beadFile)) throw new InflowError('bead_not_fetched', `${beadFile} is missing; run inflow beads fetch first`);
  const info = JSON.parse(readFileSync(beadFile, 'utf8')) as { id: string; title: string; ticketUrl?: string };

  const message = renderTemplate(cfg.merge.message, {
    'bead.id': info.id,
    'bead.title': plain(info.title),
    'bead.url': info.ticketUrl ?? '',
    branch,
    integration_branch: integrationBranch,
  });
  if (pullRequest) return mergePullRequest({ repo, cfg, runId, ticket, integrationBranch, branch, worktree, message });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    checkIntegrationCheckout(repo, integrationBranch);
    // A merge an earlier call made and the session died before saving it: return it, don't make it twice.
    const made = mergeOfBranch(repo, integrationBranch, branch);
    if (made) return made;
    const integrationHead = resolveCommit(repo, `refs/heads/${integrationBranch}`);

    // 1. Bring the integration head into the ticket branch.
    if (mergeInProgress(worktree)) return { status: 'conflict', files: conflictedFiles(worktree), integrationHead };
    if (!isAncestor(worktree, integrationHead, 'HEAD')) {
      const dirty = trackedChanges(worktree);
      if (dirty.length) {
        const gates = await runGates({ repo, cfg, runId, ticket, gates: [], reuse: true });
        if (gates.failure) return { status: 'gate_failed', failure: gates.failure, tree: '', results: [] };
      }
      const r = gitRaw(worktree, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${integrationBranch} into ${branch}`, integrationHead]);
      if (r.code !== 0) {
        const files = conflictedFiles(worktree);
        if (files.length) return { status: 'conflict', files, integrationHead };
        gitRaw(worktree, ['merge', '--abort']);
        throw new InflowError('merge_failed', `merging ${integrationBranch} into ${branch} failed: ${(r.stderr || r.stdout).trim()}`);
      }
    }

    // 2. Required gates must pass on this exact tree.
    const gates = await runGates({ repo, cfg, runId, ticket, gates: cfg.merge.requiredGates, reuse: true });
    if (gates.failure) return { status: 'gate_failed', failure: gates.failure, tree: gates.tree, results: gates.results };
    const tree = gates.tree;

    // 3. The integration branch must not have moved while the gates ran.
    checkIntegrationCheckout(repo, integrationBranch);
    if (resolveCommit(repo, `refs/heads/${integrationBranch}`) !== integrationHead) continue;

    // 4. Merge.
    mergeInto(repo, integrationBranch, branch, branch, message);

    // 5. The merged content must be exactly what the gates passed on.
    if (headTree(repo) !== tree) {
      git(repo, ['reset', '--hard', integrationHead]);
      throw new InflowError('tree_mismatch', `the merge commit's content differs from what the gates passed on; the merge was undone`);
    }
    return { status: 'merged', commit: headCommit(repo), tree, integrationHead, gates: gates.results };
  }
  throw new InflowError('integration_moving', `${integrationBranch} kept moving during ${MAX_ATTEMPTS} merge attempts`);
}

/** The integration head, when it is already the merge of this branch's tip (second parent, same tree). */
function mergeOfBranch(repo: string, integrationBranch: string, branch: string): MergeResult | null {
  const rev = (r: string) => gitRaw(repo, ['rev-parse', '--verify', '--quiet', r]).stdout.trim();
  const head = rev(`refs/heads/${integrationBranch}`);
  const tip = rev(`refs/heads/${branch}`);
  if (!head || !tip || rev(`${head}^2`) !== tip || rev(`${head}^3`) || rev(`${head}^{tree}`) !== rev(`${tip}^{tree}`)) return null;
  return { status: 'merged', commit: head, tree: rev(`${head}^{tree}`), integrationHead: rev(`${head}^1`), gates: [] };
}

/** git merge --no-ff into the integration branch, which is checked out in repo. */
function mergeInto(repo: string, integrationBranch: string, branch: string, rev: string, message: string) {
  const r = gitRaw(repo, ['merge', '--no-ff', '-m', message, rev]);
  if (r.code === 0) return;
  gitRaw(repo, ['merge', '--abort']);
  throw new InflowError('merge_failed', `merging ${branch} into ${integrationBranch} failed: ${(r.stderr || r.stdout).trim()}`);
}

/**
 * Merge exactly the commit "pr drive" reported ready, and push. It must still be the pull request's latest commit and
 * contain origin's integration branch, so the merge has the same files as the commit that no-mistakes, CI and the gates
 * checked. When either branch moved, nothing is merged and the bead has to be checked again (pr_changed).
 */
async function mergePullRequest(o: { repo: string; cfg: Config; runId: string; ticket: string; integrationBranch: string; branch: string; worktree: string; message: string }): Promise<MergeResult> {
  const { repo, cfg, runId, ticket, integrationBranch, branch, worktree } = o;
  const changed = (reason: string): MergeResult => ({ status: 'pr_changed', reason });
  const host = makePullRequestHost(repo, cfg);
  const { readyHead } = readPrRecord(repo, runId, ticket);
  if (!readyHead) return changed('pr drive has not reported the pull request ready');
  const ready = readyHead.slice(0, 12);

  checkIntegrationCheckout(repo, integrationBranch);
  const made = findMerge(repo, integrationBranch, readyHead);
  if (made) return finishMerge(repo, host, branch, integrationBranch, made, readyHead);
  // Before the sync, so a changed pull request leaves the integration branch alone.
  const before = whyChanged(host, branch, integrationBranch, readyHead);
  if (before) return changed(before);
  syncIntegration(repo, integrationBranch);
  // Origin already had the merge, and GitHub doesn't show it yet.
  const theirs = findMerge(repo, integrationBranch, readyHead);
  if (theirs) return finishMerge(repo, host, branch, integrationBranch, theirs, readyHead);

  const integrationHead = resolveCommit(repo, `refs/heads/${integrationBranch}`);
  const { pushedHead } = adoptPushed({ repo, cfg, runId, bead: ticket, endRun: false });
  if (pushedHead !== readyHead) return changed(`${branch} on origin is ${pushedHead ? `at ${pushedHead.slice(0, 12)}` : 'gone'}, but ${ready} was ready`);
  const elsewhere = whyNotAt(worktree, branch, readyHead);
  if (elsewhere) return changed(elsewhere);
  if (!isAncestor(worktree, integrationHead, readyHead)) return changed(`${integrationBranch} moved: ${ready} does not contain its latest commit`);

  const gates = await runGates({ repo, cfg, runId, ticket, gates: cfg.merge.requiredGates, reuse: true });
  if (gates.failure) return { status: 'gate_failed', failure: gates.failure, tree: gates.tree, results: gates.results };
  if (gates.commit !== readyHead) return changed(`the gates ran on ${gates.commit.slice(0, 12)}, but ${ready} was ready`);

  // Gates can take long enough for either branch to move. The push notices when the integration branch moved on origin.
  checkIntegrationCheckout(repo, integrationBranch);
  if (resolveCommit(repo, `refs/heads/${integrationBranch}`) !== integrationHead) return changed(`${integrationBranch} moved while the gates ran`);
  const after = whyChanged(host, branch, integrationBranch, readyHead);
  if (after) return changed(after);

  mergeInto(repo, integrationBranch, branch, readyHead, o.message);
  if (headTree(repo) !== gates.tree) {
    git(repo, ['reset', '--hard', integrationHead]);
    throw new InflowError('tree_mismatch', `the merge commit's content differs from ${ready}; the merge was undone`);
  }
  const commit = headCommit(repo);
  if (!pushMerge(repo, integrationBranch, commit)) return changed(`${integrationBranch} moved on origin before the merge was pushed`);
  return { status: 'merged', commit, tree: gates.tree, integrationHead, gates: gates.results };
}

/** Return a merge an earlier call made, after pushing it when origin lacks it. */
function finishMerge(repo: string, host: PullRequestHost, branch: string, integrationBranch: string, commit: string, readyHead: string): MergeResult {
  const rev = (r: string) => gitRaw(repo, ['rev-parse', '--verify', '--quiet', r]).stdout.trim();
  const tree = rev(`${commit}^{tree}`);
  const { remoteCommit } = compareIntegration(repo, integrationBranch);
  if (!remoteCommit || !isAncestor(repo, commit, remoteCommit)) {
    // The earlier call may have died before its own check.
    if (rev(`${commit}^2`) !== readyHead || rev(`${readyHead}^{tree}`) !== tree || !isAncestor(repo, `${commit}^1`, readyHead)) {
      // Not undone: it can also be a merge a person made.
      throw new InflowError('tree_mismatch', `${commit.slice(0, 12)} on ${integrationBranch} was not pushed: it is not a merge of exactly ${readyHead.slice(0, 12)}, the commit that was checked`);
    }
    const changed = whyChanged(host, branch, integrationBranch, readyHead);
    if (changed) {
      const problem = undoMerge(repo, integrationBranch, commit);
      if (problem) throw new InflowError('push_refused', `${changed}, and the local merge ${commit.slice(0, 12)} could not be undone: ${problem}`);
      return { status: 'pr_changed', reason: changed };
    }
    if (!pushMerge(repo, integrationBranch, commit)) return { status: 'pr_changed', reason: `${integrationBranch} moved on origin before the merge was pushed` };
  }
  return { status: 'merged', commit, tree, integrationHead: resolveCommit(repo, `${commit}^1`), gates: [] };
}

function checkIntegrationCheckout(repo: string, integrationBranch: string) {
  const branch = currentBranch(repo);
  if (branch !== integrationBranch) {
    throw new InflowError('integration_not_checked_out', `${repo} is on ${branch ?? 'a detached HEAD'}, not ${integrationBranch}`);
  }
  if (mergeInProgress(repo)) throw new InflowError('integration_dirty', `${repo} has an unfinished merge`);
  const dirty = trackedChanges(repo);
  if (dirty.length) throw new InflowError('integration_dirty', `${repo} has uncommitted changes`, dirty);
}

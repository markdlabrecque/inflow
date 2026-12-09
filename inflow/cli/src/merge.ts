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
import { checkWorktree, findMerge, pushMerge, whyChanged } from './pr/merge.ts';
import { readPrRecord, updatePrRecord } from './pr/record.ts';
import { compareIntegration, syncIntegration } from './pr/remote.ts';
import { renderTemplate } from './template.ts';

export type MergeResult =
  | { status: 'merged'; commit: string; tree: string; integrationHead: string; gates: GateRunResult['results'] }
  | { status: 'conflict'; files: string[]; integrationHead: string }
  /** Pull request mode only: nothing was merged, and the pull request has to become ready again. files: the conflicts. */
  | { status: 'pr_changed'; reason: string; files?: string[] }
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
 * With pullRequest it merges only the commit "pr drive" reported ready, levels the integration branch with origin
 * first and pushes it afterwards. A merge an earlier call made is returned, not made again.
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

  const host = pullRequest ? makePullRequestHost(repo, cfg) : null;
  const readyHead = host ? readPrRecord(repo, runId, ticket).readyHead : null;
  if (host && !readyHead) return { status: 'pr_changed', reason: 'pr drive has not reported the pull request ready' };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    checkIntegrationCheckout(repo, integrationBranch);
    if (!host) {
      // A merge an earlier call made and the session died before saving it: return it, don't make it twice.
      const made = mergeOfBranch(repo, integrationBranch, branch);
      if (made) return made;
    }
    if (host && readyHead) {
      const made = findMerge(repo, integrationBranch, readyHead);
      if (made) {
        const existing = finishMerge(repo, integrationBranch, made);
        if (existing) return existing;
        continue;
      }
      // Before the sync, so a changed pull request leaves the integration branch alone.
      const changed = whyChanged(host, branch, integrationBranch, readyHead);
      if (changed) return { status: 'pr_changed', reason: changed };
      syncIntegration(repo, integrationBranch);
      // Origin already had the merge, and GitHub doesn't show it yet.
      if (findMerge(repo, integrationBranch, readyHead)) continue;
    }
    const integrationHead = resolveCommit(repo, `refs/heads/${integrationBranch}`);
    let mergeRev = branch;
    if (host && readyHead) {
      const { pushedHead } = adoptPushed({ repo, cfg, runId, bead: ticket, endRun: false });
      if (pushedHead !== readyHead) {
        return { status: 'pr_changed', reason: `${branch} on origin is ${pushedHead ? `at ${pushedHead.slice(0, 12)}` : 'gone'}, but ${readyHead.slice(0, 12)} was ready` };
      }
      mergeRev = checkWorktree(worktree, branch, readPrRecord(repo, runId, ticket), integrationHead);
    }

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
        if (files.length && host) {
          git(worktree, ['merge', '--abort']);
          return { status: 'pr_changed', reason: `the pull request conflicts with ${integrationBranch}`, files };
        }
        if (files.length) return { status: 'conflict', files, integrationHead };
        gitRaw(worktree, ['merge', '--abort']);
        throw new InflowError('merge_failed', `merging ${integrationBranch} into ${branch} failed: ${(r.stderr || r.stdout).trim()}`);
      }
    }

    if (host) {
      mergeRev = headCommit(worktree);
      // So later calls know this head is inflow's, not work no-mistakes never saw.
      if (mergeRev !== readyHead) updatePrRecord(repo, runId, ticket, { mergeHead: mergeRev }, [mergeRev]);
    }

    // 2. Required gates must pass on this exact tree.
    const gates = await runGates({ repo, cfg, runId, ticket, gates: cfg.merge.requiredGates, reuse: true });
    if (gates.failure) return { status: 'gate_failed', failure: gates.failure, tree: gates.tree, results: gates.results };
    const tree = gates.tree;

    // 3. The integration branch must not have moved while the gates ran.
    checkIntegrationCheckout(repo, integrationBranch);
    if (resolveCommit(repo, `refs/heads/${integrationBranch}`) !== integrationHead) continue;
    if (host && readyHead) {
      // Gates can take long enough for no-mistakes to push again.
      const changed = whyChanged(host, branch, integrationBranch, readyHead);
      if (changed) return { status: 'pr_changed', reason: changed };
    }

    // 4. Merge.
    const message = renderTemplate(cfg.merge.message, {
      'bead.id': info.id,
      'bead.title': plain(info.title),
      'bead.url': info.ticketUrl ?? '',
      branch,
      integration_branch: integrationBranch,
    });
    const r = gitRaw(repo, ['merge', '--no-ff', '-m', message, mergeRev]);
    if (r.code !== 0) {
      gitRaw(repo, ['merge', '--abort']);
      throw new InflowError('merge_failed', `merging ${branch} into ${integrationBranch} failed: ${(r.stderr || r.stdout).trim()}`);
    }

    // 5. The merged content must be exactly what the gates passed on.
    if (headTree(repo) !== tree) {
      git(repo, ['reset', '--hard', integrationHead]);
      throw new InflowError('tree_mismatch', `the merge commit's content differs from what the gates passed on; the merge was undone`);
    }
    const commit = headCommit(repo);
    if (host && !pushMerge(repo, integrationBranch, commit)) continue;
    return { status: 'merged', commit, tree, integrationHead, gates: gates.results };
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

/** Push a merge an earlier call made, when origin lacks it. Null when the remote had moved, so the merge was undone. */
function finishMerge(repo: string, integrationBranch: string, commit: string): MergeResult | null {
  const tree = git(repo, ['rev-parse', `${commit}^{tree}`]);
  const { remoteCommit } = compareIntegration(repo, integrationBranch);
  if (!remoteCommit || !isAncestor(repo, commit, remoteCommit)) {
    // The earlier call may have died before its own check: the gates passed on the content of the second parent.
    if (gitRaw(repo, ['rev-parse', '--verify', '--quiet', `${commit}^2^{tree}`]).stdout.trim() !== tree) {
      // Not undone: it can also be a merge a person made.
      throw new InflowError('tree_mismatch', `${commit.slice(0, 12)} on ${integrationBranch} was not pushed: its content differs from what the gates passed on`);
    }
    if (!pushMerge(repo, integrationBranch, commit)) return null;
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

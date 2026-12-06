import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { InflowError } from './errors.ts';
import type { TicketFile } from './fetch.ts';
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
import { branchName, runDir, ticketDir, worktreePath } from './paths.ts';
import { renderTemplate } from './template.ts';

export type MergeResult =
  | { status: 'merged'; commit: string; tree: string; integrationHead: string; gates: GateRunResult['results'] }
  | { status: 'conflict'; files: string[]; integrationHead: string }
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
 */
export async function mergeTicket(opts: {
  repo: string;
  cfg: Config;
  runId: string;
  ticket: string;
  integrationBranch: string;
}): Promise<MergeResult> {
  const { repo, cfg, runId, ticket, integrationBranch } = opts;
  const lock = join(runDir(repo, runId), 'merge.lock');
  mkdirSync(runDir(repo, runId), { recursive: true });
  try {
    mkdirSync(lock);
  } catch {
    throw new InflowError('merge_locked', `another merge is running (${lock} exists)`);
  }
  try {
    return await mergeLocked(repo, cfg, runId, ticket, integrationBranch);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

async function mergeLocked(repo: string, cfg: Config, runId: string, ticket: string, integrationBranch: string): Promise<MergeResult> {
  const branch = branchName(cfg, runId, ticket);
  const worktree = worktreePath(repo, cfg, runId, ticket);
  if (!existsSync(worktree)) throw new InflowError('worktree_missing', `${worktree} does not exist`);
  const ticketFile = join(ticketDir(repo, runId, ticket), 'ticket.json');
  if (!existsSync(ticketFile)) throw new InflowError('ticket_not_fetched', `${ticketFile} is missing; run inflow tracker fetch first`);
  const info = JSON.parse(readFileSync(ticketFile, 'utf8')) as TicketFile;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    checkIntegrationCheckout(repo, integrationBranch);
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
    const message = renderTemplate(cfg.merge.message, {
      'ticket.ref': info.ref,
      'ticket.title': info.title,
      'ticket.url': info.url,
      branch,
      integration_branch: integrationBranch,
    });
    const r = gitRaw(repo, ['merge', '--no-ff', '-m', message, branch]);
    if (r.code !== 0) {
      gitRaw(repo, ['merge', '--abort']);
      throw new InflowError('merge_failed', `merging ${branch} into ${integrationBranch} failed: ${(r.stderr || r.stdout).trim()}`);
    }

    // 5. The merged content must be exactly what the gates passed on.
    if (headTree(repo) !== tree) {
      git(repo, ['reset', '--hard', integrationHead]);
      throw new InflowError('tree_mismatch', `the merge commit's content differs from what the gates passed on; the merge was undone`);
    }
    return { status: 'merged', commit: headCommit(repo), tree, integrationHead, gates: gates.results };
  }
  throw new InflowError('integration_moving', `${integrationBranch} kept moving during ${MAX_ATTEMPTS} merge attempts`);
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

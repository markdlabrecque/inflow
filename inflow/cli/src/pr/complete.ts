// Whether a merged bead is completed on GitHub and in no-mistakes, and the cleanup that follows.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { git, isAncestor } from '../git.ts';
import { branchName, runDir, worktreePath } from '../paths.ts';
import type { RunState } from '../reconcile.ts';
import { fetchPushed } from './adopt.ts';
import type { PullRequestHost } from './host.ts';
import { makePullRequestHost } from './index.ts';
import { isActive, NoMistakes } from './no-mistakes.ts';
import { readPrRecord } from './record.ts';
import { compareIntegration } from './remote.ts';

export type CompleteResult =
  | { status: 'completed'; /** Why the bead's branch is still on GitHub, or null when it is gone. */ branchKept: string | null; deletedRefs: string[] }
  | { status: 'waiting'; reason: string };

export async function completeBead(opts: { repo: string; cfg: Config; runId: string; bead: string; maxMs?: number; pollMs?: number }): Promise<CompleteResult> {
  const { repo, cfg, runId, bead, maxMs = 60_000, pollMs = 5000 } = opts;
  const began = Date.now();
  const stateFile = join(runDir(repo, runId), 'state.json');
  if (!existsSync(stateFile)) throw new InflowError('state_missing', `${stateFile} does not exist`);
  const integrationBranch = (JSON.parse(readFileSync(stateFile, 'utf8')) as RunState).integration.branch;
  const { readyHead } = readPrRecord(repo, runId, bead);
  if (!readyHead) throw new InflowError('pr_not_ready', `${bead} has no pull request that pr drive reported ready`);
  const branch = branchName(cfg, runId, bead);
  const worktree = worktreePath(repo, cfg, runId, bead);
  const host = makePullRequestHost(repo, cfg);

  /** The integration branch's commit on origin once everything is done, or what is still missing. */
  const look = (): { remote: string } | { reason: string } => {
    const remote = compareIntegration(repo, integrationBranch).remoteCommit;
    if (!remote || !isAncestor(repo, readyHead, remote)) return { reason: `the merge is not on origin's ${integrationBranch} yet` };
    const pr = host.findPullRequest(branch, integrationBranch);
    if (pr?.state !== 'merged') return { reason: pr ? `GitHub shows pull request #${pr.number} as ${pr.state}, not merged` : 'GitHub shows no pull request for the branch' };
    // Without the worktree there is no run to ask about: it is removed only after the bead completed.
    const run = existsSync(worktree) ? new NoMistakes(worktree).status().run : null;
    return run && isActive(run) ? { reason: `no-mistakes run ${run.id} has not ended` } : { remote };
  };

  for (;;) {
    let seen: ReturnType<typeof look>;
    try {
      seen = look();
    } catch (e) {
      if (!(e instanceof InflowError) || e.kind === 'missing_command') throw e;
      seen = { reason: e.message };
    }
    if ('remote' in seen) {
      const branchKept = deleteRemoteBranch(repo, host, branch, seen.remote);
      const deletedRefs = git(repo, ['for-each-ref', '--format=%(refname)', `refs/inflow/${runId}/${bead}/`]).split('\n').filter(Boolean);
      for (const ref of deletedRefs) git(repo, ['update-ref', '-d', ref]);
      return { status: 'completed', branchKept, deletedRefs };
    }
    const left = maxMs - (Date.now() - began);
    if (left <= 0) return { status: 'waiting', reason: seen.reason };
    await sleep(Math.min(pollMs, left));
  }
}

/** The bead is completed either way, so a branch that can't be deleted is reported, not thrown. */
function deleteRemoteBranch(repo: string, host: PullRequestHost, branch: string, integrationCommit: string): string | null {
  try {
    const head = fetchPushed(repo, branch);
    if (!head) return null;
    if (!isAncestor(repo, head, integrationCommit)) return `${branch} has commits on origin that are not in the integration branch`;
    host.deleteBranch(branch);
    return null;
  } catch (e) {
    if (!(e instanceof InflowError)) throw e;
    return e.message;
  }
}

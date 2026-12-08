// What "inflow git merge --pull-request" adds to the normal merge: the checks against the pull request, and the push.
import { InflowError } from '../errors.ts';
import { currentBranch, git, gitRaw, headCommit, isAncestor, mergeInProgress, resolveCommit, trackedChanges } from '../git.ts';
import type { PullRequestHost } from './host.ts';
import type { PrRecord } from './record.ts';
import { compareIntegration, gitNet } from './remote.ts';

/** The commit that brought readyHead into the local integration branch, or null when it isn't in there. */
export function findMerge(repo: string, integrationBranch: string, readyHead: string): string | null {
  const tip = `refs/heads/${integrationBranch}`;
  if (!isAncestor(repo, readyHead, tip)) return null;
  const later = git(repo, ['rev-list', '--first-parent', '--reverse', tip, `^${readyHead}`]).split('\n').filter(Boolean);
  const first = later.find((c) => isAncestor(repo, readyHead, c));
  // No merge when someone fast-forwarded the branch to it.
  return first && !isAncestor(repo, readyHead, `${first}^1`) ? first : readyHead;
}

/** Why the pull request is not the one "pr drive" reported ready, or null when it still is. */
export function whyChanged(host: PullRequestHost, branch: string, integrationBranch: string, readyHead: string): string | null {
  const pr = host.findPullRequest(branch, integrationBranch);
  if (!pr) return `there is no pull request from ${branch} into ${integrationBranch}`;
  if (pr.state !== 'open') return `pull request #${pr.number} is ${pr.state}`;
  if (pr.headSha !== readyHead) return `pull request #${pr.number} is at ${pr.headSha.slice(0, 12)}, but ${readyHead.slice(0, 12)} was ready`;
  return null;
}

/** Return the worktree's HEAD when it holds only readyHead and inflow's own merges of the integration branch. Else throw unseen_work. */
export function checkWorktree(worktree: string, branch: string, rec: PrRecord, integrationHead: string): string {
  const refuse = (why: string, details?: unknown) => new InflowError('unseen_work', `${worktree} can't be merged: ${why}`, details);
  if (currentBranch(worktree) !== branch) throw refuse(`it is not on ${branch}`);
  if (mergeInProgress(worktree)) throw refuse('it has an unfinished merge');
  const dirty = trackedChanges(worktree);
  if (dirty.length) throw refuse('it has uncommitted changes', dirty);
  const head = headCommit(worktree);
  if (!onlyReadyWork(worktree, head, rec, integrationHead)) {
    throw refuse(`${head.slice(0, 12)} has commits no-mistakes never saw`, { head, readyHead: rec.readyHead });
  }
  return head;
}

function onlyReadyWork(worktree: string, head: string, rec: PrRecord, integrationHead: string): boolean {
  const ready = rec.readyHead!;
  if (head === ready) return true;
  if (!isAncestor(worktree, ready, head)) return false;
  if (git(worktree, ['rev-list', '--no-merges', head, `^${ready}`, `^${integrationHead}`])) return false;
  if (head === rec.mergeHead) return true;
  // A call that died between making the merge and saving it. A merge with anything added by hand has another tree.
  const [first, second, ...more] = git(worktree, ['rev-list', '--parents', '-n', '1', head]).split(' ').slice(1);
  if (!first || !second || more.length || (first !== ready && first !== rec.mergeHead) || !isAncestor(worktree, second, integrationHead)) return false;
  const clean = gitRaw(worktree, ['merge-tree', '--write-tree', first, second]);
  return clean.code === 0 && clean.stdout.trim() === git(worktree, ['rev-parse', `${head}^{tree}`]);
}

/**
 * Push a local merge commit to the integration branch on origin, never by force. When the push is refused the local
 * merge is undone: false means the remote had moved, so the caller can try again; otherwise this throws push_refused.
 * When origin can't be reached afterwards the merge stays, because the push may have arrived. Running the merge again
 * then finishes it.
 */
export function pushMerge(repo: string, integrationBranch: string, commit: string): boolean {
  const pushed = gitNet(repo, ['push', 'origin', `${commit}:refs/heads/${integrationBranch}`]);
  if (pushed.code === 0) return true;
  const { remoteCommit } = compareIntegration(repo, integrationBranch);
  if (remoteCommit && isAncestor(repo, commit, remoteCommit)) return true;
  const reason = (pushed.stderr || pushed.stdout).trim();
  const before = resolveCommit(repo, `${commit}^1`);
  // --keep, unlike --hard, spares edits made meanwhile.
  const undone = currentBranch(repo) === integrationBranch && headCommit(repo) === commit ? gitRaw(repo, ['reset', '--keep', before]) : null;
  if (undone?.code !== 0) {
    const problem = undone ? (undone.stderr || undone.stdout).trim() : `${integrationBranch} has changed since`;
    throw new InflowError('push_refused', `origin refused the push to ${integrationBranch} (${reason}), and the local merge ${commit.slice(0, 12)} could not be undone: ${problem}`);
  }
  if (remoteCommit && !isAncestor(repo, remoteCommit, before)) return false;
  throw new InflowError('push_refused', `origin refused the push to ${integrationBranch}, so the local merge was undone: ${reason}`);
}

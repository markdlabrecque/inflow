// What "inflow git merge --pull-request" adds to the normal merge: the checks against the pull request, and the push.
import { InflowError } from '../errors.ts';
import { currentBranch, git, gitRaw, headCommit, isAncestor, mergeInProgress, resolveCommit, trackedChanges } from '../git.ts';
import type { PullRequestHost } from './host.ts';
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

/** Why the pull request is not as "pr drive" reported it ready, with no failing or unfinished check, or null when it still is. */
export function whyChanged(host: PullRequestHost, branch: string, integrationBranch: string, readyHead: string): string | null {
  const pr = host.findPullRequest(branch, integrationBranch);
  if (!pr) return `there is no pull request from ${branch} into ${integrationBranch}`;
  if (pr.state !== 'open') return `pull request #${pr.number} is ${pr.state}`;
  if (pr.headSha !== readyHead) return `pull request #${pr.number} is at ${pr.headSha.slice(0, 12)}, but ${readyHead.slice(0, 12)} was ready`;
  const open = pr.checks.filter((c) => c.state !== 'pass').map((c) => c.name);
  if (open.length) return `checks on pull request #${pr.number} no longer pass: ${open.join(', ')}`;
  return null;
}

/** Why the worktree is not at readyHead, or null when it is. Throws unseen_work when it has uncommitted work. */
export function whyNotAt(worktree: string, branch: string, readyHead: string): string | null {
  const refuse = (why: string, details?: unknown) => new InflowError('unseen_work', `${worktree} can't be merged: ${why}`, details);
  if (currentBranch(worktree) !== branch) throw refuse(`it is not on ${branch}`);
  if (mergeInProgress(worktree)) throw refuse('it has an unfinished merge');
  const dirty = trackedChanges(worktree);
  if (dirty.length) throw refuse('it has uncommitted changes', dirty);
  const head = headCommit(worktree);
  return head === readyHead ? null : `the worktree is at ${head.slice(0, 12)}, but ${readyHead.slice(0, 12)} was ready`;
}

/** Take back a local merge that is the integration branch's tip. Returns why it could not be, or null. */
export function undoMerge(repo: string, integrationBranch: string, commit: string): string | null {
  if (currentBranch(repo) !== integrationBranch || headCommit(repo) !== commit) return `${integrationBranch} has changed since`;
  // --keep, unlike --hard, spares edits made meanwhile.
  const r = gitRaw(repo, ['reset', '--keep', resolveCommit(repo, `${commit}^1`)]);
  return r.code === 0 ? null : (r.stderr || r.stdout).trim();
}

/**
 * Push a local merge commit to the integration branch on origin, never by force. When the push is refused the local
 * merge is undone: false means the remote had moved, so the bead must be checked again; otherwise this throws push_refused.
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
  const problem = undoMerge(repo, integrationBranch, commit);
  if (problem) {
    throw new InflowError('push_refused', `origin refused the push to ${integrationBranch} (${reason}), and the local merge ${commit.slice(0, 12)} could not be undone: ${problem}`);
  }
  if (remoteCommit && !isAncestor(repo, remoteCommit, before)) return false;
  throw new InflowError('push_refused', `origin refused the push to ${integrationBranch}, so the local merge was undone: ${reason}`);
}

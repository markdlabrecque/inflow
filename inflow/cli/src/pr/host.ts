// What inflow needs from a code host to publish work as pull requests. Every host call goes through
// this interface, so a second host (GitLab) can be added beside GitHub. Later beads add methods.

export type RepoInfo = { defaultBranch: string; canPush: boolean };

export type PullRequestCheck = { name: string; state: 'pass' | 'pending' | 'fail' };

export type PullRequest = {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  headSha: string;
  /** unknown: the host is still working it out. */
  mergeable: 'yes' | 'conflict' | 'unknown';
  checks: PullRequestCheck[];
};

export type PullRequestComment = { id: number; body: string };

export interface PullRequestHost {
  readonly provider: 'github';
  readonly host: string;
  readonly project: string;
  /** The default branch and whether the signed-in person may push. Throws when not signed in. */
  repoInfo(): RepoInfo;
  /** A sentence when the host's branch rules or protection may refuse a direct push to the branch, else null. */
  branchWarning(branch: string): string | null;
  /** The pull request from branch into base: the open one, else the newest closed or merged one, else null. */
  findPullRequest(branch: string, base: string): PullRequest | null;
  /** The pull request's description. */
  readDescription(number: number): string;
  /** Every comment on the pull request. */
  listComments(number: number): PullRequestComment[];
  /** Add a comment, or replace the body of the one with existingId. Returns the comment's id. */
  writeComment(number: number, body: string, existingId: number | null): number;
  /** Close an open pull request with a comment. Its branch stays. */
  closePullRequest(number: number, comment: string): void;
  /** Open a pull request from head into base. */
  openPullRequest(o: { title: string; body: string; head: string; base: string }): { number: number; url: string };
  /** Replace the pull request's description. */
  updateDescription(number: number, body: string): void;
  /**
   * Comment on an issue of project (owner/repo) and close it. An issue that is already closed is left alone, and the
   * same comment is never posted twice. Returns what was done.
   */
  commentAndCloseIssue(project: string, number: number, comment: string): 'closed' | 'already_closed';
  /** Delete a branch on the host. Harmless when it is already gone. */
  deleteBranch(branch: string): void;
}

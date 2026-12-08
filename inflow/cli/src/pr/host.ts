// What inflow needs from a code host to publish work as pull requests. Every host call goes through
// this interface, so a second host (GitLab) can be added beside GitHub. Later beads add methods.

export type RepoInfo = { defaultBranch: string; canPush: boolean };

export interface PullRequestHost {
  readonly provider: 'github';
  readonly host: string;
  readonly project: string;
  /** The default branch and whether the signed-in person may push. Throws when not signed in. */
  repoInfo(): RepoInfo;
  /** A sentence when the host's branch rules or protection may refuse a direct push to the branch, else null. */
  branchWarning(branch: string): string | null;
}

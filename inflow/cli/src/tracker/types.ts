export type IssueRef = { project: string; iid: number };

export type Comment = { author: string; createdAt: string; body: string };

export type Issue = {
  project: string;
  iid: number;
  title: string;
  description: string;
  state: 'open' | 'closed';
  labels: string[];
  url: string;
  comments: Comment[];
};

export interface Tracker {
  readonly provider: 'gitlab' | 'github' | 'fake';
  readonly host: string;
  /** The origin project, as group/repo. */
  readonly project: string;
  /** Throws tracker_auth when the CLI is not signed in. */
  checkAuth(): void;
  /** Throws issue_not_found when the issue doesn't exist. */
  getIssue(ref: IssueRef, opts?: { comments?: boolean }): Issue;
  /** Native "blocked by" links. Empty when the tracker or tier doesn't support them. */
  blockedBy(ref: IssueRef): IssueRef[];
  /** The names that don't exist as labels in the origin project. */
  missingLabels(names: string[]): string[];
  setLabels(ref: IssueRef, add: string[], remove: string[]): void;
}

export const refKey = (r: IssueRef) => `${r.project}#${r.iid}`;

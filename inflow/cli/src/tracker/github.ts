import { exec } from '../exec.ts';
import { InflowError } from '../errors.ts';
import { cliApi, cliApiAll } from './cli-api.ts';
import { parseRef } from './refs.ts';
import { refKey, type Issue, type IssueRef, type Tracker } from './types.ts';

export class GitHubTracker implements Tracker {
  readonly provider = 'github' as const;
  readonly host: string;
  readonly project: string;

  constructor(host: string, project: string) {
    this.host = host;
    this.project = project;
  }

  checkAuth(): void {
    const r = exec('gh', ['auth', 'status', '--hostname', this.host]);
    if (r.code !== 0) {
      throw new InflowError('tracker_auth', `gh is not signed in to ${this.host}. Run: gh auth login --hostname ${this.host}`);
    }
  }

  getIssue(ref: IssueRef, opts: { comments?: boolean } = {}): Issue {
    const path = `repos/${ref.project}/issues/${ref.iid}`;
    const i = cliApi('gh', this.host, path, { allow404: true });
    if (!i) throw new InflowError('issue_not_found', `${refKey(ref)} was not found`);
    if (i.pull_request) throw new InflowError('not_an_issue', `${refKey(ref)} is a pull request, not an issue`);
    const comments = opts.comments
      ? cliApiAll('gh', this.host, `${path}/comments`).map((c) => ({
          author: c.user?.login ?? '',
          createdAt: c.created_at ?? '',
          body: c.body ?? '',
        }))
      : [];
    return {
      project: ref.project,
      iid: ref.iid,
      title: i.title ?? '',
      description: i.body ?? '',
      state: i.state === 'closed' ? 'closed' : 'open',
      labels: (Array.isArray(i.labels) ? i.labels : []).map((l: unknown) =>
        typeof l === 'string' ? l : ((l as { name?: string }).name ?? ''),
      ),
      url: i.html_url ?? '',
      comments,
    };
  }

  blockedBy(ref: IssueRef): IssueRef[] {
    let deps: unknown;
    try {
      deps = cliApi('gh', this.host, `repos/${ref.project}/issues/${ref.iid}/dependencies/blocked_by?per_page=100`, {
        allow404: true,
      });
    } catch {
      return [];
    }
    if (!Array.isArray(deps)) return [];
    return deps
      .filter((d) => typeof d.html_url === 'string')
      .map((d) => parseRef(d.html_url, ref.project))
      .filter((r): r is IssueRef => r !== null);
  }

  missingLabels(names: string[]): string[] {
    return names.filter(
      (name) => cliApi('gh', this.host, `repos/${this.project}/labels/${encodeURIComponent(name)}`, { allow404: true }) === null,
    );
  }

  updateDescription(ref: IssueRef, description: string): void {
    cliApi('gh', this.host, `repos/${ref.project}/issues/${ref.iid}`, { method: 'PATCH', fields: [['body', description]] });
  }

  createIssue(title: string, description: string): Issue {
    const i = cliApi('gh', this.host, `repos/${this.project}/issues`, { method: 'POST', fields: [['title', title], ['body', description]] });
    if (!i?.number) throw new InflowError('tracker_failed', `creating an issue in ${this.project} returned no issue number`);
    return this.getIssue({ project: this.project, iid: Number(i.number) });
  }

  setLabels(ref: IssueRef, add: string[], remove: string[]): void {
    const base = `repos/${ref.project}/issues/${ref.iid}/labels`;
    if (add.length) {
      cliApi('gh', this.host, base, { method: 'POST', fields: add.map((name) => ['labels[]', name] as [string, string]) });
    }
    for (const name of remove) {
      cliApi('gh', this.host, `${base}/${encodeURIComponent(name)}`, { method: 'DELETE', allow404: true });
    }
  }
}

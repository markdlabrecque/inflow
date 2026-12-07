import { exec } from '../exec.ts';
import { InflowError } from '../errors.ts';
import { cliApi, cliApiAll } from './cli-api.ts';
import { parseRef } from './refs.ts';
import { refKey, type Issue, type IssueRef, type Tracker } from './types.ts';

export class GitLabTracker implements Tracker {
  readonly provider = 'gitlab' as const;
  readonly host: string;
  readonly project: string;

  constructor(host: string, project: string) {
    this.host = host;
    this.project = project;
  }

  private base(project: string) {
    return `projects/${encodeURIComponent(project)}`;
  }

  checkAuth(): void {
    const r = exec('glab', ['auth', 'status', '--hostname', this.host]);
    if (r.code !== 0) {
      throw new InflowError('tracker_auth', `glab is not signed in to ${this.host}. Run: glab auth login --hostname ${this.host}`);
    }
  }

  getIssue(ref: IssueRef, opts: { comments?: boolean } = {}): Issue {
    const path = `${this.base(ref.project)}/issues/${ref.iid}`;
    const i = cliApi('glab', this.host, path, { allow404: true });
    if (!i) throw new InflowError('issue_not_found', `${refKey(ref)} was not found`);
    const comments = opts.comments
      ? cliApiAll('glab', this.host, `${path}/notes?sort=asc&order_by=created_at`)
          .filter((n) => !n.system)
          .map((n) => ({ author: n.author?.username ?? '', createdAt: n.created_at ?? '', body: n.body ?? '' }))
      : [];
    return {
      project: ref.project,
      iid: ref.iid,
      title: i.title ?? '',
      description: i.description ?? '',
      state: i.state === 'closed' ? 'closed' : 'open',
      labels: Array.isArray(i.labels) ? i.labels : [],
      url: i.web_url ?? '',
      comments,
    };
  }

  blockedBy(ref: IssueRef): IssueRef[] {
    let links: unknown;
    try {
      links = cliApi('glab', this.host, `${this.base(ref.project)}/issues/${ref.iid}/links`, { allow404: true });
    } catch {
      return [];
    }
    if (!Array.isArray(links)) return [];
    return links
      .filter((l) => l.link_type === 'is_blocked_by' && typeof l.web_url === 'string')
      .map((l) => parseRef(l.web_url, ref.project))
      .filter((r): r is IssueRef => r !== null);
  }

  missingLabels(names: string[]): string[] {
    return names.filter(
      (name) => cliApi('glab', this.host, `${this.base(this.project)}/labels/${encodeURIComponent(name)}`, { allow404: true }) === null,
    );
  }

  updateDescription(ref: IssueRef, description: string): void {
    cliApi('glab', this.host, `${this.base(ref.project)}/issues/${ref.iid}`, { method: 'PUT', fields: [['description', description]] });
  }

  createIssue(title: string, description: string): Issue {
    const i = cliApi('glab', this.host, `${this.base(this.project)}/issues`, {
      method: 'POST',
      fields: [['title', title], ['description', description]],
    });
    if (!i?.iid) throw new InflowError('tracker_failed', `creating an issue in ${this.project} returned no issue number`);
    return this.getIssue({ project: this.project, iid: Number(i.iid) });
  }

  setLabels(ref: IssueRef, add: string[], remove: string[]): void {
    const fields: [string, string][] = [];
    if (add.length) fields.push(['add_labels', add.join(',')]);
    if (remove.length) fields.push(['remove_labels', remove.join(',')]);
    if (!fields.length) return;
    cliApi('glab', this.host, `${this.base(ref.project)}/issues/${ref.iid}`, { method: 'PUT', fields });
  }
}

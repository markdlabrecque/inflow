import { exec } from '../exec.ts';
import { InflowError } from '../errors.ts';
import { cliApi, cliApiAll } from '../tracker/cli-api.ts';
import type { PullRequest, PullRequestCheck, PullRequestComment, PullRequestHost, RepoInfo } from './host.ts';

const RULE_WARNING_TYPES = ['pull_request', 'required_status_checks', 'update'];

const PR_FIELDS = 'number,url,state,headRefOid,mergeable,statusCheckRollup,isCrossRepository';
const PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];

/**
 * Check runs and commit statuses as pass, pending or fail. A cancelled run is left out when a later run of the same
 * job exists (a workflow's concurrency setting cancels the older one). Nothing else is merged by name: the same job
 * can run for both push and pull_request, and one passing must not hide the other failing.
 */
export function readChecks(rollup: any[]): PullRequestCheck[] {
  const key = (c: any) => `${c.workflowName ?? ''}/${c.name}`;
  const replaced = (c: any) =>
    c.conclusion === 'CANCELLED' && rollup.some((o) => o !== c && o.name && key(o) === key(c) && String(o.startedAt ?? '') > String(c.startedAt ?? ''));
  return rollup
    .filter((c) => !replaced(c))
    .map((c) => {
      if (c.state !== undefined) {
        // A commit status.
        const state = c.state === 'SUCCESS' ? 'pass' : c.state === 'PENDING' || c.state === 'EXPECTED' ? 'pending' : 'fail';
        return { name: String(c.context ?? ''), state };
      }
      return { name: String(c.name ?? ''), state: c.status !== 'COMPLETED' ? 'pending' : PASSED.includes(c.conclusion) ? 'pass' : 'fail' };
    });
}

export class GitHubPullRequestHost implements PullRequestHost {
  readonly provider = 'github' as const;
  readonly host: string;
  readonly project: string;

  constructor(host: string, project: string) {
    this.host = host;
    this.project = project;
  }

  repoInfo(): RepoInfo {
    const auth = exec('gh', ['auth', 'status', '--hostname', this.host]);
    if (auth.code !== 0) {
      throw new InflowError('pr_auth', `gh is not signed in to ${this.host}. Run: gh auth login --hostname ${this.host}`);
    }
    const repo = cliApi('gh', this.host, `repos/${this.project}`);
    return { defaultBranch: String(repo?.default_branch ?? ''), canPush: repo?.permissions?.push === true };
  }

  branchWarning(branch: string): string | null {
    const enc = encodeURIComponent(branch);
    const reasons: string[] = [];
    try {
      const b = cliApi('gh', this.host, `repos/${this.project}/branches/${enc}`, { allow404: true });
      if (!b) return null;
      if (b.protected === true) reasons.push('the branch is protected');
    } catch {
      return null;
    }
    try {
      const rules = cliApi('gh', this.host, `repos/${this.project}/rules/branches/${enc}`, { allow404: true });
      if (Array.isArray(rules)) {
        const types = [...new Set(rules.map((r: any) => String(r?.type)).filter((t) => RULE_WARNING_TYPES.includes(t)))];
        if (types.length) reasons.push(`branch rules apply (${types.join(', ')})`);
      }
    } catch {
      // No warning from a failed rules call.
    }
    if (!reasons.length) return null;
    return `GitHub may refuse a direct push to ${branch}: ${reasons.join('; ')}.`;
  }

  findPullRequest(branch: string, base: string): PullRequest | null {
    const args = ['pr', 'list', '--repo', `${this.host}/${this.project}`, '--head', branch, '--base', base, '--state', 'all', '--json', PR_FIELDS];
    const r = exec('gh', args, { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeoutMs: 60_000 });
    if (r.code !== 0) throw new InflowError('pr_lookup_failed', `gh pr list for ${branch} failed: ${(r.stderr || r.stdout).trim()}`);
    let found: any[];
    try {
      found = JSON.parse(r.stdout);
    } catch {
      throw new InflowError('pr_lookup_failed', `gh pr list for ${branch} returned something other than JSON`);
    }
    // A fork can have a branch of the same name; its pull request is not ours.
    const own = found.filter((p) => !p.isCrossRepository).sort((a, b) => b.number - a.number);
    const p = own.find((x) => x.state === 'OPEN') ?? own[0];
    if (!p) return null;
    return {
      number: p.number,
      url: p.url,
      state: p.state === 'OPEN' ? 'open' : p.state === 'MERGED' ? 'merged' : 'closed',
      headSha: p.headRefOid,
      mergeable: p.mergeable === 'CONFLICTING' ? 'conflict' : p.mergeable === 'MERGEABLE' ? 'yes' : 'unknown',
      checks: readChecks(p.statusCheckRollup ?? []),
    };
  }

  readDescription(number: number): string {
    return String(cliApi('gh', this.host, `repos/${this.project}/pulls/${number}`)?.body ?? '');
  }

  listComments(number: number): PullRequestComment[] {
    return cliApiAll('gh', this.host, `repos/${this.project}/issues/${number}/comments`).map((c) => ({ id: Number(c.id), body: String(c.body ?? '') }));
  }

  writeComment(number: number, body: string, existingId: number | null): number {
    const fields: [string, string][] = [['body', body]];
    const made = existingId
      ? cliApi('gh', this.host, `repos/${this.project}/issues/comments/${existingId}`, { method: 'PATCH', fields })
      : cliApi('gh', this.host, `repos/${this.project}/issues/${number}/comments`, { method: 'POST', fields });
    return Number(made?.id ?? existingId);
  }

  closePullRequest(number: number, comment: string): void {
    const args = ['pr', 'close', String(number), '--repo', `${this.host}/${this.project}`, '--comment', comment];
    const r = exec('gh', args, { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeoutMs: 60_000 });
    if (r.code !== 0) throw new InflowError('pr_close_failed', `gh pr close ${number} failed: ${(r.stderr || r.stdout).trim()}`);
  }

  openPullRequest(o: { title: string; body: string; head: string; base: string }): { number: number; url: string } {
    const fields: [string, string][] = [['title', o.title], ['body', o.body], ['head', o.head], ['base', o.base]];
    const made = cliApi('gh', this.host, `repos/${this.project}/pulls`, { method: 'POST', fields });
    if (!made?.number) throw new InflowError('pr_open_failed', `GitHub did not return the pull request from ${o.head}`);
    return { number: Number(made.number), url: String(made.html_url ?? made.url) };
  }

  updateDescription(number: number, body: string): void {
    cliApi('gh', this.host, `repos/${this.project}/pulls/${number}`, { method: 'PATCH', fields: [['body', body]] });
  }

  commentAndCloseIssue(project: string, number: number, comment: string): 'closed' | 'already_closed' {
    const issue = cliApi('gh', this.host, `repos/${project}/issues/${number}`);
    if (issue?.state === 'closed') return 'already_closed';
    // A try that failed after the comment must not post it again.
    const posted = cliApiAll('gh', this.host, `repos/${project}/issues/${number}/comments`).some((c) => String(c.body ?? '') === comment);
    if (!posted) cliApi('gh', this.host, `repos/${project}/issues/${number}/comments`, { method: 'POST', fields: [['body', comment]] });
    cliApi('gh', this.host, `repos/${project}/issues/${number}`, { method: 'PATCH', fields: [['state', 'closed']] });
    return 'closed';
  }

  deleteBranch(branch: string): void {
    const path = `repos/${this.project}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
    try {
      cliApi('gh', this.host, path, { method: 'DELETE', allow404: true });
    } catch (e) {
      // GitHub's answer (422) for a branch that is already gone.
      if (!/Reference does not exist/i.test((e as Error).message)) throw e;
    }
  }
}

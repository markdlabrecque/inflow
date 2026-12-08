import { exec } from '../exec.ts';
import { InflowError } from '../errors.ts';
import { cliApi } from '../tracker/cli-api.ts';
import type { PullRequestHost, RepoInfo } from './host.ts';

const RULE_WARNING_TYPES = ['pull_request', 'required_status_checks', 'update'];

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
}

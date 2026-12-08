import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { gitRaw } from '../git.ts';
import { parseRemote } from '../tracker/refs.ts';
import { GitHubPullRequestHost } from './github.ts';
import type { PullRequestHost } from './host.ts';

/** The origin URL as git resolves it (after any url.<base>.insteadOf rewriting); null when there is no origin. */
export function originUrl(repo: string): string | null {
  const r = gitRaw(repo, ['remote', 'get-url', 'origin']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Pick the host from the origin remote. tracker.provider: github makes any host a GitHub Enterprise host. */
export function makePullRequestHost(repo: string, cfg: Pick<Config, 'tracker'>): PullRequestHost {
  const url = originUrl(repo);
  if (!url) throw new InflowError('no_origin', 'this repository has no origin remote, so pull requests are not possible');
  const remote = parseRemote(url);
  if (remote.host === 'github.com' || cfg.tracker.provider === 'github') return new GitHubPullRequestHost(remote.host, remote.project);
  throw new InflowError('pr_host_unsupported', `origin is ${remote.host}, which is not GitHub. Pull requests support GitHub only for now`);
}

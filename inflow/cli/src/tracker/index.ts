import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { gitRaw } from '../git.ts';
import { FakeTracker } from './fake.ts';
import { GitHubTracker } from './github.ts';
import { GitLabTracker } from './gitlab.ts';
import { parseRemote } from './refs.ts';
import type { Tracker } from './types.ts';

export type Detected = { provider: 'gitlab' | 'github' | 'fake'; host: string; project: string };

/** Pick the tracker from the origin remote, or from tracker.provider when it isn't auto. */
export function makeTracker(repo: string, cfg: Pick<Config, 'tracker'>): Tracker {
  if (process.env.INFLOW_FAKE_TRACKER) return new FakeTracker(process.env.INFLOW_FAKE_TRACKER);
  const r = gitRaw(repo, ['remote', 'get-url', 'origin']);
  if (r.code !== 0) throw new InflowError('no_origin', 'this repository has no origin remote, so there is no tracker to read');
  const remote = parseRemote(r.stdout);
  const provider =
    cfg.tracker.provider === 'auto' ? (remote.host === 'github.com' ? 'github' : 'gitlab') : cfg.tracker.provider;
  return provider === 'github'
    ? new GitHubTracker(remote.host, remote.project)
    : new GitLabTracker(remote.host, remote.project);
}

export function describeTracker(t: Tracker): Detected {
  return { provider: t.provider, host: t.host, project: t.project };
}

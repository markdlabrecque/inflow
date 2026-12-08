// The integration branch against origin: compare it, and bring the two level before a run starts.
import { InflowError } from '../errors.ts';
import { currentBranch, git, gitRaw } from '../git.ts';

export type IntegrationState = 'same' | 'missing' | 'ahead' | 'behind' | 'diverged';
export type Comparison = { state: IntegrationState; ahead: number; behind: number };

/**
 * Fetch only the integration branch and compare it with the local one. Changes no branch and no file;
 * the fetched commit is read through FETCH_HEAD.
 */
export function compareIntegration(repo: string, branch: string): Comparison {
  const listed = gitRaw(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
  if (listed.code !== 0) {
    throw new InflowError('fetch_failed', `can't reach origin: ${(listed.stderr || listed.stdout).trim()}`);
  }
  if (!listed.stdout.trim()) {
    const count = Number(git(repo, ['rev-list', '--count', branch]));
    return { state: 'missing', ahead: count, behind: 0 };
  }
  const fetched = gitRaw(repo, ['fetch', 'origin', branch]);
  if (fetched.code !== 0) {
    throw new InflowError('fetch_failed', `can't fetch ${branch} from origin: ${(fetched.stderr || fetched.stdout).trim()}`);
  }
  const remote = git(repo, ['rev-parse', 'FETCH_HEAD^{commit}']);
  const [ahead, behind] = git(repo, ['rev-list', '--left-right', '--count', `${branch}...${remote}`]).split(/\s+/).map(Number) as [number, number];
  const state: IntegrationState = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'same';
  return { state, ahead, behind };
}

/** Push (missing, ahead) or fast-forward (behind) so local and origin match. Never forces. */
export function syncIntegration(repo: string, branch: string): Comparison {
  const c = compareIntegration(repo, branch);
  switch (c.state) {
    case 'same':
      break;
    case 'missing':
    case 'ahead': {
      const r = gitRaw(repo, ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
      if (r.code !== 0) throw new InflowError('push_failed', `could not push ${branch} to origin: ${(r.stderr || r.stdout).trim()}`);
      break;
    }
    case 'behind': {
      if (currentBranch(repo) !== branch) throw new InflowError('not_on_branch', `${branch} must be checked out to fast-forward it`);
      git(repo, ['merge', '--ff-only', 'FETCH_HEAD']);
      break;
    }
    case 'diverged':
      throw new InflowError('integration_diverged', `${branch} and origin/${branch} have each gained different commits (${c.ahead} local, ${c.behind} remote). Reconcile them yourself, then start again`);
  }
  return c;
}

// The integration branch against origin: compare it, and bring the two level before a run starts.
import { InflowError } from '../errors.ts';
import { exec, type ExecResult } from '../exec.ts';
import { currentBranch, git, gitRaw } from '../git.ts';

/** Network git calls never prompt on the terminal: missing credentials fail instead of hanging. */
export function gitNet(repo: string, args: string[], timeoutMs?: number): ExecResult {
  return exec('git', ['-C', repo, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs });
}

export type IntegrationState = 'same' | 'missing' | 'ahead' | 'behind' | 'diverged';
export type Comparison = { state: IntegrationState; ahead: number; behind: number; remoteCommit?: string };

/**
 * Fetch only the integration branch and compare it with the local one. Changes no branch and no file;
 * the fetched commit is read through FETCH_HEAD.
 */
export function compareIntegration(repo: string, branch: string): Comparison {
  const listed = gitNet(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
  if (listed.code !== 0) {
    throw new InflowError('fetch_failed', `can't reach origin: ${(listed.stderr || listed.stdout).trim()}`);
  }
  if (!listed.stdout.trim()) {
    const count = Number(git(repo, ['rev-list', '--count', `refs/heads/${branch}`]));
    return { state: 'missing', ahead: count, behind: 0 };
  }
  const fetched = gitNet(repo, ['fetch', 'origin', `refs/heads/${branch}`]);
  if (fetched.code !== 0) {
    throw new InflowError('fetch_failed', `can't fetch ${branch} from origin: ${(fetched.stderr || fetched.stdout).trim()}`);
  }
  const remote = git(repo, ['rev-parse', 'FETCH_HEAD^{commit}']);
  const [ahead, behind] = git(repo, ['rev-list', '--left-right', '--count', `refs/heads/${branch}...${remote}`]).split(/\s+/).map(Number) as [number, number];
  const state: IntegrationState = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'same';
  return { state, ahead, behind, remoteCommit: remote };
}

/** Push (missing, ahead) or fast-forward (behind) so local and origin match. Never forces. */
export function syncIntegration(repo: string, branch: string): Comparison {
  const c = compareIntegration(repo, branch);
  switch (c.state) {
    case 'same':
      break;
    case 'missing':
    case 'ahead': {
      const r = gitNet(repo, ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
      if (r.code !== 0) throw new InflowError('push_failed', `could not push ${branch} to origin: ${(r.stderr || r.stdout).trim()}`);
      break;
    }
    case 'behind': {
      if (currentBranch(repo) !== branch) throw new InflowError('not_on_branch', `${branch} must be checked out to fast-forward it`);
      git(repo, ['merge', '--ff-only', c.remoteCommit!]);
      break;
    }
    case 'diverged':
      throw new InflowError('integration_diverged', `${branch} and origin/${branch} have each gained different commits (${c.ahead} local, ${c.behind} remote). Reconcile them yourself, then start again`);
  }
  return c;
}

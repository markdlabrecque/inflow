import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { InflowError } from './errors.ts';
import { branchExists, currentBranch, git, gitRaw, isAncestor, resolveCommit } from './git.ts';
import { branchName, runDir, worktreePath } from './paths.ts';
import { compareIntegration } from './pr/remote.ts';

/** The parts of the mod's state.json that inflow reconcile reads. The mod owns the rest of the file. */
export type RunState = {
  runId: string;
  integration: { root: string; branch: string; startHead: string; lastMergeHead?: string | null };
  /** The config at the run's start. */
  config?: { pullRequests?: { enabled?: boolean } };
  /** The mod writes `status`; `state` is accepted from older files. */
  tickets: Record<string, { status?: string; state?: string; step?: { kind?: string } | null }>;
};

/** Bead states that own a branch and a worktree. */
const LIVE = ['active', 'escalated', 'blocked', 'merging'];

export type ReconcileResult = { consistent: boolean; problems: string[] };

/** Compare a saved run against git before resuming it. */
export function reconcile(repo: string, cfg: Config, runId: string): ReconcileResult {
  const file = join(runDir(repo, runId), 'state.json');
  if (!existsSync(file)) throw new InflowError('state_missing', `${file} does not exist`);
  const state = JSON.parse(readFileSync(file, 'utf8')) as RunState;
  const problems: string[] = [];
  const { branch, startHead, lastMergeHead } = state.integration;

  const onBranch = currentBranch(repo);
  if (onBranch !== branch) problems.push(`the checkout is on ${onBranch ?? 'a detached HEAD'}, expected ${branch}`);
  let head = '';
  try {
    head = resolveCommit(repo, `refs/heads/${branch}`);
  } catch {
    problems.push(`the integration branch ${branch} no longer exists`);
  }
  const expected = lastMergeHead ?? startHead;
  if (head && state.config?.pullRequests?.enabled) problems.push(...pullRequestProblems(repo, branch, head, expected));
  else if (head && head !== expected && !isBeadMerge(repo, cfg, runId, state, head, expected)) problems.push(`${branch} is at ${head.slice(0, 12)}, expected ${expected.slice(0, 12)}`);

  const worktrees = git(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
  for (const [ticket, t] of Object.entries(state.tickets)) {
    const status = t.status ?? t.state ?? '';
    if (!LIVE.includes(status)) continue;
    // Still starting: the session may have died before the branch and worktree were made. Resume relaunches the
    // start, which makes them (or adopts them if they exist), so their absence is expected here.
    if (t.step?.kind === 'starting') continue;
    // Finishing: the merge is already in the integration branch. A crash after cleanup removed the branch and
    // worktree, and before the state was saved, must not stop the resume.
    if (t.step?.kind === 'finishing') continue;
    const b = branchName(cfg, runId, ticket);
    const w = worktreePath(repo, cfg, runId, ticket);
    if (!branchExists(repo, b)) problems.push(`${ticket} is ${status} but its branch ${b} is missing`);
    if (!existsSync(w) || !worktrees.some((p) => samePath(p, w))) problems.push(`${ticket} is ${status} but its worktree ${w} is missing`);
  }
  return { consistent: problems.length === 0, problems };
}

/**
 * Without pull requests: the session died after a merge and before saving it. The integration head is then the
 * merge of a bead whose step is merge: its first parent is the expected commit, its second parent the tip of the
 * bead's branch, and its tree the tip's tree. Resume runs the merge again, which returns this commit.
 */
function isBeadMerge(repo: string, cfg: Config, runId: string, state: RunState, head: string, expected: string): boolean {
  const rev = (r: string) => gitRaw(repo, ['rev-parse', '--verify', '--quiet', r]).stdout.trim();
  if (rev(`${head}^1`) !== expected || !rev(`${head}^2`) || rev(`${head}^3`)) return false;
  const second = rev(`${head}^2`);
  const tree = rev(`${head}^{tree}`);
  return Object.entries(state.tickets).some(([ticket, t]) => {
    if (t.step?.kind !== 'merge') return false;
    const b = branchName(cfg, runId, ticket);
    return branchExists(repo, b) && rev(`refs/heads/${b}`) === second && rev(`refs/heads/${b}^{tree}`) === tree;
  });
}

/**
 * With pull requests the integration branch may be ahead of the saved run: others push to it, and the session can die
 * between a merge and saving it. The next merge brings it level with origin, which it can't when they diverged.
 */
function pullRequestProblems(repo: string, branch: string, head: string, expected: string): string[] {
  if (!isAncestor(repo, expected, head)) return [`${branch} is at ${head.slice(0, 12)}, which does not contain ${expected.slice(0, 12)}`];
  try {
    const c = compareIntegration(repo, branch);
    return c.state === 'diverged' ? [`${branch} and origin/${branch} have each gained different commits (${c.ahead} local, ${c.behind} remote)`] : [];
  } catch (e) {
    if (!(e instanceof InflowError)) throw e;
    return [`${branch} could not be compared with origin: ${e.message}`];
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/^\/private(?=\/)/, '').replace(/\/+$/, '');
  return norm(a) === norm(b);
}

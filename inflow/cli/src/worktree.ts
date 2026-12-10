import { existsSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { InflowError } from './errors.ts';
import { runShell } from './exec.ts';
import { allChanges, branchExists, git, gitRaw, isAncestor, resolveCommit } from './git.ts';
import { hookEnv } from './hooks-env.ts';
import { branchName, beadDir, worktreePath } from './paths.ts';

export type StartResult =
  | { status: 'started'; branch: string; worktree: string; base: string; setupLog: string | null }
  | { status: 'setup_failed'; branch: string; worktree: string; base: string; setupLog: string; exitCode: number; timedOut: boolean };

/** Create the ticket branch from the integration branch head, add its worktree and run worktree.setup. */
export async function startTicket(opts: {
  repo: string;
  cfg: Config;
  runId: string;
  ticket: string;
  integrationBranch: string;
}): Promise<StartResult> {
  const { repo, cfg, runId, ticket } = opts;
  const branch = branchName(cfg, runId, ticket);
  const worktree = worktreePath(repo, cfg, runId, ticket);
  if (branchExists(repo, branch)) throw new InflowError('branch_exists', `branch ${branch} already exists`);
  if (existsSync(worktree)) throw new InflowError('worktree_exists', `${worktree} already exists`);
  const base = resolveCommitOrThrow(repo, opts.integrationBranch);
  mkdirSync(join(worktree, '..'), { recursive: true });
  git(repo, ['worktree', 'add', '-b', branch, worktree, base]);
  const dir = beadDir(repo, runId, ticket);
  mkdirSync(dir, { recursive: true });
  if (!cfg.worktree.setup) return { status: 'started', branch, worktree, base, setupLog: null };
  const setupLog = join(dir, 'setup.log');
  const r = await runShell(cfg.worktree.setup, {
    cwd: worktree,
    env: hookEnv(repo, cfg, runId, ticket),
    timeoutMs: cfg.defaults.stageTimeoutMs,
    logPath: setupLog,
  });
  if (r.code !== 0) return { status: 'setup_failed', branch, worktree, base, setupLog, exitCode: r.code, timedOut: r.timedOut };
  return { status: 'started', branch, worktree, base, setupLog };
}

export type CleanupResult = {
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  teardown: { log: string; exitCode: number; timedOut: boolean } | null;
};

/**
 * Run worktree.teardown, remove the worktree and delete the branch.
 * Refuses to delete a branch that isn't merged into the integration branch unless keepBranch is set, or
 * discardBranch is: a cancelled run throws away the work of its unmerged beads.
 */
export async function cleanupTicket(opts: {
  repo: string;
  cfg: Config;
  runId: string;
  ticket: string;
  integrationBranch: string;
  keepBranch: boolean;
  force: boolean;
  /** Delete the branch even when it is not merged into the integration branch. */
  discardBranch?: boolean;
}): Promise<CleanupResult> {
  const { repo, cfg, runId, ticket } = opts;
  const branch = branchName(cfg, runId, ticket);
  const worktree = worktreePath(repo, cfg, runId, ticket);
  let teardown: CleanupResult['teardown'] = null;
  // Check before teardown: nothing is run against a worktree that will be kept.
  if (!opts.force && existsSync(worktree)) {
    const changes = allChanges(worktree);
    if (changes.length) {
      throw new InflowError(
        'worktree_dirty',
        `${worktree} has changes git does not ignore, so it was kept: ${changes.join('; ')}`,
        { path: worktree, files: changes },
      );
    }
  }
  if (cfg.worktree.teardown && existsSync(worktree)) {
    const dir = beadDir(repo, runId, ticket);
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'teardown.log');
    const r = await runShell(cfg.worktree.teardown, {
      cwd: worktree,
      env: hookEnv(repo, cfg, runId, ticket),
      timeoutMs: cfg.defaults.stageTimeoutMs,
      logPath: log,
    });
    teardown = { log, exitCode: r.code, timedOut: r.timedOut };
  }
  let worktreeRemoved = false;
  if (existsSync(worktree)) {
    const r = gitRaw(repo, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), worktree]);
    if (r.code !== 0) {
      // Teardown may have left files behind: name them like the first check does.
      const left = opts.force ? [] : allChanges(worktree);
      if (left.length) {
        throw new InflowError(
          'worktree_dirty',
          `${worktree} has changes git does not ignore, so it was kept: ${left.join('; ')}`,
          { path: worktree, files: left },
        );
      }
      throw new InflowError('worktree_dirty', `could not remove ${worktree}: ${r.stderr.trim()}`, { path: worktree, files: [] });
    }
    worktreeRemoved = true;
  }
  gitRaw(repo, ['worktree', 'prune']);
  try {
    rmdirSync(join(worktree, '..')); // only succeeds when empty
  } catch {
    // Not empty, or already gone.
  }
  let branchDeleted = false;
  if (!opts.keepBranch && branchExists(repo, branch)) {
    if (!opts.discardBranch && !isAncestor(repo, branch, opts.integrationBranch)) {
      throw new InflowError('branch_unmerged', `${branch} is not merged into ${opts.integrationBranch}; use --keep-branch`);
    }
    git(repo, ['branch', '-D', branch]);
    branchDeleted = true;
  }
  return { worktreeRemoved, branchDeleted, teardown };
}

function resolveCommitOrThrow(repo: string, rev: string): string {
  try {
    return resolveCommit(repo, rev);
  } catch {
    throw new InflowError('bad_revision', `${rev} does not name a commit`);
  }
}

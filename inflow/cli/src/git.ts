import { exec, type ExecResult } from './exec.ts';
import { InflowError } from './errors.ts';

export function gitRaw(cwd: string, args: string[]): ExecResult {
  return exec('git', ['-C', cwd, ...args]);
}

/** Run git and return trimmed stdout. Throws git_failed on a non-zero exit. */
export function git(cwd: string, args: string[]): string {
  const r = gitRaw(cwd, args);
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim();
    throw new InflowError('git_failed', `git ${args.join(' ')} failed: ${why}`, { args, code: r.code });
  }
  return r.stdout.trim();
}

export const gitOk = (cwd: string, args: string[]) => gitRaw(cwd, args).code === 0;

export const repoRoot = (cwd: string) => git(cwd, ['rev-parse', '--show-toplevel']);

/** The checked-out branch, or null when HEAD is detached. */
export function currentBranch(cwd: string): string | null {
  const r = gitRaw(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Changes to tracked files, as porcelain lines. Untracked files are ignored. */
export function trackedChanges(cwd: string): string[] {
  return git(cwd, ['status', '--porcelain', '--untracked-files=no'])
    .split('\n')
    .filter((line) => line.trim() !== '');
}

/** Every change including untracked files, as porcelain lines. */
export function allChanges(cwd: string): string[] {
  return git(cwd, ['status', '--porcelain'])
    .split('\n')
    .filter((line) => line.trim() !== '');
}

export const headCommit = (cwd: string) => git(cwd, ['rev-parse', 'HEAD']);
export const headTree = (cwd: string) => git(cwd, ['rev-parse', 'HEAD^{tree}']);
export const resolveCommit = (cwd: string, rev: string) => git(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
export const branchExists = (cwd: string, branch: string) => gitOk(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
export const mergeInProgress = (cwd: string) => gitOk(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
export const isAncestor = (cwd: string, ancestor: string, rev: string) => gitOk(cwd, ['merge-base', '--is-ancestor', ancestor, rev]);

export function conflictedFiles(cwd: string): string[] {
  return git(cwd, ['diff', '--name-only', '--diff-filter=U'])
    .split('\n')
    .filter(Boolean);
}

export function isIgnored(cwd: string, path: string): boolean {
  return gitOk(cwd, ['check-ignore', '-q', '--no-index', path]);
}

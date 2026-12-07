// The repository-wide marker for an active run. It lives in the git common directory, so a session in
// any linked worktree sees it: plan refuses to write beads while a run owns them (one writer).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git.ts';

const markerFile = (repo: string) => join(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'inflow', 'active-run.json');

/** The beads the run last saw, beside the marker: see make/outside.ts. */
export const seenFile = (repo: string) => join(markerFile(repo), '..', 'beads-seen.json');

export type ActiveRun = { runId: string; root: string; epic: string; at: string };

export function activeRun(repo: string): ActiveRun | null {
  const f = markerFile(repo);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, 'utf8')) as ActiveRun;
  } catch {
    return { runId: 'unknown', root: '', epic: '', at: '' };
  }
}

export function markActive(repo: string, run: ActiveRun): void {
  const f = markerFile(repo);
  mkdirSync(join(f, '..'), { recursive: true });
  writeFileSync(f, JSON.stringify(run, null, 2) + '\n');
}

export function clearActive(repo: string, runId: string): boolean {
  const cur = activeRun(repo);
  if (!cur || (cur.runId !== runId && cur.runId !== 'unknown')) return false;
  rmSync(markerFile(repo), { force: true });
  rmSync(seenFile(repo), { force: true });
  return true;
}

import { join } from 'node:path';
import type { Config } from './config.ts';
import { InflowError } from './errors.ts';

export function checkRunId(runId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new InflowError('bad_argument', `invalid run id "${runId}"`);
  return runId;
}

/** A bead id as bd mints it (prefix-hash, maybe with .n), safe in a path and a branch name. */
export function checkBead(bead: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/.test(bead)) {
    throw new InflowError('bad_argument', `invalid bead id "${bead}"`);
  }
  return bead;
}

export const runsRoot = (repo: string) => join(repo, '.claude', 'inflow-runs');
export const runDir = (repo: string, runId: string) => join(runsRoot(repo), checkRunId(runId));
export const beadDir = (repo: string, runId: string, bead: string) => join(runDir(repo, runId), checkBead(bead));

export const branchName = (cfg: Config, runId: string, bead: string) =>
  `${cfg.branchPrefix}/${checkRunId(runId)}/${checkBead(bead)}`;

export const worktreePath = (repo: string, cfg: Config, runId: string, bead: string) =>
  join(repo, cfg.worktree.root, checkRunId(runId), checkBead(bead));

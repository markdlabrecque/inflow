// Dropping a bead that has been through no-mistakes: stop its run, keep its commits, close its pull request.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { branchName, runDir, worktreePath } from '../paths.ts';
import type { RunState } from '../reconcile.ts';
import { adoptPushed, endActiveRun, type AdoptResult } from './adopt.ts';
import { makePullRequestHost } from './index.ts';
import { NoMistakes } from './no-mistakes.ts';
import { stopDrive } from './stop-drive.ts';

export type DropResult = {
  status: 'dropped';
  /** What happened to the commits no-mistakes pushed; null when they could not be brought into the branch. */
  adopted: AdoptResult['status'] | null;
  /** The pull request this call closed. */
  closed: number | null;
  warnings: string[];
};

/** Every step is tried even when an earlier one failed. The branch stays, here and on the host. */
export function dropPullRequest(opts: { repo: string; cfg: Config; runId: string; bead: string; reason: string; pollMs?: number }): DropResult {
  const { repo, cfg, runId, bead, reason, pollMs = 1000 } = opts;
  const stateFile = join(runDir(repo, runId), 'state.json');
  if (!existsSync(stateFile)) throw new InflowError('state_missing', `${stateFile} does not exist`);
  const integrationBranch = (JSON.parse(readFileSync(stateFile, 'utf8')) as RunState).integration.branch;
  const warnings: string[] = [];
  const attempt = <T>(what: string, fn: () => T): T | null => {
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof InflowError)) throw e;
      warnings.push(`${what}: ${e.message}`);
      return null;
    }
  };

  // First, or it could start another run after this one is stopped.
  attempt('the wait for no-mistakes was not stopped', () => stopDrive(repo, runId, bead));
  const adopted = attempt("no-mistakes' commits were not brought into the branch", () => adoptPushed({ repo, cfg, runId, bead, endRun: true, pollMs }));
  if (!adopted) {
    const worktree = worktreePath(repo, cfg, runId, bead);
    attempt('the no-mistakes run may still be active', () => {
      if (!existsSync(worktree)) throw new InflowError('worktree_missing', `${worktree} does not exist`);
      endActiveRun(new NoMistakes(worktree), pollMs);
    });
  }
  const closed = attempt('the pull request was not closed', () => {
    const host = makePullRequestHost(repo, cfg);
    const pr = host.findPullRequest(branchName(cfg, runId, bead), integrationBranch);
    if (pr?.state !== 'open') return null;
    host.closePullRequest(pr.number, `Dropped from inflow run ${runId}: ${reason}`);
    return pr.number;
  });
  return { status: 'dropped', adopted: adopted?.status ?? null, closed, warnings };
}

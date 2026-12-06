import type { Config } from './config.ts';
import { branchName, runDir, worktreePath } from './paths.ts';

/** Environment for worktree.setup, worktree.teardown and gate commands. */
export function hookEnv(repo: string, cfg: Config, runId: string, ticket: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    INFLOW_RUN_ID: runId,
    INFLOW_TICKET: ticket,
    INFLOW_BRANCH: branchName(cfg, runId, ticket),
    INFLOW_WORKTREE: worktreePath(repo, cfg, runId, ticket),
    INFLOW_RUN_DIR: runDir(repo, runId),
    INFLOW_INTEGRATION_ROOT: repo,
  };
}

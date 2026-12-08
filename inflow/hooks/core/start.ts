// Build a run's state from `inflow make preflight` output. Pure: shared by the mod and the end-to-end
// driver, so both start runs the same way.
import type { Config } from '../../cli/src/config-types.ts';
import { usesBeadModel } from './machine.ts';
import { newTicket, type RunState } from './state.ts';

/** The parts of the make preflight a run is built from. */
export type PreflightForRun = {
  integration: { root: string; branch: string; head: string };
  config: Config;
  epic: { id: string; title: string };
  beads: { id: string; title: string; dependsOn: string[]; model: 'haiku' | 'sonnet' | 'opus'; ticket: string | null; ticketUrl: string }[];
  tickets: { key: string; beads: string[]; openElsewhere: boolean }[];
  pullRequests?: { project: string; defaultBranch: string } | null;
};

export const runIdAt = (now: number) => new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function buildRunState(pf: PreflightForRun, runId: string, now: number): RunState {
  const own = usesBeadModel(pf.config);
  return {
    version: 1,
    runId,
    status: 'running',
    integration: { root: pf.integration.root, branch: pf.integration.branch, startHead: pf.integration.head, lastMergeHead: null },
    config: pf.config,
    epic: pf.epic,
    pullRequests: pf.pullRequests ? { project: pf.pullRequests.project, defaultBranch: pf.pullRequests.defaultBranch } : null,
    trackerTickets: pf.tickets.map((t) => ({ key: t.key, beads: t.beads, openElsewhere: t.openElsewhere })),
    order: pf.beads.map((b) => b.id),
    tickets: Object.fromEntries(
      pf.beads.map((b) => [
        b.id,
        newTicket({
          iid: b.id,
          ref: b.id,
          title: b.title,
          url: b.ticketUrl ?? '',
          dependsOn: b.dependsOn,
          ticket: b.ticket,
          model: own ? { current: b.model, fails: 0, stepUps: [] } : null,
        }),
      ]),
    ),
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: now,
    completedAt: null,
  };
}

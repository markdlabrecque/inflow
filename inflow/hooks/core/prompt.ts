// Paths and prompts for a ticket. Pure: the engine layer does the file reads and spawns.
import type { Config } from '../../cli/src/config-types.ts';
import { renderTemplate } from '../../cli/src/template.ts';
import type { RunState, Ticket } from './state.ts';

export const REPORT_TOOL = 'report';

const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');

export const runDir = (s: RunState) => join(s.integration.root, '.claude/inflow-runs', s.runId);
export const ticketDir = (s: RunState, iid: string) => join(runDir(s), iid);
export const handoffDir = (s: RunState, iid: string) => join(ticketDir(s, iid), 'handoff');
export const worktree = (s: RunState, iid: string) => join(s.integration.root, s.config.worktree.root, s.runId, iid);
export const branch = (s: RunState, iid: string) => `${s.config.branchPrefix}/${s.runId}/${iid}`;

/** The registered agent type's short name for a stage. */
export const agentTypeName = (stage: string | null) => (stage === null ? 'resolve-conflicts' : `stage-${stage}`);

export const AGENT_SYSTEM_PROMPT = `You are one stage of a ticket workflow, working on a single ticket in its own git worktree.

Rules:
- Your working directory is the ticket's worktree. Read and change files only there.
- Commit your work on the current branch. Never push, switch branches, merge, rebase, reset, or touch other worktrees or the main checkout.
- Write any notes for later stages into the handoff folder named in your task.
- When you are done, call the ${REPORT_TOOL} tool exactly once with your outcome and a one-paragraph summary, then end your turn.
- If you can't do the task (missing information, a decision only a person can make, something broken outside the ticket), report the outcome "escalate" and say why in the summary.`;

export function missionVars(s: RunState, t: Ticket, visit: number): Record<string, string> {
  return {
    'ticket.ref': t.ref,
    'ticket.title': t.title,
    'ticket.url': t.url,
    ticket_file: join(ticketDir(s, t.iid), 'ticket.md'),
    handoff_dir: handoffDir(s, t.iid),
    branch: branch(s, t.iid),
    worktree: worktree(s, t.iid),
    integration_branch: s.integration.branch,
    visit: String(visit),
    last_failure: t.lastFailure ?? '',
  };
}

/** The task prompt for one agent visit. stage null is the built-in resolve_conflicts stage. */
export function agentPrompt(opts: {
  s: RunState;
  t: Ticket;
  stage: string | null;
  visit: number;
  outcomes: string[];
  handoffFiles: string[];
  nudge: boolean;
}): string {
  const { s, t, stage, visit } = opts;
  const cfg: Config = s.config;
  const template = stage === null ? cfg.resolveConflicts.mission : (cfg.stages[stage] as { mission: string }).mission;
  const parts = [
    `Ticket ${t.ref}: ${t.title}`,
    `Stage: ${stage ?? 'resolve_conflicts'} (visit ${visit})`,
    '',
    renderTemplate(template, missionVars(s, t, visit)).trim(),
  ];
  if (t.lastFailure) parts.push('', `Read this first; it explains why the ticket came back to this stage: ${t.lastFailure}`);
  if (t.guidance) parts.push('', `Guidance for this attempt:\n${t.guidance}`);
  if (opts.handoffFiles.length) parts.push('', 'Notes from earlier stages:', ...opts.handoffFiles.map((f) => `- ${f}`));
  parts.push(
    '',
    `Allowed outcomes for the ${REPORT_TOOL} tool: ${opts.outcomes.join(', ')}.`,
    `Handoff folder: ${handoffDir(s, t.iid)}`,
  );
  if (opts.nudge) {
    parts.push('', `A previous attempt at this stage ended without calling the ${REPORT_TOOL} tool. You must call it before ending your turn.`);
  }
  return parts.join('\n');
}

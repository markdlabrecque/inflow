// Paths and prompts for a bead. Pure: the engine layer does the file reads and spawns.
import type { Config } from '../../cli/src/config-types.ts';
import { renderTemplate } from '../../cli/src/template.ts';
import { gateApproval } from './machine.ts';
import type { PrFinding, RunState, Ticket } from './state.ts';

export const REPORT_TOOL = 'report';

const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');

export const runDir = (s: RunState) => join(s.integration.root, '.claude/inflow-runs', s.runId);
export const beadDir = (s: RunState, iid: string) => join(runDir(s), iid);
export const handoffDir = (s: RunState, iid: string) => join(beadDir(s, iid), 'handoff');
/** The run's worktrees folder. worktree.root is absolute; a relative one, saved by an older run, starts from the checkout. */
export const runWorktrees = (s: RunState) =>
  join(s.config.worktree.root.startsWith('/') ? '' : s.integration.root, s.config.worktree.root, s.runId);
export const worktree = (s: RunState, iid: string) => join(runWorktrees(s), iid);
export const branch = (s: RunState, iid: string) => `${s.config.branchPrefix}/${s.runId}/${iid}`;

/** The registered agent type's short name for a stage. */
export const agentTypeName = (stage: string | null) => (stage === null ? 'resolve-conflicts' : `stage-${stage}`);

export const AGENT_SYSTEM_PROMPT = `You are one stage of a workflow, working on a single bead (one planned, mergeable piece of work) in its own git worktree.

Rules:
- Your working directory is the bead's worktree. Read and change files only there.
- The project's own beads are off limits, reading included, whether through bd, the inflow CLI or files in .beads/: the workflow keeps the plan's records itself, and the guard refuses bd run directly. Using bd on temporary repositories, from tests and scripts, is fine.
- Commit your work on the current branch. Never push, switch branches, merge, rebase, reset, or touch other worktrees or the main checkout.
- Your report summary is saved as the note for later stages, so put in it whatever they need to know.
- When you are done, call the ${REPORT_TOOL} tool exactly once with your outcome and a summary, then end your turn.
- If you can't do the task (missing information, a decision only a person can make, something broken outside the bead), report the outcome "escalate" and say why in the summary.
- If the bead's instructions no longer fit the code (what it says to change isn't there, or works differently), stop: report "escalate" and say exactly what differs. Don't improvise a different design. Small differences, such as moved lines or a renamed file, are fine to follow.`;

/** Sent to an agent that ended its turn without reporting. */
export const reportReminder = (outcomes: string[]) =>
  `You ended your turn without calling the ${REPORT_TOOL} tool, so the workflow has no outcome for this stage. A final message does not count as a report. ` +
  `If your work is finished, call ${REPORT_TOOL} now with your outcome and a summary, then end your turn; do not redo the work. ` +
  `If it is not finished, finish it first. If you can't, report "escalate" and say why. Allowed outcomes: ${outcomes.join(', ')}.`;

export function missionVars(s: RunState, t: Ticket, visit: number): Record<string, string> {
  return {
    'bead.id': t.iid,
    'bead.title': t.title,
    'bead.url': t.url,
    bead_file: join(beadDir(s, t.iid), 'bead.md'),
    handoff_dir: handoffDir(s, t.iid),
    branch: branch(s, t.iid),
    worktree: worktree(s, t.iid),
    integration_branch: s.integration.branch,
    visit: String(visit),
    last_failure: t.lastFailure ?? '',
  };
}

/** The gates a bead must pass: those in gate stages and merge.required_gates, in config order, once each. */
export function beadGates(cfg: Config): { name: string; run: string }[] {
  const wanted = new Set<string>(cfg.merge.requiredGates);
  for (const stage of Object.values(cfg.stages)) if (stage.kind === 'gate') for (const g of stage.gates) wanted.add(g);
  return Object.values(cfg.gates).filter((g) => wanted.has(g.name)).map((g) => ({ name: g.name, run: g.run }));
}

/** Lines for one gate: "- name: command", or an indented block when the command has several lines. */
export function gateLines(name: string, run: string): string[] {
  const lines = run.replace(/\n+$/, '').split('\n');
  if (lines.length <= 1) return [`- ${name}: ${lines[0] ?? ''}`];
  return [`- ${name}:`, ...lines.map((l) => `    ${l}`)];
}

/** A finding with its full text. */
export function findingLines(f: PrFinding): string[] {
  const where = f.file ? `, ${f.file}${f.line ? `:${f.line}` : ''}` : '';
  return [`- ${f.id} (${f.step} step, ${f.action || 'no action given'}, ${f.severity}${where}):`, ...f.description.split('\n').map((l) => `    ${l}`)];
}

/** The mission of the built-in pull_request stage: answer the findings no-mistakes stopped for. */
function pullRequestMission(s: RunState, t: Ticket): string {
  const gate = t.pr?.gate;
  const approval = gateApproval(t.pr);
  const decided = (t.pr?.decisions ?? []).filter((d) => d.by === 'person');
  return [
    `no-mistakes checks this bead before its pull request merges. It stopped at its ${gate?.step ?? 'current'} step and waits for an answer. Give that answer. Do not edit files or commit: no-mistakes makes the fixes itself.`,
    '',
    `Read the bead first: ${join(beadDir(s, t.iid), 'bead.md')}`,
    '',
    gate?.findings.length ? 'Findings:' : 'There are no findings listed. See "no-mistakes axi status" and "no-mistakes axi logs" for why it stopped.',
    ...(gate?.findings ?? []).flatMap(findingLines),
    ...(decided.length ? ['', 'The person already decided:', ...decided.map((d) => `- ${d.id} (${d.step} step, round ${d.round}): ${d.approved ? `the failed step is approved as it is for commit ${d.head?.slice(0, 12) ?? 'unknown'}: ` : ''}${d.note}`)] : []),
    '',
    'How to decide:',
    '- auto-fix: have it fixed.',
    '- ask-user: have it fixed when the fix is clear, has low impact and follows from the bead. Follow the person\'s decision when there is one.',
    '- Every other ask-user finding needs the person: several reasonable answers, a change in scope or behaviour the bead does not settle, or leaving it unfixed.',
    '- no-op: leave it.',
    '- No action given: a command such as the tests or lint failed. Have it fixed, or report ask_person.',
    ...(gate?.step === 'review'
      ? []
      : approval
        ? [`- The person approved the failed ${gate?.step} step as it is. Answer with --action approve.`]
        : [`- Only the person can accept the ${gate?.step ?? 'current'} step with something left unfixed, so --action approve is refused here. If it can't or shouldn't be fixed, report ask_person.`]),
    '',
    'If any finding needs the person, do not answer no-mistakes: one answer covers the whole gate. Report ask_person, with the id of each finding the person must decide, the choice to make and what you suggest. Name no other ids.',
    '',
    'Otherwise answer once, from the worktree:',
    "    no-mistakes axi respond --action fix --findings <ids to fix> --ignore <ids to leave> --instructions - --wait 10s <<'EOF'",
    '    <how to fix them>',
    '    EOF',
    `${gate?.step === 'review' || approval ? 'Use --action approve when nothing is left to fix, and' : 'Use'} "no-mistakes axi answer" when it asks a question. --instructions-file <file> also works. Only axi status, logs, rounds, answer and respond are allowed, and never --yes.`,
    'Then report answered, with one line per finding: its id, what was decided, and why. Do not wait for the result or answer a later gate. If "no-mistakes axi status" shows it no longer waits at this gate, report answered and say so.',
  ].join('\n');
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
  /** An earlier agent of this visit died with its session. */
  interrupted?: boolean;
  /** The worktree's HEAD just before the spawn; the passed-gates note shows only when it equals the gate commit. */
  head?: string | null;
}): string {
  const { s, t, stage, visit } = opts;
  const cfg: Config = s.config;
  const isPr = stage !== null && !cfg.stages[stage] && !!t.pr;
  const template = stage === null ? cfg.resolveConflicts.mission : isPr ? '' : (cfg.stages[stage] as { mission: string }).mission;
  const parts = [
    `Bead ${t.ref}: ${t.title}`,
    `Stage: ${stage ?? 'resolve_conflicts'} (visit ${visit})`,
    '',
    isPr ? pullRequestMission(s, t) : renderTemplate(template, missionVars(s, t, visit)).trim(),
  ];
  const gates = stage === 'implement' ? beadGates(cfg) : [];
  if (gates.length) {
    parts.push(
      '',
      'Gates this bead must pass before it can merge. Run each from the worktree root and fix what fails before you report done:',
      ...gates.flatMap((g) => gateLines(g.name, g.run)),
    );
  }
  const passed = stage !== 'implement' ? t.gatesPassed : null;
  if (passed && passed.gates.length && opts.head && opts.head === passed.commit) {
    const byName = new Map(beadGates(cfg).map((g) => [g.name, g.run]));
    parts.push(
      '',
      `These gates already passed on commit ${passed.commit}. Do not rerun them without a specific reason; you may still run a targeted command to check a concern:`,
      ...passed.gates.flatMap((g) => (byName.has(g) ? gateLines(g, byName.get(g)!) : [`- ${g}`])),
    );
  }
  if (t.lastFailure && !isPr) parts.push('', `Read this first; it explains why the bead came back to this stage: ${t.lastFailure}`);
  if (t.guidance) parts.push('', `Guidance for this attempt:\n${t.guidance}`);
  if (opts.handoffFiles.length) parts.push('', 'Notes from earlier stages:', ...opts.handoffFiles.map((f) => `- ${f}`));
  parts.push('', `Allowed outcomes for the ${REPORT_TOOL} tool: ${opts.outcomes.join(', ')}.`);
  if (opts.interrupted) {
    parts.push('', 'An earlier agent was interrupted while it worked on this stage. The worktree may hold its unfinished work, committed or not: check git status and git log first, then continue from there.');
  }
  if (opts.nudge) {
    parts.push('', `A previous attempt at this stage ended without calling the ${REPORT_TOOL} tool. You must call it before ending your turn.`);
  }
  return parts.join('\n');
}

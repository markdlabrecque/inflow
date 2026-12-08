// The texts the run sends to the main conversation. Pure text: no engine calls.
import { waitingFor } from './machine.ts';
import { branch, findingLines, handoffDir } from './prompt.ts';
import type { RunState, Ticket } from './state.ts';

/** Why a bead is blocked: the detail of its last 'blocked' history entry, if any. */
export function blockReason(t: Ticket): string | undefined {
  for (let i = t.history.length - 1; i >= 0; i--) if (t.history[i]!.event === 'blocked') return t.history[i]!.detail;
  return undefined;
}

/** The stage a bead was last in: blocking clears its stage, so read it from history. */
function lastStage(t: Ticket): string | undefined {
  for (let i = t.history.length - 1; i >= 0; i--) if (t.history[i]!.stage) return t.history[i]!.stage;
  return undefined;
}

/** Lines for worktrees that cleanup left in place, one per bead. */
export function keptLines(ts: Ticket[]): string[] {
  return ts.filter((t) => t.keptWorktree).map((t) => `${t.ref}: worktree kept at ${t.keptWorktree!.path}: ${t.keptWorktree!.reason}`);
}

/** The findings only the person may decide, word for word, and what to do with them. Empty for other beads. */
export function personLines(t: Ticket): string[] {
  const open = t.status === 'escalated' ? t.escalation?.needsPerson : undefined;
  if (!open?.length) return [];
  return [`${t.ref} needs the person's decision on:`, ...open.flatMap(findingLines)];
}

const ASK_PERSON =
  'Do not decide these findings yourself. Call the resolve tool with ask_user, then ask the person, giving them each finding word for word. Until then retry, goto, block and drop are refused. Pass their answer on as guidance.';

const ordered = (s: RunState) => s.order.map((i) => s.tickets[i]!);

export function escalationText(s: RunState, t: Ticket): string {
  const person = personLines(t);
  return [
    `Workflow run ${s.runId}: bead ${t.ref} (${t.title}) escalated at ${t.escalation?.stage ?? 'start'}.`,
    `Reason: ${t.escalation?.reason}`,
    ...person,
    `Handoff notes: ${handoffDir(s, t.iid)}`,
    'Other beads keep running.',
    'This prompt may have waited behind another turn: call run_status before deciding.',
    person.length ? ASK_PERSON : 'Decide with the resolve tool: retry (optionally with guidance), goto <stage>, block, drop, or ask_user if the person should decide.',
  ].join('\n');
}

export function haltedText(s: RunState): string {
  const ts = ordered(s);
  const merged = ts.filter((t) => t.status === 'merged');
  const dropped = ts.filter((t) => t.status === 'dropped');
  const stuck = ts.filter((t) => t.status === 'escalated' || t.status === 'blocked');
  const person = stuck.flatMap(personLines);
  const waiting = ts.filter((t) => t.status === 'waiting');
  const warnings = [...ts.flatMap((t) => t.warnings.map((w) => `${t.ref}: ${w}`)), ...keptLines(ts)];
  return [
    `Workflow run ${s.runId} has halted: nothing is running and nothing else can start.`,
    ...merged.map((t) => `- merged ${t.ref} ${t.title} as ${t.mergeCommit?.slice(0, 10)}`),
    ...dropped.map((t) => `- dropped ${t.ref} ${t.title}; its branch ${branch(s, t.iid)} was kept`),
    ...stuck.map((t) =>
      t.status === 'escalated'
        ? `- stuck ${t.ref} ${t.title}: escalated at ${t.escalation?.stage ?? 'start'}. Reason: ${t.escalation?.reason}. Handoff notes: ${handoffDir(s, t.iid)}`
        : `- stuck ${t.ref} ${t.title}: blocked at ${t.stage ?? lastStage(t) ?? 'start'}. Reason: ${blockReason(t) ?? 'none given'}. Handoff notes: ${handoffDir(s, t.iid)}`,
    ),
    ...(person.length ? [...person, ASK_PERSON] : []),
    ...waiting.map((t) => `- waiting ${t.ref} ${t.title}: ${waitingFor(s, t)}`),
    ...(warnings.length ? ['Warnings:', ...warnings.map((w) => `- ${w}`)] : []),
    'This prompt may have waited behind another turn: call run_status before deciding.',
    'For each stuck bead the person can decide: retry with guidance, go to a stage, block it, or drop it.',
    'Post a short summary of this to the person now. After posting, resolve an escalated bead with the resolve tool if the fix is clear; otherwise ask the person. A blocked bead waits for the person.',
  ].join('\n');
}

export function completeText(s: RunState, epicNote: string): string {
  const ts = ordered(s);
  const merged = ts.filter((t) => t.status === 'merged');
  const dropped = ts.filter((t) => t.status === 'dropped');
  const warnings = [...merged.flatMap((t) => t.warnings.map((w) => `${t.ref}: ${w}`)), ...keptLines(ts)];
  return [
    `Workflow run ${s.runId} is complete. ${s.integration.branch} has been updated locally and nothing was pushed.`,
    ...merged.map((t) => `- merged ${t.ref} ${t.title} as ${t.mergeCommit?.slice(0, 10)}`),
    ...dropped.map((t) => `- dropped ${t.ref} ${t.title}; its branch ${branch(s, t.iid)} was kept`),
    ...(warnings.length ? ['Warnings:', ...warnings.map((w) => `- ${w}`)] : []),
    ...(epicNote ? [epicNote] : []),
    ...(dropped.length ? ['Dropped beads stay open in the plan, so whatever depends on them stays blocked. Run /inflow:plan to re-plan them.'] : []),
    'Post a short summary of this to the person now.',
  ].join('\n');
}

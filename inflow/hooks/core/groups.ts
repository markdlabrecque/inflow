// The board's groups: which of In progress, Queued and Completed a bead is in, and the one-line
// descriptions the pane draws. Pure data, no engine calls.
import * as m from './machine.ts';
import type { RunState, Ticket, TicketStatus } from './state.ts';

export type Group = 'progress' | 'queued' | 'completed';

/** The group of a status. An exhaustive switch: a new status fails the typecheck until it is placed. */
export function groupOf(status: TicketStatus): Group {
  switch (status) {
    case 'active':
    case 'merging':
    case 'escalated':
    case 'blocked':
      return 'progress';
    case 'waiting':
      return 'queued';
    case 'merged':
    case 'dropped':
      return 'completed';
    default: {
      const never: never = status;
      return never;
    }
  }
}

/** Whether a bead waits for a person's decision. */
export const needsDecision = (t: Ticket): boolean => t.status === 'escalated' || t.status === 'blocked';

/** The beads of each group in run order; escalated and blocked beads first in In progress. */
export function boardGroups(s: RunState): Record<Group, Ticket[]> {
  const out: Record<Group, Ticket[]> = { progress: [], queued: [], completed: [] };
  for (const iid of s.order) {
    const t = s.tickets[iid];
    if (t) out[groupOf(t.status)].push(t);
  }
  out.progress = [...out.progress.filter(needsDecision), ...out.progress.filter((t) => !needsDecision(t))];
  return out;
}

/** Cut text to width characters, ending in an ellipsis when it was cut. */
export function shorten(raw: string, width: number): string {
  const text = raw.replace(/\s+/g, ' ');
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  return `${text.slice(0, width - 1).trimEnd()}…`;
}

/** "stage, attempt n, model" for a bead in progress. */
export function progressLine(s: RunState, t: Ticket): string {
  const stage = (t.status === 'escalated' ? t.escalation?.stage : null) ?? t.stage;
  const attempt = (stage ? t.visits[stage] : undefined) ?? t.visits[m.IMPLEMENT] ?? 1;
  const st = stage ? s.config.stages[stage] : undefined;
  let model: string | undefined;
  if (stage === 'resolve_conflicts') model = m.stageModel(s, t, null);
  else if (st && st.kind === 'agent') model = m.stageModel(s, t, stage);
  else model = m.stageModel(s, t, m.IMPLEMENT);
  return `${stage ?? 'starting'} · attempt ${attempt} · ${model ?? 'session model'}`;
}

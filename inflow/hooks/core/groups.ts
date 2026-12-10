// The board's states: which of in progress, queued and completed a bead is in, and the one-line
// row the pane draws for it. Pure data, no engine calls.
import type { TicketStatus } from './state.ts';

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
    case 'cancelled':
      return 'completed';
    default: {
      const never: never = status;
      return never;
    }
  }
}

/** Cut text to width characters, ending in an ellipsis when it was cut. */
export function shorten(raw: string, width: number): string {
  const text = raw.replace(/\s+/g, ' ');
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  return `${text.slice(0, width - 1).trimEnd()}…`;
}

export const STATE_LABEL: Record<Group, string> = { progress: 'in progress', queued: 'queued', completed: 'completed' };

const LABEL_WIDTH = 11;

/** One board line: the state padded to 11 characters, two spaces, then "ref title"; never longer than width. */
export function boardRow(group: Group, ref: string, title: string, width: number): string {
  const head = `${STATE_LABEL[group].padEnd(LABEL_WIDTH)}  `;
  const room = width - head.length;
  if (room <= 0) return head.slice(0, Math.max(width, 0));
  return head + shorten(`${ref} ${title}`, room);
}

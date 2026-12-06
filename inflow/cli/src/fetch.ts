import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { refKey, type Issue, type IssueRef, type Tracker } from './tracker/types.ts';

export type TicketFile = Issue & { key: string; ref: string };

/** Fetch an issue with its comments and write ticket.json and ticket.md into outDir. */
export function fetchTicket(tracker: Tracker, ref: IssueRef, outDir: string): { json: string; markdown: string; ticket: TicketFile } {
  const issue = tracker.getIssue(ref, { comments: true });
  const ticket: TicketFile = {
    ...issue,
    key: refKey(ref),
    ref: ref.project === tracker.project ? `#${ref.iid}` : refKey(ref),
  };
  mkdirSync(outDir, { recursive: true });
  const json = join(outDir, 'ticket.json');
  const markdown = join(outDir, 'ticket.md');
  writeFileSync(json, JSON.stringify(ticket, null, 2) + '\n');
  writeFileSync(markdown, renderTicket(ticket));
  return { json, markdown, ticket };
}

export function renderTicket(t: TicketFile): string {
  const lines = [
    `# ${t.ref}: ${t.title}`,
    '',
    `- URL: ${t.url}`,
    `- State: ${t.state}`,
    `- Labels: ${t.labels.length ? t.labels.join(', ') : 'none'}`,
    '',
    '## Description',
    '',
    t.description.trim() || '_No description._',
    '',
    '## Comments',
    '',
  ];
  if (!t.comments.length) lines.push('_No comments._', '');
  for (const c of t.comments) lines.push(`### ${c.author || 'unknown'}, ${c.createdAt}`, '', c.body.trim(), '');
  return lines.join('\n');
}

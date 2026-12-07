// Tracker reads and writes for /inflow:plan. Every read and every update is recorded in the
// repository's git common directory (local, shared by linked worktrees, never committed), so
// `inflow plan write` can check that each ticket the plan lists with gaps was updated, with permission,
// and still holds the text inflow wrote. The gaps themselves are the agent's judgement; the code only
// checks that they were listed and that a ticket with gaps was not left as it was.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InflowError } from '../errors.ts';
import { git } from '../git.ts';
import { parseBlockedBy, parseRef } from '../tracker/refs.ts';
import { refKey, type Issue, type IssueRef, type Tracker } from '../tracker/types.ts';

export const textHash = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n').trim()).digest('hex');

export type TicketRecord = {
  key: string;
  url: string;
  /** Hash of the description when plan last read it. */
  readHash: string;
  readAt: string;
  /** Set by inflow tracker update: hash of the description inflow wrote. */
  updatedHash?: string;
  updatedAt?: string;
  /** Set by inflow tracker create. */
  created?: boolean;
};

const recordsFile = (repo: string) => {
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return join(common, 'inflow', 'tickets.json');
};

export function readRecords(repo: string): Record<string, TicketRecord> {
  const f = recordsFile(repo);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
}

function saveRecord(repo: string, r: TicketRecord) {
  const f = recordsFile(repo);
  mkdirSync(join(f, '..'), { recursive: true });
  const all = readRecords(repo);
  all[r.key] = { ...all[r.key], ...r };
  writeFileSync(f, JSON.stringify(all, null, 2) + '\n');
}

export type TicketRead = {
  key: string;
  ref: string;
  title: string;
  url: string;
  state: 'open' | 'closed';
  labels: string[];
  description: string;
  comments: Issue['comments'];
  /** Native blocking links and "Blocked by:" lines, each with the state of the ticket it names. */
  blockedBy: { key: string; ref: string; source: 'native' | 'description'; state: 'open' | 'closed' | 'missing'; title: string }[];
  /** "Blocked by:" tokens that aren't ticket references. */
  invalidRefs: string[];
};

/** Read tickets for planning, with their dependency links resolved, and record what was read. */
export function readTickets(repo: string, tracker: Tracker, tokens: string[]): { tickets: TicketRead[]; problems: string[] } {
  const origin = tracker.project;
  const display = (r: IssueRef) => (r.project === origin ? `#${r.iid}` : refKey(r));
  const cache = new Map<string, Issue | null>();
  const get = (r: IssueRef, comments = false): Issue | null => {
    const k = `${refKey(r)}${comments ? '+c' : ''}`;
    if (!cache.has(k)) {
      try {
        cache.set(k, tracker.getIssue(r, { comments }));
      } catch (e) {
        if (e instanceof InflowError && e.kind === 'issue_not_found') cache.set(k, null);
        else throw e;
      }
    }
    return cache.get(k)!;
  };
  const problems: string[] = [];
  const tickets: TicketRead[] = [];
  for (const token of tokens) {
    const ref = parseRef(token, origin);
    if (!ref) {
      problems.push(`"${token}" is not a ticket reference`);
      continue;
    }
    const issue = get(ref, true);
    if (!issue) {
      problems.push(`${refKey(ref)} was not found`);
      continue;
    }
    const deps: TicketRead['blockedBy'] = [];
    const add = (d: IssueRef, source: 'native' | 'description') => {
      if (refKey(d) === refKey(ref) || deps.some((x) => x.key === refKey(d))) return;
      const di = get(d);
      deps.push({ key: refKey(d), ref: display(d), source, state: di ? di.state : 'missing', title: di?.title ?? '' });
    };
    for (const d of tracker.blockedBy(ref)) add(d, 'native');
    const parsed = parseBlockedBy(issue.description, origin);
    for (const d of parsed.refs) add(d, 'description');
    tickets.push({
      key: refKey(ref),
      ref: display(ref),
      title: issue.title,
      url: issue.url,
      state: issue.state,
      labels: issue.labels,
      description: issue.description,
      comments: issue.comments,
      blockedBy: deps,
      invalidRefs: parsed.invalid,
    });
    saveRecord(repo, { key: refKey(ref), url: issue.url, readHash: textHash(issue.description), readAt: new Date().toISOString() });
  }
  return { tickets, problems };
}

/** Lines of the author's text that a new description drops. Blank lines and whitespace are ignored. */
export function droppedLines(before: string, after: string): string[] {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const kept = new Set(after.split(/\r?\n/).map(norm).filter(Boolean));
  return before.split(/\r?\n/).map(norm).filter((l) => l && !kept.has(l));
}

/**
 * Replace a ticket's description, with the person's permission. Re-reads the ticket first and refuses if
 * it changed since plan read it, or if the new text drops any of the author's lines.
 */
export function updateTicket(repo: string, tracker: Tracker, token: string, description: string): { key: string; url: string; updated: true } {
  const ref = parseRef(token, tracker.project);
  if (!ref) throw new InflowError('bad_argument', `"${token}" is not a ticket reference`);
  const key = refKey(ref);
  const rec = readRecords(repo)[key];
  if (!rec) throw new InflowError('ticket_not_read', `${key} was not read in this plan; run inflow tracker read first`);
  const now = tracker.getIssue(ref);
  if (textHash(now.description) !== rec.readHash && textHash(now.description) !== rec.updatedHash) {
    throw new InflowError('ticket_changed', `${key} changed since it was read. Read it again, check the proposed update still fits, and ask again.`);
  }
  const dropped = droppedLines(now.description, description);
  if (dropped.length) {
    throw new InflowError('ticket_text_dropped', `the update to ${key} drops ${dropped.length} line(s) of the existing text; keep the author's text and add to it`, dropped);
  }
  try {
    tracker.updateDescription(ref, description);
  } catch (e) {
    throw new InflowError('ticket_update_failed', `${key} was not updated: ${(e as Error).message}`);
  }
  const at = new Date().toISOString();
  saveRecord(repo, { key, url: now.url, readHash: rec.readHash, readAt: rec.readAt, updatedHash: textHash(description), updatedAt: at });
  return { key, url: now.url, updated: true };
}

/** Create a ticket in the origin project, after the person picked and saw the draft. */
export function createTicket(repo: string, tracker: Tracker, title: string, description: string): { key: string; ref: string; url: string } {
  if (!title.trim()) throw new InflowError('bad_argument', '--title is required');
  const issue = tracker.createIssue(title, description);
  const key = refKey({ project: issue.project, iid: issue.iid });
  const h = textHash(issue.description);
  saveRecord(repo, { key, url: issue.url, readHash: h, readAt: new Date().toISOString(), updatedHash: h, created: true });
  return { key, ref: `#${issue.iid}`, url: issue.url };
}

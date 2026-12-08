// What happens on GitHub when a run completes: the one final pull request from the integration branch to the default
// branch, or, when the run worked on the default branch itself, a comment and a close for each finished ticket.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { sleepSync } from '../exec.ts';
import { runDir } from '../paths.ts';
import type { PullRequestHost } from './host.ts';
import { makePullRequestHost } from './index.ts';
import { readPrRecord } from './record.ts';
import { compareIntegration, syncIntegration } from './remote.ts';

/** The parts of the mod's state.json this reads. */
type State = {
  runId: string;
  integration: { branch: string };
  epic?: { id: string; title: string } | null;
  pullRequests?: { project: string; defaultBranch: string } | null;
  trackerTickets?: { key: string; beads: string[]; openElsewhere: boolean }[];
  order?: string[];
  tickets: Record<string, { iid: string; title: string; status: string; ticket?: string | null; pr?: { url?: string | null } | null; dropped?: { reason?: string } | null }>;
};

export type FinishResult =
  | { status: 'nothing' }
  | { status: 'pull_request'; branch: string; number: number; url: string; created: boolean; changed: boolean; closes: string[]; file: string }
  | { status: 'closed'; branch: string; closed: string[]; alreadyClosed: string[]; file: string }
  /**
   * notDone: what was not done. file: the title and text to use by hand. closed: tickets that were closed before the failure.
   * pushed: origin has all of the integration branch; null when origin could not be checked. retried: false when the command could not run, so nothing was tried three times.
   */
  | { status: 'failed'; branch: string; notDone: string; file: string; closed: string[]; pushed: boolean | null; retried: boolean };

type Bead = { id: string; title: string; url: string | null };

const startMarker = (runId: string) => `<!-- inflow-run:${runId} -->`;
const endMarker = (runId: string) => `<!-- /inflow-run:${runId} -->`;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Free text for the description or a comment: no "#12", "GH-12", "owner/repo#12" or issue link that GitHub could read as a reference
 * (a closing keyword before one would close that ticket), and no "@name" that would notify someone. A zero-width space breaks each.
 */
export const plain = (text: string): string =>
  oneLine(text)
    .replace(/https?:\/\//gi, (m) => `${m}\u200b`)
    .replace(/#(?=\d)/g, '#\u200b')
    .replace(/\bgh-(?=\d)/gi, (m) => `${m}\u200b`)
    .replace(/@/g, '@\u200b');

/** The ticket keys whose beads in this run all merged and that have no open bead elsewhere: the same rule as the done label. */
export function finishedTickets(s: Pick<State, 'tickets' | 'trackerTickets'>): string[] {
  const keys = [...new Set(Object.values(s.tickets).map((t) => t.ticket).filter((k): k is string => !!k))];
  return keys.filter((key) => {
    if (s.trackerTickets?.find((x) => x.key === key)?.openElsewhere) return false;
    return Object.values(s.tickets).filter((t) => t.ticket === key).every((t) => t.status === 'merged');
  });
}

/** The marked section for the run. */
export function renderSection(runId: string, planTitle: string, merged: Bead[], dropped: (Bead & { reason: string })[], closes: string[]): string {
  return [
    startMarker(runId),
    `## inflow run ${runId}: ${plain(planTitle)}`,
    '',
    '### Merged beads',
    ...(merged.length ? merged.map((b) => `- ${b.id} ${plain(b.title)}: ${b.url ?? 'no pull request'}`) : ['- None']),
    ...(dropped.length ? ['', '### Dropped beads', ...dropped.map((b) => `- ${b.id} ${plain(b.title)}: ${plain(b.reason)}`)] : []),
    ...(closes.length ? ['', ...closes.map((k) => `Closes ${k}`)] : []),
    endMarker(runId),
  ].join('\n');
}

/** The description with this run's section added at the end, or replaced when it is already there. Nothing else changes. */
export function withSection(description: string, runId: string, section: string): string {
  const end = description.indexOf(endMarker(runId));
  const start = end < 0 ? -1 : description.lastIndexOf(startMarker(runId), end);
  if (start >= 0) return description.slice(0, start) + section + description.slice(end + endMarker(runId).length);
  if (!description.trim()) return `${section}\n`;
  return `${description}${description.endsWith('\n\n') ? '' : description.endsWith('\n') ? '\n' : '\n\n'}${section}\n`;
}

function tryThree<T>(fn: () => T): T {
  const delay = Number(process.env.INFLOW_RETRY_DELAY_MS ?? 1000);
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return fn();
    } catch (e) {
      last = e;
      if (e instanceof InflowError && e.kind === 'missing_command') break;
      if (attempt < 3) sleepSync(delay * attempt);
    }
  }
  throw last;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const couldNotRun = (e: unknown) => e instanceof InflowError && e.kind === 'missing_command';

function parseKey(key: string): { project: string; number: number } | null {
  const m = /^(.+)#(\d+)$/.exec(key);
  return m ? { project: m[1]!, number: Number(m[2]) } : null;
}

export function finishRun(opts: { repo: string; cfg: Config; runId: string; host?: PullRequestHost }): FinishResult {
  const { repo, cfg, runId } = opts;
  const dir = runDir(repo, runId);
  const stateFile = join(dir, 'state.json');
  if (!existsSync(stateFile)) throw new InflowError('state_missing', `${stateFile} does not exist`);
  const s = JSON.parse(readFileSync(stateFile, 'utf8')) as State;
  const order = s.order ?? Object.keys(s.tickets);
  const beads = order.map((id) => s.tickets[id]).filter((t): t is State['tickets'][string] => !!t);
  const prUrl = (iid: string, t: State['tickets'][string]) => t.pr?.url ?? readPrRecord(repo, runId, iid).url;
  const merged: Bead[] = beads.filter((t) => t.status === 'merged').map((t) => ({ id: t.iid, title: t.title, url: prUrl(t.iid, t) }));
  if (!merged.length) return { status: 'nothing' };
  const dropped = beads.filter((t) => t.status === 'dropped').map((t) => ({ id: t.iid, title: t.title, url: null, reason: oneLine(t.dropped?.reason ?? '') || 'no reason given' }));
  const branch = s.integration.branch;
  const tickets = finishedTickets(s);
  const file = join(dir, 'final-pr.md');
  const save = (text: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
  };
  const planTitle = s.epic?.title ?? `Run ${runId}`;
  const section = renderSection(runId, planTitle, merged, dropped, tickets);
  const comments = tickets.map((key) => {
    const links = Object.values(s.tickets).filter((t) => t.ticket === key && t.status === 'merged').map((t) => `- ${t.iid} ${plain(t.title)}: ${prUrl(t.iid, t) ?? 'no pull request'}`);
    return { key, text: `Every bead of this ticket was merged into ${branch} by inflow run ${runId}.\n\n${links.join('\n')}` };
  });
  const closeText = `Close the tickets of inflow run ${runId}\n\n${comments.length ? comments.map((c) => `## ${c.key}\n\n${c.text}\n`).join('\n') : 'No ticket has all its beads merged.\n'}`;
  const title = plain(planTitle);
  const saveFor = (base: string | undefined) => save(base === branch ? closeText : `${title}\n\n${section}\n`);
  /** Whether origin has all of the integration branch; null when that could not be checked. */
  const level = (): boolean | null => {
    try {
      const c = compareIntegration(repo, branch);
      return c.state === 'same' || c.state === 'behind';
    } catch {
      return null;
    }
  };
  const fail = (notDone: string, e: unknown, closed: string[] = []): FinishResult => ({ status: 'failed', branch, notDone, file, closed, pushed: level(), retried: !couldNotRun(e) });

  // Saved before anything that can fail, so the text to use by hand is there whatever happens next.
  saveFor(s.pullRequests?.defaultBranch);
  let host: PullRequestHost;
  let defaultBranch: string;
  try {
    host = opts.host ?? tryThree(() => makePullRequestHost(repo, cfg));
    defaultBranch = s.pullRequests?.defaultBranch || tryThree(() => host.repoInfo().defaultBranch);
  } catch (e) {
    return fail(`the final step could not start: ${message(e)}`, e);
  }
  saveFor(defaultBranch);

  /** Push the integration branch when origin lacks commits; origin having more is fine. */
  const pushed = () => {
    const c = compareIntegration(repo, branch);
    if (c.state === 'diverged') throw new InflowError('integration_diverged', `${branch} and origin/${branch} have each gained different commits`);
    if (c.state === 'missing' || c.state === 'ahead') syncIntegration(repo, branch);
  };

  if (branch !== defaultBranch) {
    try {
      tryThree(pushed);
      // Looked up again inside each try: a create whose answer was lost may have worked.
      return tryThree((): FinishResult => {
        const open = host.findPullRequest(branch, defaultBranch);
        if (open?.state === 'open') {
          const before = host.readDescription(open.number);
          const after = withSection(before, runId, section);
          if (after !== before) host.updateDescription(open.number, after);
          return { status: 'pull_request', branch, number: open.number, url: open.url, created: false, changed: after !== before, closes: tickets, file };
        }
        const made = host.openPullRequest({ title, body: `${section}\n`, head: branch, base: defaultBranch });
        return { status: 'pull_request', branch, number: made.number, url: made.url, created: true, changed: true, closes: tickets, file };
      });
    } catch (e) {
      return fail(`the final pull request from ${branch} to ${defaultBranch} was not opened or updated: ${message(e)}`, e);
    }
  }

  // The integration branch is the default branch: no pull request. Each finished ticket gets one comment and is closed.
  const closed: string[] = [];
  const already: string[] = [];
  const failed: string[] = [];
  let unrun: unknown = null;
  try {
    tryThree(pushed);
  } catch (e) {
    return fail(`${branch} could not be checked against or pushed to origin, so no ticket was closed: ${message(e)}`, e);
  }
  for (const c of comments) {
    const ref = parseKey(c.key);
    if (!ref) {
      failed.push(`${c.key} (not a ticket reference)`);
      continue;
    }
    try {
      (tryThree(() => host.commentAndCloseIssue(ref.project, ref.number, c.text)) === 'closed' ? closed : already).push(c.key);
    } catch (e) {
      if (couldNotRun(e)) unrun = e;
      failed.push(`${c.key} (${message(e)})`);
    }
  }
  if (failed.length) return fail(`these tickets were not commented on and closed: ${failed.join('; ')}`, unrun, closed);
  return { status: 'closed', branch, closed, alreadyClosed: already, file };
}

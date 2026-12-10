// Run no-mistakes on a bead and wait until its pull request is ready, needs a decision, failed or took too long.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { headCommit, isAncestor, mergeInProgress, trackedChanges } from '../git.ts';
import { beadDir, branchName, worktreePath } from '../paths.ts';
import type { Bead } from '../plan/model.ts';
import { adoptPushed } from './adopt.ts';
import { sameCommit } from './commit.ts';
import type { PullRequest } from './host.ts';
import { makePullRequestHost } from './index.ts';
import { endedWell, gateStep, isActive, NoMistakes, overriddenSteps, uncheckedRepair, unfixedAskUser, type Finding, type NoMistakesRun, type OpenFinding, type Override } from './no-mistakes.ts';
import { readPrRecord, savedDecisions, updatePrRecord, type PrRecord } from './record.ts';
import { fetchBranch } from './remote.ts';

export type DriveResult =
  /**
   * unfixed: ask-user findings approved or declined without a fix, by anyone. overrides: steps that did not pass and were
   * let through. Each is absent when there are none.
   */
  | { status: 'ready'; number: number; url: string; head: string; unfixed?: OpenFinding[]; overrides?: Override[] }
  | { status: 'gate'; step: string | null; round: number | null; findings: Finding[]; noMistakesRun: string; head: string | null; url: string | null }
  /** What the ended run checked is not what would be merged. The next call starts a new run. */
  | { status: 'recheck'; reason: string; url: string | null }
  | { status: 'failed'; reason: string; url: string | null }
  | { status: 'timed_out'; waitingFor: string; url: string | null };

export type DriveOptions = {
  repo: string;
  cfg: Config;
  runId: string;
  bead: string;
  integrationBranch: string;
  /** How long CI may take after the pull request's current head was pushed. */
  ciTimeoutMs?: number;
  /** The limit on the whole call. */
  maxMs?: number;
  pollMs?: number;
  /** How long GitHub gets to work out mergeability, or to show the first check after a hand-off. */
  settleMs?: number;
};

const HOUR = 3_600_000;
/** Failed looks in a row before giving up: 5 minutes at the normal interval. */
const MAX_LOOK_FAILURES = 30;
/** Looks to wait for a run that was just started to appear. */
const START_LOOKS = 6;
const REQUIRED_STEPS = ['review', 'test', 'pr'];

type BeadText = Pick<Bead, 'id' | 'title'> & Partial<Pick<Bead, 'scope' | 'acceptance' | 'ticketUrl'>> & { meta?: { visual?: string } };

/** "Fixes #12" in a bead's text would close the ticket if it were copied into the pull request. */
const noClosing = (text: string) =>
  text.replace(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?=(?:[\w.-]+\/[\w.-]+)?#\d|GH-\d|https?:\/\/\S+\/(?:issues|pull)\/\d)/gi, 'see ');

export function renderIntent(b: BeadText, integrationBranch: string): string {
  const section = (title: string, body: string | undefined) => (body?.trim() ? [`## ${title}`, '', noClosing(body.trim()), ''] : []);
  return [
    `# ${noClosing(b.title)}`,
    '',
    ...section('Scope', b.scope),
    ...section('Acceptance criteria', b.acceptance),
    '## Pull request',
    '',
    `The pull request goes into ${integrationBranch}.`,
    ...(b.ticketUrl ? [`Ticket: ${b.ticketUrl}`, 'Put that ticket line in the pull request as it is. The pull request must not close the ticket, so use no closing keyword.'] : []),
    ...(b.meta?.visual ? [`This changes how something looks: include a ${b.meta.visual} of the result in the pull request.`] : []),
    '',
  ].join('\n');
}

type Verdict =
  | { kind: 'ready' }
  /** Ready as far as GitHub says, but it may not have caught up yet. */
  | { kind: 'settling'; waitingFor: string }
  /** Only CI is left. */
  | { kind: 'ci'; waitingFor: string }
  | { kind: 'wait'; waitingFor: string }
  /** The run watches a pull request whose checks pass. It is ready once the run is handed off. */
  | { kind: 'green' }
  | { kind: 'failed'; reason: string };

const APPROVED_CI = 'Approving the ci step does not replace them: get the checks on GitHub to pass on this commit, then retry. A retry before that starts a new no-mistakes run';

const checksIn = (pr: PullRequest, state: 'fail' | 'pending') => pr.checks.filter((c) => c.state === state).map((c) => c.name);

/** Where a run and its open pull request stand. What was overridden is judged separately. */
export function judge(run: NoMistakesRun, pr: PullRequest | null): Verdict {
  const onHead = pr !== null && sameCommit(pr.headSha, run.head);
  if (run.outcome === 'passed-with-skips') return { kind: 'failed', reason: 'no-mistakes passed but skipped steps' };
  if (isActive(run)) {
    if (pr?.mergeable === 'conflict') return { kind: 'wait', waitingFor: 'no-mistakes to fix the conflict with the integration branch' };
    const step = run.steps.find((s) => s.status !== 'completed' && s.status !== 'skipped');
    if (onHead && pr.checks.every((c) => c.state === 'pass') && (step ? step.step === 'ci' && step.status === 'running' : run.outcome !== null)) return { kind: 'green' };
    return { kind: 'wait', waitingFor: step?.step === 'ci' ? 'CI to pass' : `no-mistakes to finish${step ? ` its ${step.step} step` : ''}` };
  }
  if (!endedWell(run)) {
    const failed = run.steps.filter((s) => s.status === 'failed').map((s) => s.step);
    return { kind: 'failed', reason: `no-mistakes ended as ${run.outcome ?? run.status}${failed.length ? ` (${failed.join(', ')})` : ''}` };
  }
  for (const name of REQUIRED_STEPS) {
    const status = run.steps.find((s) => s.step === name)?.status;
    if (status !== 'completed') return { kind: 'failed', reason: `no-mistakes did not complete its ${name} step (${status ?? 'missing'})` };
  }
  if (!pr) return { kind: 'wait', waitingFor: 'the pull request to show on GitHub' };
  if (!onHead) return { kind: 'wait', waitingFor: 'the pull request to be on the commit no-mistakes reports' };
  const failing = checksIn(pr, 'fail');
  // Also when the person approved the ci step: the checks on GitHub have to be green.
  if (failing.length || (run.ciOverrideReason && !pr.checks.length)) {
    const what = failing.length ? `checks failed: ${failing.join(', ')}` : 'the pull request has no checks';
    return { kind: 'failed', reason: `${what}${run.ciOverrideReason ? `. ${APPROVED_CI}` : ''}` };
  }
  const pending = checksIn(pr, 'pending');
  if (pending.length) return { kind: 'ci', waitingFor: `checks to finish: ${pending.join(', ')}` };
  if (run.outcome === 'handed-off' && !pr.checks.length) return { kind: 'settling', waitingFor: 'CI to start' };
  // A conflict with a branch the commit contains is out of date too.
  if (pr.mergeable !== 'yes') return { kind: 'settling', waitingFor: 'GitHub to say whether the pull request can merge' };
  return { kind: 'ready' };
}

export async function driveBead(opts: DriveOptions): Promise<DriveResult> {
  const { repo, cfg, runId, bead, integrationBranch } = opts;
  const { ciTimeoutMs = HOUR / 2, maxMs = 3 * HOUR, pollMs = 10_000, settleMs = 60_000 } = opts;
  const began = Date.now();
  const branch = branchName(cfg, runId, bead);
  const worktree = worktreePath(repo, cfg, runId, bead);
  if (!existsSync(worktree)) throw new InflowError('worktree_missing', `${worktree} does not exist`);
  const dir = beadDir(repo, runId, bead);
  const beadFile = join(dir, 'bead.json');
  if (!existsSync(beadFile)) throw new InflowError('bead_not_fetched', `${beadFile} is missing; run inflow beads fetch first`);
  const host = makePullRequestHost(repo, cfg);
  const nm = new NoMistakes(worktree);
  const update = (change: Parameters<typeof updatePrRecord>[3], known: Parameters<typeof updatePrRecord>[4] = []) => updatePrRecord(repo, runId, bead, change, known);

  const decisions = savedDecisions(repo, runId, bead);
  if (decisions) update({ decisions });

  /** Ask-user findings of every step that ran, approved or declined without a fix. Those an override covers are left out. */
  const unfixedIn = (run: NoMistakesRun, overrides: Override[]): OpenFinding[] =>
    run.steps
      .filter((s) => s.status !== 'pending' && s.status !== 'skipped')
      .flatMap(({ step }) => unfixedAskUser(nm.rounds(step)).map((f) => ({ ...f, step, runId: run.id })))
      .filter((f) => !overrides.some((o) => o.step === f.step && o.round === f.round));

  /** Why what an ended run checked is not what would be merged, or null when it is. */
  const whyRecheck = (run: NoMistakesRun): string | null => {
    const onOrigin = (name: string) => {
      const commit = fetchBranch(worktree, name);
      if (!commit) throw new InflowError('fetch_failed', `${name} is not on origin`);
      return commit;
    };
    const pushed = onOrigin(branch);
    if (!sameCommit(pushed, run.head)) return `the pull request's branch is at ${pushed.slice(0, 12)}, but no-mistakes checked ${run.head?.slice(0, 12) ?? 'nothing'}`;
    if (!isAncestor(worktree, onOrigin(integrationBranch), pushed)) return `${integrationBranch} moved: ${pushed.slice(0, 12)} does not contain its latest commit`;
    if (uncheckedRepair(nm.rounds('ci'), nm.rounds('test'))) return 'no-mistakes repaired CI and did not review and test the result';
    return null;
  };

  const look = () => {
    const { run } = nm.status();
    const pr = host.findPullRequest(branch, integrationBranch);
    const rec = update(pr ? { number: pr.number, url: pr.url, pushedHead: pr.headSha } : {}, [pr?.headSha]);
    return { run, pr, rec };
  };
  const closed = (pr: PullRequest | null): DriveResult | null =>
    pr && pr.state !== 'open' ? { status: 'failed', reason: `pull request #${pr.number} was ${pr.state} by someone else`, url: pr.url } : null;

  /** Whether the run covers the worktree's HEAD, so joining it skips no commit. */
  const covers = (run: NoMistakesRun, head: string, rec: PrRecord) =>
    rec.knownHeads.includes(head) ||
    sameCommit(run.head, head) ||
    (run.head !== null && isAncestor(worktree, head, run.head)) ||
    // A call that died between starting this run and recording it.
    (rec.submittedHead === head && run.id !== rec.runId);

  /** Start a run on HEAD, with every pushed commit in it. Returns the reason when no run came of it. */
  const start = async (): Promise<string | null> => {
    if (mergeInProgress(worktree)) throw new InflowError('uncommitted_changes', `${worktree} has an unfinished merge`);
    const dirty = trackedChanges(worktree);
    if (dirty.length) throw new InflowError('uncommitted_changes', `${worktree} has uncommitted changes`, dirty);
    adoptPushed({ repo, cfg, runId, bead, endRun: false });
    const head = headCommit(worktree);
    const intent = join(dir, 'intent.md');
    writeFileSync(intent, renderIntent(JSON.parse(readFileSync(beadFile, 'utf8')) as BeadText, integrationBranch));
    const before = nm.status().run?.id ?? null;
    update({ runId: before, submittedHead: head, ciHead: null, ciSince: null });
    let problem: string | null;
    try {
      problem = nm.start(integrationBranch, intent);
    } catch (e) {
      // It may have started the run before it hung, so look before giving up.
      if (!(e instanceof InflowError) || e.kind !== 'exec_failed') throw e;
      problem = e.message;
    }
    for (let i = 0; i < START_LOOKS; i++) {
      if (i) await sleep(pollMs);
      let run: NoMistakesRun | null;
      try {
        run = nm.status().run;
      } catch {
        continue;
      }
      if (run && (run.id !== before || (!problem && isActive(run) && sameCommit(run.head, head)))) {
        update({ runId: run.id }, [head]);
        return null;
      }
      if (problem) break;
    }
    return problem ? `no-mistakes did not start: ${problem}` : `no-mistakes did not start a run for ${head.slice(0, 12)}`;
  };

  // Join what is there, or start.
  {
    const { run, pr, rec } = look();
    const over = closed(pr);
    if (over) return over;
    let covered = run !== null && covers(run, headCommit(worktree), rec);
    if (run && !covered) {
      // Without pr.json, or behind the pushed commits: level the worktree first, then look again.
      adoptPushed({ repo, cfg, runId, bead, endRun: false });
      covered = covers(run, headCommit(worktree), rec);
    }
    if (covered) update({}, [headCommit(worktree)]);
    const rejoin = run !== null && covered && (isActive(run) || (pr !== null && ['ready', 'settling', 'ci'].includes(judge(run, pr).kind) && !whyRecheck(run)));
    if (!rejoin) {
      const problem = await start();
      if (problem) return { status: 'failed', reason: problem, url: pr?.url ?? null };
    }
  }

  let lookFailures = 0;
  let settling = null as { head: string; since: number } | null;
  let waitingFor = 'no-mistakes to report';
  let url = readPrRecord(repo, runId, bead).url;
  for (;;) {
    let step: DriveResult | null = null;
    try {
      const { run, pr, rec } = look();
      url = pr?.url ?? run?.prUrl ?? url;
      step = closed(pr);
      if (!step && !run) throw new InflowError('no_mistakes_failed', 'no-mistakes no longer reports a run for this branch');
      if (!step && run) {
        update({ runId: run.id }, [run.head]);
        if (run.awaiting && isActive(run)) {
          const name = gateStep(run);
          const last = name ? nm.rounds(name).at(-1) : undefined;
          step = { status: 'gate', step: name, round: last?.round ?? null, findings: last?.findings ?? [], noMistakesRun: run.id, head: run.head, url };
        } else {
          const v = judge(run, pr);
          const now = Date.now();
          if ('waitingFor' in v) waitingFor = v.waitingFor;
          let ready = v.kind === 'ready';
          if (v.kind === 'settling') {
            if (settling?.head !== pr!.headSha) settling = { head: pr!.headSha, since: now };
            ready = now - settling.since >= settleMs;
          } else {
            settling = null;
          }
          const ciDone = v.kind === 'ready' || (v.kind === 'green' && pr!.checks.length > 0);
          if (ciDone) update({ ciPassedHead: pr!.headSha });
          const stale = v.kind !== 'failed' && endedWell(run) ? whyRecheck(run) : null;
          let refused: string | null = null;
          if (v.kind === 'green') {
            // Just after the integration branch moved, no-mistakes can refuse for a while.
            refused = nm.handoff();
            waitingFor = `no-mistakes to hand off the pull request${refused ? ` (it said: ${refused})` : ''}`;
          }
          if (stale) {
            step = { status: 'recheck', reason: stale, url };
          } else if (ready) {
            const overrides = overriddenSteps(run, (name) => nm.rounds(name));
            const unfixed = unfixedIn(run, overrides);
            update({ readyHead: pr!.headSha });
            step = { status: 'ready', number: pr!.number, url: pr!.url, head: pr!.headSha, ...(unfixed.length ? { unfixed } : {}), ...(overrides.length ? { overrides } : {}) };
          } else if (v.kind === 'failed') {
            step = { status: 'failed', reason: v.reason, url };
          } else if (v.kind !== 'settling' && run.steps.some((s) => s.step === 'pr' && s.status === 'completed')) {
            // Until this run's pr step is done, the pull request may still be on an earlier run's head.
            const head = pr?.headSha ?? run.head ?? '';
            // A check that runs again after CI passed gets the whole limit again.
            const again = v.kind === 'ci' && rec.ciPassedHead === head;
            const timer = rec.ciHead === head && !again ? rec : update({ ciHead: head, ciSince: now, ...(again ? { ciPassedHead: null } : {}) });
            const counts = v.kind === 'green' ? refused !== null : timer.ciPassedHead !== head;
            if (counts && now - (timer.ciSince ?? now) >= ciTimeoutMs) step = { status: 'timed_out', waitingFor, url };
          }
        }
      }
      lookFailures = 0;
    } catch (e) {
      // A dropped connection must not end a wait that can take hours.
      if (!(e instanceof InflowError) || e.kind === 'missing_command' || ++lookFailures >= MAX_LOOK_FAILURES) throw e;
    }
    if (step) return step;
    const left = maxMs - (Date.now() - began);
    if (left <= 0) return { status: 'timed_out', waitingFor, url };
    await sleep(Math.min(pollMs, left));
  }
}

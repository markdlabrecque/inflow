// Bring the commits no-mistakes pushed into the bead's worktree without losing work it never saw.
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { InflowError } from '../errors.ts';
import { sleepSync } from '../exec.ts';
import { currentBranch, git, headCommit, isAncestor, mergeInProgress, trackedChanges } from '../git.ts';
import { branchName, worktreePath } from '../paths.ts';
import { isActive, NoMistakes } from './no-mistakes.ts';
import { readPrRecord, updatePrRecord } from './record.ts';
import { gitNet } from './remote.ts';

export type AdoptResult = {
  /** current: the worktree already had every pushed commit. moved: the commits were rewritten, so the branch was moved to the pushed or recovered ones. */
  status: 'current' | 'fast_forwarded' | 'moved';
  head: string;
  previousHead: string;
  /** null when the branch is not on origin. */
  pushedHead: string | null;
  /** The ref that keeps the old commit after a move. */
  keptRef: string | null;
};

const NET_TIMEOUT_MS = 5 * 60_000;

/** Fetch the bead branch and return its commit on origin, or null when origin lacks it. */
export function fetchPushed(worktree: string, branch: string): string | null {
  const ref = `refs/heads/${branch}`;
  const listed = gitNet(worktree, ['ls-remote', '--heads', 'origin', ref], NET_TIMEOUT_MS);
  if (listed.code !== 0) throw new InflowError('fetch_failed', `can't reach origin: ${(listed.stderr || listed.stdout).trim()}`);
  if (!listed.stdout.trim()) return null;
  const fetched = gitNet(worktree, ['fetch', 'origin', ref], NET_TIMEOUT_MS);
  if (fetched.code !== 0) throw new InflowError('fetch_failed', `can't fetch ${branch} from origin: ${(fetched.stderr || fetched.stdout).trim()}`);
  return git(worktree, ['rev-parse', 'FETCH_HEAD^{commit}']);
}

/** Untracked files, ignored ones included, that checking out the commit would overwrite: git reset --hard doesn't spare them. */
function untrackedInTheWay(worktree: string, target: string): string[] {
  const added = git(worktree, ['diff', '--no-renames', '--name-only', '--diff-filter=A', '-z', 'HEAD', target]).split('\0').filter(Boolean);
  const hit = new Set<string>();
  for (const path of added) {
    // From the top folder down to the first thing that isn't a folder: a file can be where a folder is needed.
    const parts = path.split('/');
    for (let n = 1; n <= parts.length; n++) {
      const p = parts.slice(0, n).join('/');
      const stat = lstatSync(join(worktree, p), { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isDirectory() && n < parts.length) continue;
      if (git(worktree, ['--literal-pathspecs', 'ls-files', '--others', '-z', '--', p])) hit.add(p);
      break;
    }
  }
  return [...hit];
}

export function adoptPushed(opts: { repo: string; cfg: Config; runId: string; bead: string; endRun: boolean; /** Wait between looks at a run being stopped. */ pollMs?: number }): AdoptResult {
  const { repo, cfg, runId, bead } = opts;
  const branch = branchName(cfg, runId, bead);
  const worktree = worktreePath(repo, cfg, runId, bead);
  if (!existsSync(worktree)) throw new InflowError('worktree_missing', `${worktree} does not exist`);
  const nm = new NoMistakes(worktree);

  const seen = (head: string, pushed: string | null) =>
    readPrRecord(repo, runId, bead).knownHeads.includes(head) || (pushed !== null && isAncestor(worktree, head, pushed));
  /** Whether a commit has the pushed one, or has commits recovered from a run that replaced it. */
  const contains = (rev: string, pushed: string, recoveries = readPrRecord(repo, runId, bead).recoveries): boolean =>
    isAncestor(worktree, pushed, rev) ||
    recoveries.some((r) => isAncestor(worktree, r.to, rev) && contains(r.from, pushed, recoveries.filter((other) => other !== r)));
  const isCurrent = (pushed: string | null) => pushed === null || contains('HEAD', pushed);
  const refuse = (why: string, details?: unknown) => {
    throw new InflowError('unseen_work', `${worktree} can't take the pushed commits: ${why}`, details);
  };
  const checkSafe = (pushed: string) => {
    if (currentBranch(worktree) !== branch) refuse(`it is not on ${branch}`);
    if (mergeInProgress(worktree)) refuse('it has an unfinished merge');
    const dirty = trackedChanges(worktree);
    if (dirty.length) refuse('it has uncommitted changes', dirty);
    const head = headCommit(worktree);
    if (!seen(head, pushed)) refuse(`${head.slice(0, 12)} has commits no-mistakes never saw`, { head, pushed });
    const inTheWay = untrackedInTheWay(worktree, pushed);
    if (inTheWay.length) refuse('untracked files would be overwritten', inTheWay);
  };
  const keep = (head: string) => {
    const ref = `refs/inflow/${runId}/${bead}/${head.slice(0, 12)}`;
    git(worktree, ['update-ref', ref, head]);
    return ref;
  };

  const previousHead = headCommit(worktree);
  /** Note what "axi sync --recover" did to the branch. */
  const recovered = (wasSeen: boolean) => {
    const head = headCommit(worktree);
    const rewritten = !isAncestor(worktree, previousHead, head);
    if (wasSeen) {
      // The old pull request head must not replace these commits, now or in a later call.
      const { recoveries } = readPrRecord(repo, runId, bead);
      updatePrRecord(repo, runId, bead, rewritten ? { recoveries: [...recoveries, { from: previousHead, to: head }] } : {}, [head]);
    } else if (rewritten) {
      // It left out commits no-mistakes never saw, so go back to them.
      keep(head);
      git(worktree, ['reset', '--hard', previousHead]);
    }
  };
  let pushed = fetchPushed(worktree, branch);
  // Before stopping a run too, so a refusal changes nothing.
  if (!isCurrent(pushed)) checkSafe(pushed!);

  if (opts.endRun && endActiveRun(nm, opts.pollMs ?? 1000)) {
    const wasSeen = seen(previousHead, pushed);
    if (nm.status().recoverCustody && !trackedChanges(worktree).length && !mergeInProgress(worktree)) {
      keep(previousHead);
      try {
        nm.sync(true);
      } finally {
        // Also when it hung: it may have moved the branch by then.
        recovered(wasSeen);
      }
    }
    // The run may have pushed once more before it stopped.
    pushed = fetchPushed(worktree, branch);
  }

  const done = (status: AdoptResult['status'], keptRef: string | null = null): AdoptResult => {
    updatePrRecord(repo, runId, bead, pushed ? { pushedHead: pushed } : {}, [pushed]);
    return { status, head: headCommit(worktree), previousHead, pushedHead: pushed, keptRef };
  };
  const unchangedOrForwarded = () => {
    const head = headCommit(worktree);
    if (head === previousHead) return done('current');
    return isAncestor(worktree, previousHead, head) ? done('fast_forwarded') : done('moved', keep(previousHead));
  };

  if (isCurrent(pushed)) return unchangedOrForwarded();
  checkSafe(pushed!);
  nm.sync(); // Refuses after a rebase; what counts is where HEAD is afterwards.
  pushed = fetchPushed(worktree, branch);
  if (isCurrent(pushed)) return unchangedOrForwarded();

  checkSafe(pushed!);
  const head = headCommit(worktree);
  const forward = isAncestor(worktree, previousHead, pushed!) && isAncestor(worktree, head, pushed!);
  const keptRef = keep(head);
  git(worktree, ['reset', '--hard', pushed!]);
  return done(forward ? 'fast_forwarded' : 'moved', keptRef);
}

/** Stop the run on the worktree's branch. False when none was active and nothing is left to recover. */
function endActiveRun(nm: NoMistakes, pollMs: number): boolean {
  const before = nm.status();
  if (!before.run || !isActive(before.run)) return before.recoverCustody;
  const r = nm.abort(before.run.id);
  for (let i = 0; i < 15; i++) {
    const { run } = nm.status();
    if (!run || !isActive(run)) return true;
    sleepSync(pollMs);
  }
  throw new InflowError('no_mistakes_failed', `no-mistakes run ${before.run.id} did not stop: ${(r.stderr || r.stdout).trim()}`);
}

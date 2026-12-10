#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { bdEnsure, bdPassthrough, bdStatus } from '../src/bd/commands.ts';
import { loadConfig, requireConfig } from '../src/config.ts';
import { InflowError } from '../src/errors.ts';
import { runGates } from '../src/gates.ts';
import { isIgnored, repoRoot } from '../src/git.ts';
import { init } from '../src/init.ts';
import { applyLabelEvent, LABEL_EVENTS, type LabelEvent } from '../src/labels.ts';
import { claimBead, closeBead, detachBead, dropBead, fetchBead, finishRun, outsideFields, releaseBead, runBeadIds, startRun, syncBeads } from '../src/make/beads.ts';
import { withOutsideCheck } from '../src/make/outside.ts';
import { makePreflight } from '../src/make/preflight.ts';
import { adoptPushed } from '../src/pr/adopt.ts';
import { completeBead } from '../src/pr/complete.ts';
import { driveBead } from '../src/pr/drive.ts';
import { finishRun as finishPullRequests } from '../src/pr/finish.ts';
import { publishEvidence } from '../src/pr/evidence.ts';
import { dropPullRequest } from '../src/pr/drop.ts';
import { asOnlyDrive, stopDrive } from '../src/pr/stop-drive.ts';
import { syncIntegration } from '../src/pr/remote.ts';
import { mergeTicket } from '../src/merge.ts';
import { checkBead } from '../src/paths.ts';
import { planApprove, planContext, planShow } from '../src/plan/commands.ts';
import { createTicket, readTickets, updateTicket } from '../src/plan/tickets.ts';
import { dryRunPlan, writePlan, type PlanFile } from '../src/plan/write.ts';
import { reconcile } from '../src/reconcile.ts';
import { trackerFor } from '../src/tracker/for-repo.ts';
import { describeTracker, makeTracker } from '../src/tracker/index.ts';
import { parseRef } from '../src/tracker/refs.ts';
import { cleanupTicket, startTicket } from '../src/worktree.ts';

const USAGE = `inflow: deterministic steps for /inflow:plan and /inflow:make. Every command prints JSON.

  inflow init [--force]          write .claude/inflow.yaml from what the repository holds
  inflow check

  inflow bd ensure | status      install inflow's pinned bd into the plugin data folder, or report on it
  inflow bd -- <args>            a read-only bd command against the repository's beads

  inflow plan context            bd, existing plans and the tickets they cover, the tracker
  inflow plan write --file plan.json [--dry-run]    --dry-run checks the plan and prints what plan show would, writing nothing
  inflow plan show [--epic ID]
  inflow plan approve [--epic ID]

  inflow tracker detect
  inflow tracker read --tickets 12,15
  inflow tracker update --ticket 12 --body-file FILE      only with the person's permission
  inflow tracker create --title T --body-file FILE        only after the person picked and saw the draft
  inflow tracker label --ticket group/repo#12 --event start|merged|dropped

  inflow make preflight [--epic ID]
  inflow make sync   --integration-branch BRANCH    pull_requests only: push or fast-forward it to match origin
  inflow make start  --run-id ID --epic ID
  inflow make finish --run-id ID [--epic ID]

  inflow beads fetch  --run-id ID --bead ID
  inflow beads claim  --bead ID
  inflow beads close  --bead ID --reason TEXT
  inflow beads drop   --bead ID --reason TEXT
  inflow beads detach --bead DEPENDENT --blocker ID --reason TEXT
  inflow beads release --bead ID --reason TEXT    back to open and unassigned, with a note (a cancelled run)
  inflow beads sync   --run-id ID

  inflow git start   --run-id ID --bead ID --integration-branch BRANCH
  inflow git gate    --run-id ID --bead ID --gates test,lint [--reuse]
  inflow git merge   --run-id ID --bead ID --integration-branch BRANCH [--pull-request]
                                 --pull-request: merge only the commit pr drive reported ready, if it contains BRANCH, then push BRANCH
  inflow git cleanup --run-id ID --bead ID --integration-branch BRANCH [--keep-branch] [--force] [--discard-branch]
                                 --discard-branch: delete the branch even when it is not merged (a cancelled run)
  inflow git reconcile --run-id ID

  inflow pr drive --run-id ID --bead ID --integration-branch BRANCH [--ci-timeout-ms N]
                                 run no-mistakes on the bead, or rejoin it, until: ready | gate | recheck | failed | timed_out
                                 (stopped when another call for the bead replaced it)
  inflow pr adopt --run-id ID --bead ID [--end-run]    bring the pushed commits into the bead's worktree
  inflow pr complete --run-id ID --bead ID [--no-wait]    after the merge: completed (its branch on GitHub is deleted) | waiting
  inflow pr evidence --run-id ID --bead ID [--merge-commit SHA]    write or update the bead's one inflow comment on its pull request
                                 ok | media_missing (a screenshot or video bead whose pull request has none; checked before the merge only)
  inflow pr finish --run-id ID    after the run: open (or add this run's section to) the one final pull request, or comment on and close the finished tickets
                                 pull_request | closed | nothing (no bead merged) | failed (what was not done, and the file with the text to use)
  inflow pr drop --run-id ID --bead ID --reason TEXT    stop its no-mistakes run and close its pull request; the branch stays

Every command takes --repo PATH (default: the repository containing the current folder).
Exit code 0 means the command ran; check "status" for outcomes such as conflict or gate_failed.
Exit code 1 means it could not run: { ok: false, error: { kind, message, details } }.`;

const OPTIONS = {
  repo: { type: 'string' },
  tickets: { type: 'string' },
  ticket: { type: 'string' },
  bead: { type: 'string' },
  blocker: { type: 'string' },
  reason: { type: 'string' },
  'run-id': { type: 'string' },
  'integration-branch': { type: 'string' },
  gates: { type: 'string' },
  event: { type: 'string' },
  reuse: { type: 'boolean' },
  'keep-branch': { type: 'boolean' },
  'discard-branch': { type: 'boolean' },
  force: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  epic: { type: 'string' },
  file: { type: 'string' },
  title: { type: 'string' },
  'body-file': { type: 'string' },
  'ci-timeout-ms': { type: 'string' },
  'pull-request': { type: 'boolean' },
  'end-run': { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  'merge-commit': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

/** A bead write with the outside-change check around it. */
function checked<T extends object>(repo: string, touched: string[], fn: () => T): T & { changedOutside?: unknown; outsideCheckError?: string } {
  const c = withOutsideCheck(repo, touched, fn);
  return { ...c.result, ...outsideFields(c) };
}

function need(values: Values, name: keyof Values): string {
  const v = values[name];
  if (typeof v !== 'string' || v === '') throw new InflowError('bad_argument', `--${name} is required`);
  return v;
}

const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

function findRepo(dir: string): string {
  try {
    return realpathSync(repoRoot(dir));
  } catch {
    throw new InflowError('not_a_repo', `${dir} is not inside a git repository`);
  }
}

/** `inflow bd ...`: handled before parseArgs, because the passthrough forwards bd's own flags. */
async function bdCommand(argv: string[]): Promise<{ code: number; out: unknown; raw?: boolean }> {
  const [, sub, ...rest] = argv;
  let repoArg: string | undefined;
  const i = rest.indexOf('--repo');
  if (sub !== '--' && i >= 0) repoArg = rest[i + 1];
  const tryRepo = (dir: string) => {
    try {
      return findRepo(dir);
    } catch {
      return null;
    }
  };
  switch (sub) {
    case 'ensure':
      return { code: 0, out: await bdEnsure() };
    case 'status':
      return { code: 0, out: bdStatus(tryRepo(repoArg ?? process.cwd())) };
    case '--': {
      // Run from inside the repository, or set INFLOW_REPO: --repo would be taken for a bd flag.
      const r = bdPassthrough(findRepo(process.env.INFLOW_REPO ?? process.cwd()), rest);
      process.stderr.write(r.stderr);
      return { code: r.code, out: r.stdout, raw: true };
    }
    default:
      throw new InflowError('bad_argument', 'usage: inflow bd ensure | inflow bd status | inflow bd -- <read-only bd command>');
  }
}

async function main(argv: string[]): Promise<{ code: number; out: unknown; raw?: boolean }> {
  if (argv[0] === 'bd') return bdCommand(argv);
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [group, sub] = positionals;
  if (values.help || !group) return { code: values.help ? 0 : 1, out: USAGE };
  const repo = findRepo(values.repo ?? process.cwd());
  const command = sub ? `${group} ${sub}` : group;
  const bead = () => checkBead(need(values, 'bead'));

  switch (command) {
    case 'init': {
      const r = init(repo, { force: values.force ?? false });
      return { code: r.ok ? 0 : 1, out: r };
    }

    case 'check': {
      const v = loadConfig(repo);
      const warnings = [...v.warnings];
      if (v.config) {
        for (const path of [join('.claude', 'inflow-runs', 'x'), join(v.config.worktree.root, 'x')]) {
          if (!isIgnored(repo, path)) warnings.push({ path: join(path, '..'), message: 'should be gitignored' });
        }
      }
      return { code: v.errors.length ? 1 : 0, out: { ok: v.errors.length === 0, errors: v.errors, warnings, config: v.config } };
    }

    case 'plan context':
      return { code: 0, out: await planContext(repo) };

    case 'plan show':
      return { code: 0, out: planShow(repo, values.epic) };

    case 'plan write': {
      const file = need(values, 'file');
      let plan: PlanFile;
      try {
        plan = JSON.parse(readFileSync(file, 'utf8'));
      } catch (e) {
        throw new InflowError('bad_argument', `${file} is not readable JSON: ${(e as Error).message}`);
      }
      if (values['dry-run']) {
        const r = dryRunPlan(repo, plan);
        return { code: r.ok ? 0 : 1, out: r };
      }
      return { code: 0, out: writePlan(repo, plan) };
    }

    case 'plan approve':
      return { code: 0, out: planApprove(repo, values.epic) };

    case 'tracker detect':
      return { code: 0, out: { ok: true, ...describeTracker(trackerFor(repo)) } };

    case 'tracker read': {
      const r = readTickets(repo, trackerFor(repo), list(need(values, 'tickets')));
      return { code: r.problems.length ? 1 : 0, out: { ok: r.problems.length === 0, ...r } };
    }

    case 'tracker update': {
      const body = readFileSync(need(values, 'body-file'), 'utf8');
      return { code: 0, out: { ok: true, ...updateTicket(repo, trackerFor(repo), need(values, 'ticket'), body) } };
    }

    case 'tracker create': {
      const body = readFileSync(need(values, 'body-file'), 'utf8');
      return { code: 0, out: { ok: true, ...createTicket(repo, trackerFor(repo), need(values, 'title'), body) } };
    }

    case 'tracker label': {
      const cfg = requireConfig(repo);
      const tracker = makeTracker(repo, cfg);
      const event = need(values, 'event') as LabelEvent;
      if (!LABEL_EVENTS.includes(event)) throw new InflowError('bad_argument', `--event must be one of ${LABEL_EVENTS.join(', ')}`);
      const ref = parseRef(need(values, 'ticket'), tracker.project);
      if (!ref) throw new InflowError('bad_argument', `"${values.ticket}" is not a ticket reference`);
      const r = applyLabelEvent(tracker, cfg, ref, event);
      if (!r.ok) throw new InflowError('label_failed', `label write failed after ${r.attempts} attempts: ${r.error}`, r);
      return { code: 0, out: r };
    }

    case 'make preflight': {
      const r = await makePreflight(repo, { epic: values.epic });
      return { code: r.ok ? 0 : 1, out: r };
    }

    case 'make sync': {
      const cfg = requireConfig(repo);
      if (!cfg.pullRequests.enabled) throw new InflowError('pr_disabled', 'pull_requests is not enabled in .claude/inflow.yaml, so there is nothing to sync');
      const r = syncIntegration(repo, need(values, 'integration-branch'));
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'make start':
      return { code: 0, out: { ok: true, ...startRun(repo, need(values, 'run-id'), need(values, 'epic')) } };

    case 'make finish':
      return { code: 0, out: { ok: true, ...finishRun(repo, need(values, 'run-id'), values.epic ?? null) } };

    case 'beads fetch':
      return { code: 0, out: { ok: true, ...fetchBead(repo, need(values, 'run-id'), bead()) } };

    case 'beads claim':
      return { code: 0, out: { ok: true, ...checked(repo, [bead()], () => claimBead(repo, bead())) } };

    case 'beads close':
      return { code: 0, out: { ok: true, ...checked(repo, [bead()], () => closeBead(repo, bead(), need(values, 'reason'))) } };

    case 'beads drop':
      return { code: 0, out: { ok: true, ...checked(repo, [bead()], () => dropBead(repo, bead(), need(values, 'reason'))) } };

    case 'beads detach':
      return { code: 0, out: { ok: true, ...checked(repo, [bead()], () => detachBead(repo, bead(), checkBead(need(values, 'blocker')), need(values, 'reason'))) } };

    case 'beads release':
      return { code: 0, out: { ok: true, ...checked(repo, [bead()], () => releaseBead(repo, bead(), need(values, 'reason'))) } };

    case 'beads sync':
      return { code: 0, out: { ok: true, ...checked(repo, runBeadIds(repo, need(values, 'run-id')), () => syncBeads(repo, need(values, 'run-id'))) } };

    case 'git start': {
      const cfg = requireConfig(repo);
      const r = await startTicket({ repo, cfg, runId: need(values, 'run-id'), ticket: bead(), integrationBranch: need(values, 'integration-branch') });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git gate': {
      const cfg = requireConfig(repo);
      const r = await runGates({ repo, cfg, runId: need(values, 'run-id'), ticket: bead(), gates: list(need(values, 'gates')), reuse: values.reuse ?? false });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git merge': {
      const cfg = requireConfig(repo);
      const r = await mergeTicket({
        repo,
        cfg,
        runId: need(values, 'run-id'),
        ticket: bead(),
        integrationBranch: need(values, 'integration-branch'),
        pullRequest: values['pull-request'] ?? false,
      });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git cleanup': {
      const cfg = requireConfig(repo);
      const r = await cleanupTicket({
        repo,
        cfg,
        runId: need(values, 'run-id'),
        ticket: bead(),
        integrationBranch: need(values, 'integration-branch'),
        keepBranch: values['keep-branch'] ?? false,
        force: values.force ?? false,
        discardBranch: values['discard-branch'] ?? false,
      });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git reconcile': {
      const cfg = requireConfig(repo);
      return { code: 0, out: { ok: true, ...reconcile(repo, cfg, need(values, 'run-id')) } };
    }

    // The pr commands take pull_requests values as flags: a merge can change the workflow file during a run.
    case 'pr drive': {
      const ms = values['ci-timeout-ms'];
      if (ms !== undefined && !/^[1-9]\d*$/.test(ms)) throw new InflowError('bad_argument', '--ci-timeout-ms must be a whole number of milliseconds above 0');
      const drive = {
        repo,
        cfg: requireConfig(repo),
        runId: need(values, 'run-id'),
        bead: bead(),
        integrationBranch: need(values, 'integration-branch'),
        ...(ms === undefined ? {} : { ciTimeoutMs: Number(ms) }),
      };
      const r = await asOnlyDrive(repo, drive.runId, drive.bead, () => driveBead(drive));
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'pr adopt': {
      if (values['end-run']) stopDrive(repo, need(values, 'run-id'), bead());
      const r = adoptPushed({ repo, cfg: requireConfig(repo), runId: need(values, 'run-id'), bead: bead(), endRun: values['end-run'] ?? false });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'pr complete': {
      const r = await completeBead({ repo, cfg: requireConfig(repo), runId: need(values, 'run-id'), bead: bead(), ...(values['no-wait'] ? { maxMs: 0 } : {}) });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'pr evidence': {
      const mergeCommit = values['merge-commit'];
      if (mergeCommit !== undefined && !/^[0-9a-f]{7,64}$/.test(mergeCommit)) throw new InflowError('bad_argument', '--merge-commit must be a commit id');
      const r = publishEvidence({ repo, cfg: requireConfig(repo), runId: need(values, 'run-id'), bead: bead(), ...(mergeCommit ? { mergeCommit } : {}) });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'pr finish': {
      const r = finishPullRequests({ repo, cfg: requireConfig(repo), runId: need(values, 'run-id') });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'pr drop': {
      const r = dropPullRequest({ repo, cfg: requireConfig(repo), runId: need(values, 'run-id'), bead: bead(), reason: need(values, 'reason') });
      return { code: 0, out: { ok: true, ...r } };
    }

    default:
      throw new InflowError('bad_argument', `unknown command "${command}"\n\n${USAGE}`);
  }
}

try {
  const { code, out, raw } = await main(process.argv.slice(2));
  if (raw) process.stdout.write(String(out));
  else process.stdout.write(typeof out === 'string' ? `${out}\n` : `${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = code;
} catch (e) {
  const error =
    e instanceof InflowError
      ? { kind: e.kind, message: e.message, details: e.details }
      : { kind: e instanceof TypeError && /parseArgs|Unknown option/.test(String(e)) ? 'bad_argument' : 'internal', message: (e as Error).message };
  process.stdout.write(`${JSON.stringify({ ok: false, error }, null, 2)}\n`);
  process.exitCode = 1;
}

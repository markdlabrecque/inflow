#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, requireConfig } from '../src/config.ts';
import { InflowError } from '../src/errors.ts';
import { fetchTicket } from '../src/fetch.ts';
import { init } from '../src/init.ts';
import { runGates } from '../src/gates.ts';
import { isIgnored, repoRoot } from '../src/git.ts';
import { buildGraph } from '../src/graph.ts';
import { applyLabelEvent, LABEL_EVENTS, type LabelEvent } from '../src/labels.ts';
import { mergeTicket } from '../src/merge.ts';
import { checkTicket, ticketDir } from '../src/paths.ts';
import { describeGraphProblem, preflight } from '../src/preflight.ts';
import { reconcile } from '../src/reconcile.ts';
import { describeTracker, makeTracker } from '../src/tracker/index.ts';
import { cleanupTicket, startTicket } from '../src/worktree.ts';
import { bdEnsure, bdPassthrough, bdStatus } from '../src/bd/commands.ts';
import { planApprove, planContext, planShow } from '../src/plan/commands.ts';
import { createTicket, readTickets, updateTicket } from '../src/plan/tickets.ts';
import { writePlan, type PlanFile } from '../src/plan/write.ts';
import { trackerFor } from '../src/tracker/for-repo.ts';

const USAGE = `inflow: deterministic steps for the Claude Code ticket workflow. Every command prints JSON.

  inflow init [--force]   write .claude/inflow.yaml from what the repository holds
  inflow check
  inflow preflight --tickets 12,15 [--after A:B]... [--ignore-edge A:B]...
  inflow tracker detect
  inflow tracker graph --tickets 12,15 [--after A:B]... [--ignore-edge A:B]...
  inflow tracker fetch --run-id ID --ticket 12
  inflow tracker label --ticket 12 --event start|merged|dropped
  inflow git start   --run-id ID --ticket 12 --integration-branch BRANCH
  inflow git gate    --run-id ID --ticket 12 --gates test,lint [--reuse]
  inflow git merge   --run-id ID --ticket 12 --integration-branch BRANCH
  inflow git cleanup --run-id ID --ticket 12 --integration-branch BRANCH [--keep-branch] [--force]
  inflow git reconcile --run-id ID

Every command takes --repo PATH (default: the repository containing the current folder).
Exit code 0 means the command ran; check "status" for outcomes such as conflict or gate_failed.
Exit code 1 means it could not run: { ok: false, error: { kind, message, details } }.`;

const OPTIONS = {
  repo: { type: 'string' },
  tickets: { type: 'string' },
  ticket: { type: 'string' },
  after: { type: 'string', multiple: true },
  'ignore-edge': { type: 'string', multiple: true },
  'run-id': { type: 'string' },
  'integration-branch': { type: 'string' },
  gates: { type: 'string' },
  event: { type: 'string' },
  reuse: { type: 'boolean' },
  'keep-branch': { type: 'boolean' },
  force: { type: 'boolean' },
  epic: { type: 'string' },
  file: { type: 'string' },
  title: { type: 'string' },
  'body-file': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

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
      // inflow bd -- <args> [--repo is not accepted here: run from inside the repository]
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

    case 'preflight': {
      const r = preflight({ repo, tickets: list(values.tickets), after: values.after, ignoreEdges: values['ignore-edge'] });
      return { code: r.ok ? 0 : 1, out: r };
    }

    case 'plan context':
      return { code: 0, out: await planContext(repo) };

    case 'plan show': {
      const r = planShow(repo, values.epic);
      return { code: 0, out: r };
    }

    case 'plan write': {
      const file = need(values, 'file');
      let plan: PlanFile;
      try {
        plan = JSON.parse(readFileSync(file, 'utf8'));
      } catch (e) {
        throw new InflowError('bad_argument', `${file} is not readable JSON: ${(e as Error).message}`);
      }
      return { code: 0, out: writePlan(repo, plan) };
    }

    case 'plan approve':
      return { code: 0, out: planApprove(repo, values.epic) };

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

    case 'tracker detect': {
      const cfg = requireConfig(repo);
      return { code: 0, out: { ok: true, ...describeTracker(makeTracker(repo, cfg)) } };
    }

    case 'tracker graph': {
      const cfg = requireConfig(repo);
      const g = buildGraph(makeTracker(repo, cfg), {
        tickets: list(need(values, 'tickets')),
        after: values.after,
        ignoreEdges: values['ignore-edge'],
      });
      return { code: g.ok ? 0 : 1, out: { ...g, messages: g.problems.map(describeGraphProblem) } };
    }

    case 'tracker fetch': {
      const cfg = requireConfig(repo);
      const tracker = makeTracker(repo, cfg);
      const runId = need(values, 'run-id');
      const ticket = checkTicket(need(values, 'ticket'));
      const r = fetchTicket(tracker, { project: tracker.project, iid: Number(ticket) }, ticketDir(repo, runId, ticket));
      return { code: 0, out: { ok: true, json: r.json, markdown: r.markdown, title: r.ticket.title, url: r.ticket.url } };
    }

    case 'tracker label': {
      const cfg = requireConfig(repo);
      const tracker = makeTracker(repo, cfg);
      const event = need(values, 'event') as LabelEvent;
      if (!LABEL_EVENTS.includes(event)) throw new InflowError('bad_argument', `--event must be one of ${LABEL_EVENTS.join(', ')}`);
      const ticket = checkTicket(need(values, 'ticket'));
      const r = applyLabelEvent(tracker, cfg, { project: tracker.project, iid: Number(ticket) }, event);
      if (!r.ok) throw new InflowError('label_failed', `label write failed after ${r.attempts} attempts: ${r.error}`, r);
      return { code: 0, out: r };
    }

    case 'git start': {
      const cfg = requireConfig(repo);
      const r = await startTicket({
        repo,
        cfg,
        runId: need(values, 'run-id'),
        ticket: checkTicket(need(values, 'ticket')),
        integrationBranch: need(values, 'integration-branch'),
      });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git gate': {
      const cfg = requireConfig(repo);
      const gates = list(need(values, 'gates'));
      const r = await runGates({
        repo,
        cfg,
        runId: need(values, 'run-id'),
        ticket: checkTicket(need(values, 'ticket')),
        gates,
        reuse: values.reuse ?? false,
      });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git merge': {
      const cfg = requireConfig(repo);
      const r = await mergeTicket({
        repo,
        cfg,
        runId: need(values, 'run-id'),
        ticket: checkTicket(need(values, 'ticket')),
        integrationBranch: need(values, 'integration-branch'),
      });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git cleanup': {
      const cfg = requireConfig(repo);
      const r = await cleanupTicket({
        repo,
        cfg,
        runId: need(values, 'run-id'),
        ticket: checkTicket(need(values, 'ticket')),
        integrationBranch: need(values, 'integration-branch'),
        keepBranch: values['keep-branch'] ?? false,
        force: values.force ?? false,
      });
      return { code: 0, out: { ok: true, ...r } };
    }

    case 'git reconcile': {
      const cfg = requireConfig(repo);
      const r = reconcile(repo, cfg, need(values, 'run-id'));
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

// `inflow plan context|show|approve`. `plan write` is in write.ts.
import { dataDirFromEnv, ensureBd } from '../bd/install.ts';
import { bdRunner, dbState, describeForeign } from '../bd/run.ts';
import { InflowError } from '../errors.ts';
import { currentBranch } from '../git.ts';
import { activeRun } from '../run-marker.ts';
import { describeTracker } from '../tracker/index.ts';
import { trackerFor } from '../tracker/for-repo.ts';
import { DROPPED_LABEL, listPlans, loadPlan, planHash, planProblems, planOrder, renderPlan, type Plan } from './model.ts';

/** Where planning starts: bd installed, existing plans and the tickets they cover, the tracker. */
export async function planContext(repo: string): Promise<unknown> {
  const installed = await ensureBd({ dataDir: dataDirFromEnv() });
  const db = dbState(repo);
  if (db.kind === 'foreign') throw new InflowError('beads_foreign', describeForeign(db));
  let tracker: unknown = null;
  let trackerError: string | null = null;
  try {
    tracker = describeTracker(trackerFor(repo));
  } catch (e) {
    trackerError = (e as Error).message;
  }
  const plans: unknown[] = [];
  if (db.kind === 'ok') {
    const bd = bdRunner(repo);
    for (const e of listPlans(bd).filter((x) => x.status !== 'closed')) {
      const p = loadPlan(bd, e.id);
      plans.push({
        epic: e.id,
        title: e.title,
        approved: e.approved,
        beads: p.beads.map((b) => ({ id: b.id, key: b.meta.key, title: b.title, status: b.labels.includes(DROPPED_LABEL) ? 'dropped' : b.status, ticket: b.meta.ticket, model: b.meta.model })),
        tickets: [...new Set(p.beads.map((b) => b.meta.ticket).filter(Boolean))],
      });
    }
  }
  return { ok: true, bd: installed, database: db.kind, plans, tracker, trackerError, activeRun: activeRun(repo) };
}

/** The epic to act on: the one named, or the only open plan. */
export function pickPlan(repo: string, epic: string | undefined): Plan {
  const bd = bdRunner(repo);
  if (epic) return loadPlan(bd, epic);
  const open = listPlans(bd).filter((e) => e.status !== 'closed');
  if (open.length === 0) throw new InflowError('no_plan', 'there is no open plan; run /inflow:plan');
  if (open.length > 1) {
    throw new InflowError('plan_ambiguous', `there are ${open.length} open plans; name one with --epic: ${open.map((e) => `${e.id} (${e.title})`).join(', ')}`);
  }
  return loadPlan(bd, open[0]!.id);
}

export function planShow(repo: string, epic: string | undefined): unknown {
  const db = dbState(repo);
  if (db.kind === 'foreign') throw new InflowError('beads_foreign', describeForeign(db));
  if (db.kind === 'missing') throw new InflowError('no_plan', 'there is no beads database yet; run /inflow:plan');
  const p = pickPlan(repo, epic);
  const hashOk = p.epic.approved && p.epic.approvedHash === planHash(p);
  return { ok: true, epic: p.epic.id, approved: hashOk, problems: planProblems(p), text: renderPlan(p), branch: currentBranch(repo), order: planOrder(p), plan: p };
}

/** Record the person's approval, with a hash of exactly what they approved. */
export function planApprove(repo: string, epic: string | undefined): unknown {
  const run = activeRun(repo);
  if (run) throw new InflowError('run_active', `run ${run.runId} is active; approve after it finishes`);
  const p = pickPlan(repo, epic);
  const problems = planProblems(p);
  if (problems.length) throw new InflowError('plan_invalid', `the plan can't be approved:\n- ${problems.join('\n- ')}`, problems);
  if (!p.beads.length) throw new InflowError('plan_invalid', 'the plan has no beads');
  const hash = planHash(p);
  const meta = { ...p.epic.meta, inflow: { approved: true, approved_hash: hash, approved_at: new Date().toISOString() } };
  bdRunner(repo).json(['update', p.epic.id, `--metadata=${JSON.stringify(meta)}`]);
  return { ok: true, epic: p.epic.id, approved: true, hash };
}

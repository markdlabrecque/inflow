// The plan as beads hold it: one epic labelled inflow:plan, its child beads, and the edges between them.
// Read by `inflow plan show|approve` and by make. Pure helpers plus one loader over a BdRunner.
import { createHash } from 'node:crypto';
import { InflowError } from '../errors.ts';
import type { BdRunner } from '../bd/run.ts';

export const PLAN_LABEL = 'inflow:plan';
export const BEAD_LABEL = 'inflow';
export const DROPPED_LABEL = 'inflow:dropped';
export const MODELS = ['haiku', 'sonnet', 'opus'] as const;
export type BeadModel = (typeof MODELS)[number];
export const VISUALS = ['screenshot', 'video'] as const;
export type BeadVisual = (typeof VISUALS)[number];
export type EdgeType = 'blocks' | 'related';

export type DepMeta = { key: string; type: EdgeType; reason: string };

/** What inflow keeps in a bead's metadata, under the `inflow` key. */
export type BeadMeta = {
  key: string;
  model: BeadModel;
  model_reason: string;
  files: string[];
  deps: DepMeta[];
  /** The ticket key (group/repo#12) when the bead comes from a ticket. */
  ticket: string | null;
  /** Where the bead stood in the plan file, so beads with no ordering between them always list the same way. Absent in older plans. */
  order?: number;
  /** Set when the bead changes how something looks: the proof a pull request needs. */
  visual?: BeadVisual;
};

export type Bead = {
  id: string;
  title: string;
  status: string;
  scope: string;
  acceptance: string;
  plan: string;
  notes: string;
  ticketUrl: string;
  labels: string[];
  meta: BeadMeta;
  /** Ids this bead waits for, from beads' own blocks edges. */
  blockedBy: string[];
  related: string[];
};

export type Plan = {
  epic: { id: string; title: string; summary: string; status: string; approved: boolean; approvedHash: string | null; meta: Record<string, unknown> };
  beads: Bead[];
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function parseMeta(raw: unknown, id: string): BeadMeta {
  const m = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>).inflow : null) as Record<string, unknown> | null;
  const model = MODELS.includes(m?.model as BeadModel) ? (m!.model as BeadModel) : 'sonnet';
  return {
    key: str(m?.key) || id,
    model,
    model_reason: str(m?.model_reason),
    files: Array.isArray(m?.files) ? (m!.files as unknown[]).map(String) : [],
    deps: Array.isArray(m?.deps)
      ? (m!.deps as any[]).filter((d) => d && typeof d.key === 'string').map((d) => ({ key: d.key, type: d.type === 'related' ? 'related' : 'blocks', reason: str(d.reason) }))
      : [],
    ticket: str(m?.ticket) || null,
    ...(VISUALS.includes(m?.visual as BeadVisual) ? { visual: m!.visual as BeadVisual } : {}),
    ...(typeof m?.order === 'number' && Number.isFinite(m.order) ? { order: m.order } : {}),
  };
}

/** One bead from `bd list --json` output. */
export function toBead(i: any): Bead {
  const deps: any[] = Array.isArray(i.dependencies) ? i.dependencies : [];
  const target = (d: any) => d.depends_on_id ?? d.id;
  const kind = (d: any) => d.type ?? d.dependency_type;
  return {
    id: i.id,
    title: str(i.title),
    status: str(i.status),
    scope: str(i.description),
    acceptance: str(i.acceptance_criteria),
    plan: str(i.design),
    notes: str(i.notes),
    ticketUrl: str(i.external_ref),
    labels: Array.isArray(i.labels) ? i.labels : [],
    meta: parseMeta(i.metadata, i.id),
    blockedBy: deps.filter((d) => kind(d) === 'blocks').map(target),
    related: deps.filter((d) => kind(d) === 'related').map(target),
  };
}

export function listPlans(bd: BdRunner): Plan['epic'][] {
  const epics: any[] = bd.json(['list', '--type', 'epic', '--label', PLAN_LABEL, '--all', '-n', '0']);
  return epics.map(toEpic);
}

function toEpic(e: any): Plan['epic'] {
  const meta = (e.metadata && typeof e.metadata === 'object' ? e.metadata : {}) as Record<string, unknown>;
  const inflow = (meta.inflow ?? {}) as Record<string, unknown>;
  return {
    id: e.id,
    title: str(e.title),
    summary: str(e.description),
    status: str(e.status),
    approved: inflow.approved === true,
    approvedHash: str(inflow.approved_hash) || null,
    meta,
  };
}

export function loadPlan(bd: BdRunner, epicId: string): Plan {
  const shown: any[] = bd.json(['show', epicId]);
  const e = shown[0];
  if (!e) throw new InflowError('plan_not_found', `no bead ${epicId}`);
  if (e.issue_type !== 'epic' || !(e.labels ?? []).includes(PLAN_LABEL)) {
    throw new InflowError('plan_not_found', `${epicId} is not an inflow plan (an epic labelled ${PLAN_LABEL})`);
  }
  const children: any[] = bd.json(['list', '--parent', epicId, '--all', '-n', '0']);
  return { epic: toEpic(e), beads: children.map(toBead) };
}

/** A hash of what the plan says, so approval covers exactly this content. Statuses and notes are left out. */
export function planHash(p: Plan): string {
  const beads = [...p.beads]
    .filter((b) => !b.labels.includes(DROPPED_LABEL) || b.status !== 'closed')
    .map((b) => ({
      key: b.meta.key,
      title: b.title,
      scope: b.scope,
      acceptance: b.acceptance,
      plan: b.plan,
      ticket: b.ticketUrl,
      model: b.meta.model,
      files: [...b.meta.files].sort(),
      deps: [...b.meta.deps].sort((x, y) => `${x.key}${x.type}`.localeCompare(`${y.key}${y.type}`)),
      ...(b.meta.visual ? { visual: b.meta.visual } : {}),
    }))
    .sort((x, y) => x.key.localeCompare(y.key));
  return createHash('sha256').update(JSON.stringify({ title: p.epic.title, beads })).digest('hex');
}

/** One cycle among `blocks` edges as [a, b, ..., a], or null. `deps` maps a node to what it waits for. */
export function findCycle(nodes: string[], deps: Map<string, string[]>): string[] | null {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    state.set(n, 'visiting');
    stack.push(n);
    for (const next of deps.get(n) ?? []) {
      const s = state.get(next);
      if (s === 'visiting') return [...stack.slice(stack.indexOf(next)), next];
      if (!s) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(n, 'done');
    return null;
  };
  for (const n of nodes) {
    if (!state.has(n)) {
      const found = visit(n);
      if (found) return found;
    }
  }
  return null;
}

/** Nodes in dependency order: each after everything it waits for. Ties keep the given order. */
export function topoOrder(nodes: string[], deps: Map<string, string[]>): string[] {
  const out: string[] = [];
  const done = new Set<string>();
  const inPlan = new Set(nodes);
  const visit = (n: string, seen: Set<string>) => {
    if (done.has(n) || seen.has(n)) return;
    seen.add(n);
    for (const d of deps.get(n) ?? []) if (inPlan.has(d)) visit(d, seen);
    done.add(n);
    out.push(n);
  };
  for (const n of nodes) visit(n, new Set());
  return out;
}

/** Problems that make a stored plan unusable: edges in beads that don't match the plan's, cycles. */
export function planProblems(p: Plan): string[] {
  const problems: string[] = [];
  const byKey = new Map(p.beads.map((b) => [b.meta.key, b]));
  const byId = new Map(p.beads.map((b) => [b.id, b]));
  for (const b of p.beads) {
    const want = b.meta.deps.filter((d) => d.type === 'blocks').map((d) => byKey.get(d.key)?.id ?? `?${d.key}`).sort();
    const have = b.blockedBy.filter((id) => byId.has(id)).sort();
    if (want.join(',') !== have.join(',')) {
      problems.push(`${b.id} (${b.title}): its blockers in beads (${have.join(', ') || 'none'}) differ from the plan's (${want.join(', ') || 'none'})`);
    }
  }
  const cycle = findCycle(
    p.beads.map((b) => b.id),
    new Map(p.beads.map((b) => [b.id, b.blockedBy.filter((x) => byId.has(x))])),
  );
  if (cycle) problems.push(`dependency cycle: ${cycle.join(' -> ')}`);
  return problems;
}

/** The bead ids of a plan in the order `inflow plan show` lists them. */
export function planOrder(p: Plan): string[] {
  // Beads without a saved position come first, as given; the rest by position, then key.
  const sorted = [...p.beads.filter((b) => b.meta.order === undefined), ...p.beads.filter((b) => b.meta.order !== undefined).sort((x, y) => x.meta.order! - y.meta.order! || x.meta.key.localeCompare(y.meta.key))];
  // Blockers are visited in the same order, not the order beads returns them. A plan with no saved
  // positions at all (written by an older inflow) keeps the order it always had.
  const place = new Map(sorted.map((b, i) => [b.id, i]));
  const positioned = p.beads.some((b) => b.meta.order !== undefined);
  const blockers = (b: Bead) => (positioned ? b.blockedBy.filter((id) => place.has(id)).sort((x, y) => place.get(x)! - place.get(y)!) : b.blockedBy);
  const order = topoOrder(
    sorted.map((b) => b.id),
    new Map(p.beads.map((b) => [b.id, blockers(b)])),
  );
  return order;
}

/** The plan as text for the person: beads in dependency order, each with its model, ticket and edges with reasons. */
export function renderPlan(p: Plan): string {
  const byId = new Map(p.beads.map((b) => [b.id, b]));
  const byKey = new Map(p.beads.map((b) => [b.meta.key, b]));
  const order = planOrder(p);
  const lines = [`Plan ${p.epic.id}: ${p.epic.title} (${p.epic.approved ? 'approved' : 'not approved'})`, ''];
  order.forEach((id, n) => {
    const b = byId.get(id)!;
    const status = b.labels.includes(DROPPED_LABEL) ? 'dropped' : b.status;
    lines.push(`${n + 1}. ${b.id} ${b.title} [${status}]`);
    lines.push(`   model: ${b.meta.model}${b.meta.model_reason ? `, ${b.meta.model_reason}` : ''}`);
    if (b.meta.visual) lines.push(`   visual: needs a ${b.meta.visual}`);
    if (b.ticketUrl) lines.push(`   ticket: ${b.ticketUrl}`);
    for (const d of b.meta.deps) {
      const o = byKey.get(d.key);
      lines.push(`   ${d.type === 'blocks' ? 'after' : 'related to'} ${o ? `${o.id} ${o.title}` : d.key}: ${d.reason}`);
    }
  });
  return lines.join('\n');
}

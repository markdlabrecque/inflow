// `inflow plan write`: check a whole plan, then write it to beads. Nothing is written unless every
// check passes, ticket permission included: a ticket the person would not let inflow update, or one
// with gaps that has no recorded update, refuses the whole write, so no beads exist for any of them.
// What the code enforces: every ticket carries a `gaps` list, and a ticket with gaps and `update: none`
// is refused. Finding the gaps is the agent's judgement; the code cannot check the list is complete.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initBeads } from '../bd/init.ts';
import { bdRunner, dbState, describeForeign, type BdRunner } from '../bd/run.ts';
import { InflowError } from '../errors.ts';
import { activeRun } from '../run-marker.ts';
import { trackerFor } from '../tracker/for-repo.ts';
import { parseRef } from '../tracker/refs.ts';
import { refKey, type Tracker } from '../tracker/types.ts';
import { BEAD_LABEL, DROPPED_LABEL, findCycle, listPlans, loadPlan, MODELS, PLAN_LABEL, VISUALS, renderPlan, type Bead, type BeadMeta, type BeadModel, type BeadVisual, type DepMeta, type Plan } from './model.ts';
import { readRecords, textHash } from './tickets.ts';

export type TicketUpdate = 'none' | 'updated' | 'created' | 'refused' | 'failed';

export type PlanBeadInput = {
  key: string;
  title: string;
  scope: string;
  acceptance: string;
  plan: string;
  files?: string[];
  model: string;
  model_reason: string;
  /** "screenshot", or "video" for motion or interaction, when the bead changes how something looks. */
  visual?: string;
  ticket?: string | null;
  deps?: { key: string; type?: string; reason: string }[];
};

export type PlanFile = {
  /** The plan to update. Absent for a new plan. */
  epic?: string | null;
  title: string;
  summary?: string;
  /** Every ticket the plan came from, and what happened to it during shaping. */
  tickets?: { ref: string; update: TicketUpdate; /** What the ticket leaves unsettled; empty when none. */ gaps: string[] }[];
  beads: PlanBeadInput[];
};

export type WriteResult = {
  ok: true;
  epic: string;
  created: { key: string; id: string }[];
  updated: string[];
  kept: { id: string; status: string; reason: string }[];
  deleted: string[];
  ids: Record<string, string>;
};

/** A ticket update still waiting for the person's permission: what a dry run lists instead of refusing. */
export type PendingUpdate = { ref: string; update: TicketUpdate; gaps: string[] };

export type DryRunResult = {
  ok: boolean;
  dryRun: true;
  /** The existing plan's id; null for a new plan, whose epic does not exist yet. */
  epic: string | null;
  /** What `plan show` would print after a real write. New beads show their key where an id will be. Empty when there are problems. */
  text: string;
  pendingUpdates: PendingUpdate[];
  problems: string[];
  /** What the write would do to the beads, by plan key. */
  changes: {
    added: string[];
    updated: { key: string; id: string }[];
    kept: { key: string; id: string; status: string; reason: string }[];
    deleted: { key: string; id: string }[];
  };
};

/** Statuses a run has touched: their beads are never rewritten. */
const LOCKED = ['in_progress', 'closed', 'blocked', 'hooked'];

const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim() !== '';

/** A list from the plan file, which is unchecked JSON: anything else counts as empty. */
const list = <T>(v: T[] | null | undefined): T[] => (Array.isArray(v) ? v : []);

const namesTickets = (p: PlanFile) => list(p.tickets).length > 0 || list(p.beads).some((b) => b?.ticket);

/** Check the plan's own shape. Returns problems; empty means it can be written as far as shape goes. */
export function checkShape(p: PlanFile, existingKeys: Set<string> = new Set()): string[] {
  const problems: string[] = [];
  if (!nonEmpty(p.title)) problems.push('title is required');
  if (!Array.isArray(p.beads) || p.beads.length === 0) problems.push('a plan needs at least one bead');
  const beads = list(p.beads);
  const keys = new Set<string>();
  for (const [i, b] of beads.entries()) {
    const at = `beads[${i}]${b?.key ? ` (${b.key})` : ''}`;
    if (!b || typeof b !== 'object') {
      problems.push(`${at} must be an object`);
      continue;
    }
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(b.key ?? '')) problems.push(`${at}: key must be letters, digits, "-" or "_"`);
    else if (keys.has(b.key)) problems.push(`${at}: key ${b.key} is used twice`);
    keys.add(b.key);
    for (const f of ['title', 'scope', 'acceptance', 'plan', 'model_reason'] as const) {
      if (!nonEmpty(b[f])) problems.push(`${at}: ${f} is required`);
    }
    if (!MODELS.includes(b.model as BeadModel)) problems.push(`${at}: model must be ${MODELS.join(', ')}, not "${b.model}"`);
    if (b.visual !== undefined && !VISUALS.includes(b.visual as BeadVisual)) problems.push(`${at}: visual must be ${VISUALS.join(' or ')}, not ${JSON.stringify(b.visual)}`);
    if (b.files !== undefined && (!Array.isArray(b.files) || b.files.some((f) => !nonEmpty(f)))) problems.push(`${at}: files must be a list of paths`);
    if (b.deps && !Array.isArray(b.deps)) problems.push(`${at}: deps must be a list`);
  }
  const all = new Set([...keys, ...existingKeys]);
  for (const b of beads) {
    for (const d of list(b?.deps)) {
      const at = `${b.key} -> ${d?.key}`;
      if (!d || !all.has(d.key)) problems.push(`${at}: no bead with key ${d?.key}`);
      if (d?.key === b.key) problems.push(`${at}: a bead can't depend on itself`);
      if ((d?.type ?? 'blocks') !== 'blocks' && d?.type !== 'related') problems.push(`${at}: type must be blocks or related`);
      if (!nonEmpty(d?.reason)) problems.push(`${at}: say why this edge exists (reason)`);
    }
  }
  const objs = beads.filter((b) => b && typeof b === 'object');
  const cycle = findCycle(
    objs.map((b) => b.key),
    new Map(objs.map((b) => [b.key, list(b.deps).filter((d) => d && (d.type ?? 'blocks') === 'blocks').map((d) => d.key)])),
  );
  if (cycle) problems.push(`dependency cycle: ${cycle.join(' -> ')}`);
  return problems;
}

/**
 * A bead a run has started or finished is kept as it is, so it can't be given a dependency on a bead
 * that is new in this write. One message per such edge.
 */
export function lockedEdgeProblems(p: PlanFile, existing: Plan): string[] {
  const byKey = new Map(existing.beads.map((b) => [b.meta.key, b]));
  const inFile = new Set(list(p.beads).map((b) => b?.key));
  const problems: string[] = [];
  for (const b of list(p.beads)) {
    const e = b ? byKey.get(b.key) : undefined;
    if (!e || !LOCKED.includes(e.status)) continue;
    for (const d of list(b.deps)) {
      if (!d || !inFile.has(d.key) || byKey.has(d.key)) continue;
      problems.push(
        `${b.key} -> ${d.key}: ${b.key} was already started or finished in a run and is kept as it is, so it can't depend on ${d.key}, a new bead. Remove the dependency or put the work in a new bead.`,
      );
    }
  }
  return problems;
}

type TicketInfo = { key: string; url: string; state: 'open' | 'closed' };

/**
 * Check every ticket against the tracker and the records `inflow tracker read|update|create` left.
 * The order the owner asked for: no beads before the ticket step passes.
 */
export function checkTickets(
  repo: string,
  tracker: Tracker | null,
  p: PlanFile,
  opts: { dryRun?: boolean } = {},
): { problems: string[]; tickets: Map<string, TicketInfo>; pending: PendingUpdate[] } {
  const problems: string[] = [];
  const pending: PendingUpdate[] = [];
  const tickets = new Map<string, TicketInfo>();
  for (const [i, t] of list(p.tickets).entries()) {
    if (typeof t?.ref !== 'string') problems.push(`tickets[${i}] must be an object with a ref`);
  }
  const listed = list(p.tickets).filter((t) => typeof t?.ref === 'string');
  const used = list(p.beads).filter((b) => b?.ticket).map((b) => b.ticket!);
  if (!listed.length && !used.length) return { problems, tickets, pending };
  if (!tracker) return { problems: ['the plan names tickets but this repository has no tracker (no origin remote)'], tickets, pending };
  const records = readRecords(repo);
  const keyOf = (token: string) => {
    const r = parseRef(String(token), tracker.project);
    return r ? refKey(r) : null;
  };
  const refused = listed.filter((t) => t.update === 'refused' || t.update === 'failed');
  if (refused.length) {
    problems.push(
      `ticket shaping did not finish (${refused.map((t) => `${t.ref}: ${t.update === 'refused' ? 'permission refused' : 'update failed'}`).join(', ')}). ` +
        'The plan stops and no beads are written. Update the ticket(s) with the gaps, then run /inflow:plan again.',
    );
  }
  for (const t of listed) {
    const key = keyOf(t.ref);
    if (!key) {
      problems.push(`"${t.ref}" is not a ticket reference`);
      continue;
    }
    if (!['none', 'updated', 'created', 'refused', 'failed'].includes(t.update)) {
      problems.push(`${t.ref}: update must be none, updated, created, refused or failed`);
      continue;
    }
    if (!Array.isArray(t.gaps) || t.gaps.some((g) => !nonEmpty(g))) {
      problems.push(`${t.ref}: gaps is required, a list of non-empty strings (an empty list when the ticket has none)`);
      continue;
    }
    if (t.update === 'none' && t.gaps.length && opts.dryRun) {
      // A dry run lists the update still to ask for; the ticket's other checks below still apply.
      pending.push({ ref: t.ref, update: t.update, gaps: t.gaps });
    } else if (t.update === 'none' && t.gaps.length) {
      problems.push(
        `${t.ref} has gaps but was not updated (update: none): ${t.gaps.join('; ')}. Allow the update, or fix the ticket yourself, then run /inflow:plan again.`,
      );
      continue;
    }
    if (t.update === 'refused' || t.update === 'failed') continue;
    const rec = records[key];
    if (!rec) {
      problems.push(`${key} was never read with inflow tracker read; read it before planning`);
      continue;
    }
    let issue;
    try {
      issue = tracker.getIssue(parseRef(t.ref, tracker.project)!);
    } catch (e) {
      problems.push(`${key} could not be read: ${(e as Error).message}`);
      continue;
    }
    const now = textHash(issue.description);
    if (opts.dryRun && t.update === 'updated' && !rec.updatedHash && !rec.created) {
      pending.push({ ref: t.ref, update: t.update, gaps: t.gaps });
      if (now !== rec.readHash) problems.push(`${key} changed since it was read. Read it again and check the plan still fits.`);
    } else if (t.update === 'updated' && (!rec.updatedHash || rec.created)) {
      problems.push(`${key} is marked updated but inflow tracker update has no record of updating it. Ask the person, then update it through inflow.`);
    } else if (t.update === 'created' && !rec.created) {
      problems.push(`${key} is marked created but inflow tracker create did not create it`);
    } else if ((t.update === 'updated' || t.update === 'created') && now !== rec.updatedHash) {
      problems.push(`${key} changed after inflow wrote it. Read it again and check the plan still fits.`);
    } else if (t.update === 'none' && now !== rec.readHash && now !== rec.updatedHash) {
      problems.push(`${key} changed since it was read. Read it again and check the plan still fits.`);
    }
    if (issue.state === 'closed') problems.push(`${key} is closed; leave it out of the plan`);
    tickets.set(key, { key, url: issue.url, state: issue.state });
  }
  for (const token of used) {
    const key = keyOf(token);
    if (!key) problems.push(`a bead names "${token}", which is not a ticket reference`);
    else if (!tickets.has(key) && !listed.some((t) => keyOf(t.ref) === key)) problems.push(`a bead names ${key}, which is not in the plan's tickets list`);
  }
  return { problems, tickets, pending };
}

function notesFor(b: PlanBeadInput): string {
  const lines: string[] = [];
  if (b.files?.length) lines.push('Relevant files:', ...b.files.map((f) => `- ${f}`));
  if (b.deps?.length) {
    if (lines.length) lines.push('');
    lines.push('Dependencies:', ...b.deps.map((d) => `- ${(d.type ?? 'blocks') === 'blocks' ? 'after' : 'related to'} ${d.key}: ${d.reason}`));
  }
  return lines.join('\n');
}

export function metaFor(b: PlanBeadInput, ticketKey: string | null, order: number): { inflow: BeadMeta } {
  return {
    inflow: {
      key: b.key,
      model: b.model as BeadModel,
      model_reason: b.model_reason,
      files: b.files ?? [],
      deps: (b.deps ?? []).map((d): DepMeta => ({ key: d.key, type: d.type === 'related' ? 'related' : 'blocks', reason: d.reason })),
      ticket: ticketKey,
      ...(b.visual ? { visual: b.visual as BeadVisual } : {}),
      order,
    },
  };
}

function ticketKeyOf(tracker: Tracker | null, b: PlanBeadInput): string | null {
  if (!b.ticket || !tracker) return null;
  const r = parseRef(String(b.ticket), tracker.project);
  return r ? refKey(r) : null;
}

/** The message for a ticket this plan shares with another open plan, or null. */
export function planClash(bd: BdRunner, p: PlanFile, existing: Plan | null, tracker: Tracker | null): string | null {
  const others = listPlans(bd).filter((e) => e.status !== 'closed' && e.id !== existing?.epic.id);
  const ourTickets = new Set(list(p.beads).filter(Boolean).map((b) => ticketKeyOf(tracker, b)).filter((k): k is string => !!k));
  for (const e of others) {
    const clash = loadPlan(bd, e.id).beads.find((b) => b.meta.ticket && ourTickets.has(b.meta.ticket));
    if (clash) return `${clash.meta.ticket} is already in plan ${e.id} (${e.title}). Update that plan instead: set "epic": "${e.id}".`;
  }
  return null;
}

/** Check, then write. Throws plan_refused with every problem when any check fails; nothing is written then. */
export function writePlan(repo: string, p: PlanFile, opts: { tracker?: Tracker | null; dataDir?: string } = {}): WriteResult {
  const run = activeRun(repo);
  if (run) throw new InflowError('run_active', `run ${run.runId} is using this plan's beads; plans can't change until it finishes or is cancelled`);

  // Shape first, against the existing plan's kept beads.
  let tracker: Tracker | null = opts.tracker ?? null;
  if (opts.tracker === undefined && namesTickets(p)) {
    try {
      tracker = trackerFor(repo);
    } catch (e) {
      throw new InflowError('plan_refused', `the plan names tickets, but the tracker can't be reached: ${(e as Error).message}`);
    }
  }

  const refuse = (problems: string[]) => {
    throw new InflowError('plan_refused', `nothing was written:\n- ${problems.join('\n- ')}`, problems);
  };

  // Tickets first, before beads are touched at all: a refused or failed ticket update means no
  // database is created and no bead is written, for any ticket.
  const t = checkTickets(repo, tracker, p);
  if (t.problems.length) refuse(t.problems);
  // Shape next. Keys of beads a run already touched may be named as dependencies, so a new plan
  // (no epic) is checked on its own first, and an update again once the existing plan is loaded.
  if (!p.epic) {
    const shape = checkShape(p);
    if (shape.length) refuse(shape);
  }

  initBeads(repo, { dataDir: opts.dataDir });
  const bd = bdRunner(repo, { dataDir: opts.dataDir });
  const existing: Plan | null = p.epic ? loadPlan(bd, p.epic) : null;
  if (existing && existing.epic.status === 'closed') refuse([`plan ${p.epic} is closed; start a new plan`]);
  if (existing) {
    const existingKeys = new Set(existing.beads.filter((b) => LOCKED.includes(b.status)).map((b) => b.meta.key));
    const shape = [...checkShape(p, existingKeys), ...lockedEdgeProblems(p, existing)];
    if (shape.length) refuse(shape);
  }
  return applyPlan(bd, p, existing, t.tickets, tracker);
}

function applyPlan(bd: BdRunner, p: PlanFile, existing: Plan | null, tickets: Map<string, TicketInfo>, tracker: Tracker | null): WriteResult {
  const ticketKey = (b: PlanBeadInput) => ticketKeyOf(tracker, b);
  const orderOf = (key: string) => p.beads.findIndex((b) => b.key === key);

  // Plans this write must not duplicate.
  const clash = planClash(bd, p, existing, tracker);
  if (clash) throw new InflowError('plan_refused', `nothing was written: ${clash}`);

  const byKey = new Map((existing?.beads ?? []).map((b) => [b.meta.key, b]));
  const result: WriteResult = { ok: true, epic: existing?.epic.id ?? '', created: [], updated: [], kept: [], deleted: [], ids: {} };
  for (const b of existing?.beads ?? []) result.ids[b.meta.key] = b.id;

  const fresh = p.beads.filter((b) => !byKey.has(b.key));
  const toUpdate = p.beads.filter((b) => byKey.has(b.key) && !LOCKED.includes(byKey.get(b.key)!.status));
  for (const b of p.beads.filter((x) => byKey.has(x.key) && LOCKED.includes(byKey.get(x.key)!.status))) {
    const e = byKey.get(b.key)!;
    result.kept.push({ id: e.id, status: e.status, reason: `${e.status === 'closed' ? 'finished' : 'started'} in a run, so it is kept as it is` });
  }
  const keep = new Set(p.beads.map((b) => b.key));
  const toDelete = (existing?.beads ?? []).filter((b) => !keep.has(b.meta.key) && !LOCKED.includes(b.status));
  for (const b of (existing?.beads ?? []).filter((x) => !keep.has(x.meta.key) && LOCKED.includes(x.status))) {
    result.kept.push({ id: b.id, status: b.status, reason: 'left out of the new plan, but a run already touched it, so it stays' });
  }

  // 1. New beads, the epic if new, and every edge that touches a new bead: one bd call.
  const nodes: any[] = [];
  const edges: any[] = [];
  if (!existing) {
    nodes.push({ key: '__epic', title: p.title, type: 'epic', description: p.summary ?? '', labels: [PLAN_LABEL], metadata: { inflow: { approved: false } } });
  }
  const isFresh = new Set(fresh.map((b) => b.key));
  for (const b of fresh) {
    const tk = ticketKey(b);
    nodes.push({
      key: b.key,
      title: b.title,
      type: 'task',
      description: b.scope,
      acceptance_criteria: b.acceptance,
      design: b.plan,
      notes: notesFor(b),
      ...(tk ? { external_ref: tickets.get(tk)?.url ?? '' } : {}),
      labels: [BEAD_LABEL],
      metadata: metaFor(b, tk, orderOf(b.key)),
      ...(existing ? { parent_id: existing.epic.id } : { parent_key: '__epic' }),
    });
  }
  for (const b of p.beads) {
    for (const d of b.deps ?? []) {
      if (!isFresh.has(b.key) && !isFresh.has(d.key)) continue;
      edges.push({
        ...(isFresh.has(b.key) ? { from_key: b.key } : { from_id: byKey.get(b.key)!.id }),
        ...(isFresh.has(d.key) ? { to_key: d.key } : { to_id: byKey.get(d.key)!.id }),
        type: d.type === 'related' ? 'related' : 'blocks',
      });
    }
  }
  if (nodes.length) {
    const dir = mkdtempSync(join(tmpdir(), 'inflow-plan-'));
    try {
      const file = join(dir, 'graph.json');
      writeFileSync(file, JSON.stringify({ commit_message: `inflow plan: ${p.title}`, nodes, edges }));
      const out = bd.json<{ ids: Record<string, string> }>(['create', '--graph', file]);
      for (const [k, id] of Object.entries(out.ids)) {
        if (k === '__epic') result.epic = id;
        else {
          result.ids[k] = id;
          result.created.push({ key: k, id });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Open beads that stay: new text, metadata and edges among existing beads.
  for (const b of toUpdate) {
    const e = byKey.get(b.key)!;
    const tk = ticketKey(b);
    bd.json([
      'update',
      e.id,
      `--title=${b.title}`,
      `--description=${b.scope}`,
      `--acceptance=${b.acceptance}`,
      `--design=${b.plan}`,
      `--notes=${notesFor(b)}`,
      `--external-ref=${tk ? (tickets.get(tk)?.url ?? '') : ''}`,
      `--metadata=${JSON.stringify(metaFor(b, tk, orderOf(b.key)))}`,
      ...(e.labels.includes(DROPPED_LABEL) ? [`--remove-label=${DROPPED_LABEL}`] : []),
    ]);
    const want = new Map((b.deps ?? []).filter((d) => !isFresh.has(d.key)).map((d) => [byKey.get(d.key)!.id, d.type === 'related' ? 'related' : 'blocks']));
    const have = new Map<string, string>([...e.blockedBy.map((id) => [id, 'blocks'] as const), ...e.related.map((id) => [id, 'related'] as const)]);
    const siblings = new Set((existing?.beads ?? []).map((x) => x.id));
    for (const [id, type] of have) {
      if (siblings.has(id) && want.get(id) !== type) bd.raw(['dep', 'remove', e.id, id]);
    }
    for (const [id, type] of want) {
      if (have.get(id) !== type) bd.json(['dep', 'add', e.id, id, '-t', type]);
    }
    result.updated.push(e.id);
  }

  // 3. Open beads the new plan leaves out.
  if (toDelete.length) {
    bd.json(['delete', ...toDelete.map((b) => b.id), '--force']);
    result.deleted.push(...toDelete.map((b) => b.id));
  }

  // 4. Any write needs a fresh approval.
  if (existing) {
    bd.json(['update', existing.epic.id, `--title=${p.title}`, `--description=${p.summary ?? existing.epic.summary}`, `--metadata=${JSON.stringify({ ...existing.epic.meta, inflow: { approved: false } })}`]);
  }
  return result;
}

/**
 * Everything `writePlan` checks, and what it would write, without writing: no database is made, nothing
 * is added to .git/info/exclude, no ticket or bead changes. A ticket whose update is still to be asked
 * for is listed in pendingUpdates, where a real write would refuse it.
 */
export function dryRunPlan(repo: string, p: PlanFile, opts: { tracker?: Tracker | null; dataDir?: string } = {}): DryRunResult {
  const problems: string[] = [];
  const result: DryRunResult = {
    ok: false,
    dryRun: true,
    epic: p.epic || null,
    text: '',
    pendingUpdates: [],
    problems,
    changes: { added: [], updated: [], kept: [], deleted: [] },
  };
  const run = activeRun(repo);
  if (run) problems.push(`run ${run.runId} is using this plan's beads; plans can't change until it finishes or is cancelled`);

  let tracker: Tracker | null = opts.tracker ?? null;
  let trackerLost = false;
  if (opts.tracker === undefined && namesTickets(p)) {
    try {
      tracker = trackerFor(repo);
    } catch (e) {
      trackerLost = true;
      problems.push(`the plan names tickets, but the tracker can't be reached: ${(e as Error).message}`);
    }
  }
  let tickets = new Map<string, TicketInfo>();
  if (!trackerLost) {
    const t = checkTickets(repo, tracker, p, { dryRun: true });
    problems.push(...t.problems);
    result.pendingUpdates = t.pending;
    tickets = t.tickets;
  }
  if (!p.epic) problems.push(...checkShape(p));

  // Existing plans are read through the runner only, and only when a database of ours is there.
  const db = dbState(repo);
  if (db.kind === 'foreign') throw new InflowError('beads_foreign', describeForeign(db));
  if (db.kind === 'missing' && existsSync(db.beads)) problems.push(`${db.beads} exists but holds no beads database. Move it aside and try again.`);
  const bd = db.kind === 'ok' ? bdRunner(repo, { dataDir: opts.dataDir }) : null;
  let existing: Plan | null = null;
  if (p.epic) {
    if (!bd) problems.push(`there is no beads database yet, so no plan ${p.epic} to update`);
    else {
      try {
        existing = loadPlan(bd, p.epic);
      } catch (e) {
        if (!(e instanceof InflowError) || e.kind !== 'plan_not_found') throw e;
        problems.push(e.message);
      }
    }
    if (existing?.epic.status === 'closed') problems.push(`plan ${p.epic} is closed; start a new plan`);
    if (existing) {
      const locked = new Set(existing.beads.filter((b) => LOCKED.includes(b.status)).map((b) => b.meta.key));
      problems.push(...checkShape(p, locked), ...lockedEdgeProblems(p, existing));
    }
  }
  if (bd) {
    const clash = planClash(bd, p, existing, tracker);
    if (clash) problems.push(clash);
  }
  if (problems.length) return result;

  // The plan as a real write would leave it.
  const byKey = new Map((existing?.beads ?? []).map((b) => [b.meta.key, b]));
  const planKeys = new Set(p.beads.map((b) => b.key));
  const idOf = (key: string) => byKey.get(key)?.id ?? key;
  const orderOf = (key: string) => p.beads.findIndex((b) => b.key === key);
  const beads: Bead[] = [];
  for (const b of p.beads) {
    const e = byKey.get(b.key);
    if (e && LOCKED.includes(e.status)) {
      beads.push(e);
      result.changes.kept.push({ key: b.key, id: e.id, status: e.status, reason: `${e.status === 'closed' ? 'finished' : 'started'} in a run, so it is kept as it is` });
      continue;
    }
    const tk = ticketKeyOf(tracker, b);
    beads.push({
      id: idOf(b.key),
      title: b.title,
      status: e ? e.status : 'open',
      scope: b.scope,
      acceptance: b.acceptance,
      plan: b.plan,
      notes: notesFor(b),
      ticketUrl: tk ? (tickets.get(tk)?.url ?? '') : '',
      labels: e ? e.labels.filter((l) => l !== DROPPED_LABEL) : [BEAD_LABEL],
      meta: metaFor(b, tk, orderOf(b.key)).inflow,
      blockedBy: (b.deps ?? []).filter((d) => (d.type ?? 'blocks') === 'blocks').map((d) => idOf(d.key)),
      related: (b.deps ?? []).filter((d) => d.type === 'related').map((d) => idOf(d.key)),
    });
    if (e) result.changes.updated.push({ key: b.key, id: e.id });
    else result.changes.added.push(b.key);
  }
  for (const e of existing?.beads ?? []) {
    if (planKeys.has(e.meta.key)) continue;
    if (LOCKED.includes(e.status)) {
      beads.push(e);
      result.changes.kept.push({ key: e.meta.key, id: e.id, status: e.status, reason: 'left out of the new plan, but a run already touched it, so it stays' });
    } else result.changes.deleted.push({ key: e.meta.key, id: e.id });
  }
  // Kept beads from an older plan have no saved position, so they show in the order beads lists them.
  const listedAt = new Map((existing?.beads ?? []).map((e, i) => [e.id, i]));
  const at = (b: Bead) => listedAt.get(b.id) ?? listedAt.size;
  beads.sort((x, y) => at(x) - at(y));
  const gone = new Set(result.changes.deleted.map((d) => d.id));
  const shown: Plan = {
    epic: { id: existing?.epic.id ?? 'new', title: p.title, summary: p.summary ?? existing?.epic.summary ?? '', status: 'open', approved: false, approvedHash: null, meta: {} },
    beads: beads.map((b) => ({ ...b, blockedBy: b.blockedBy.filter((id) => !gone.has(id)) })),
  };
  result.text = renderPlan(shown);
  result.ok = true;
  return result;
}

// Notice when something other than the run changes the project's beads while a run is active. A snapshot of
// every bead is kept beside the run marker; each bead write the run makes compares it with what beads says
// now, and reports what changed that the run did not do itself. It never blocks or undoes anything.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { bdRunner } from '../bd/run.ts';
import { activeRun, seenFile } from '../run-marker.ts';

export type BeadRecord = Record<string, unknown>;
export type Snapshot = Record<string, BeadRecord>;
export type OutsideChange = { id: string; change: 'added' | 'deleted' | 'changed'; fields: string[] };

const text = (v: unknown) => (typeof v === 'string' ? v : '');

/** A stable form of any JSON value: object keys sorted, so key order never counts as a change. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, canonical(x)]),
    );
  }
  return v;
}

/** One bead as a plain record: what a person could have changed, without timestamps or counts. */
export function toRecord(i: any): BeadRecord {
  const deps: any[] = Array.isArray(i.dependencies) ? i.dependencies : [];
  return {
    title: text(i.title),
    status: text(i.status),
    assignee: text(i.assignee ?? i.owner),
    description: text(i.description),
    acceptance: text(i.acceptance_criteria),
    design: text(i.design),
    notes: text(i.notes),
    external_ref: text(i.external_ref),
    labels: (Array.isArray(i.labels) ? i.labels.map(String) : []).sort(),
    metadata: canonical(i.metadata && typeof i.metadata === 'object' ? i.metadata : {}),
    dependencies: deps.map((d) => `${d.type ?? d.dependency_type ?? ''}:${d.depends_on_id ?? d.id ?? ''}`).sort(),
  };
}

export function snapshot(bd: { json<T = any>(args: string[]): T }): Snapshot {
  const all: any[] = bd.json(['list', '--all', '-n', '0']);
  const out: Snapshot = {};
  for (const i of all) out[i.id] = toRecord(i);
  return out;
}

export function diffSnapshots(before: Snapshot, after: Snapshot, ignore: string[] = []): OutsideChange[] {
  const skip = new Set(ignore);
  const out: OutsideChange[] = [];
  for (const id of Object.keys({ ...before, ...after }).sort()) {
    if (skip.has(id)) continue;
    const a = before[id];
    const b = after[id];
    if (!a && b) out.push({ id, change: 'added', fields: [] });
    else if (a && !b) out.push({ id, change: 'deleted', fields: [] });
    else if (a && b) {
      const fields = Object.keys({ ...a, ...b }).filter((k) => JSON.stringify(canonical(a[k])) !== JSON.stringify(canonical(b[k])));
      if (fields.length) out.push({ id, change: 'changed', fields });
    }
  }
  return out;
}

function merge(...lists: OutsideChange[][]): OutsideChange[] {
  const by = new Map<string, OutsideChange>();
  for (const c of lists.flat()) {
    const cur = by.get(c.id);
    if (!cur) by.set(c.id, { ...c, fields: [...c.fields] });
    else {
      cur.fields = [...new Set([...cur.fields, ...c.fields])];
      if (c.change !== 'changed') cur.change = c.change;
    }
  }
  return [...by.values()];
}

type Seen = { beads: Snapshot; stale: string[] };

function load(repo: string, runId: string): Seen | null {
  try {
    const f = seenFile(repo);
    if (!existsSync(f)) return null;
    const j = JSON.parse(readFileSync(f, 'utf8'));
    if (!(j && j.runId === runId && j.beads && typeof j.beads === 'object')) return null;
    return { beads: j.beads as Snapshot, stale: Array.isArray(j.stale) ? j.stale.map(String) : [] };
  } catch {
    return null;
  }
}

/** `stale` lists beads the run wrote since `beads` was taken: their saved state is out of date, so a diff skips them. */
function save(repo: string, runId: string, beads: Snapshot, stale: string[] = []): void {
  const f = seenFile(repo);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify({ runId, beads, stale }) + '\n');
}

/** Save without ever throwing: the check must not fail the write. */
function trySave(repo: string, runId: string, beads: Snapshot, stale: string[] = []): void {
  try {
    save(repo, runId, beads, stale);
  } catch {
    // Best effort.
  }
}

/** Save the first snapshot of a run. Never throws. */
export function startSnapshot(repo: string, runId: string): void {
  try {
    save(repo, runId, snapshot(bdRunner(repo)));
  } catch {
    // The next bead write starts one.
  }
}

export type Checked<T> = { result: T; changedOutside: OutsideChange[]; outsideCheckError?: string };

/**
 * Run `fn`, a bead write, and report changes to beads made by anything else since the run's last bead write.
 * The run's own change to the `touched` beads is never reported. A failure of the check itself never fails fn.
 */
export function withOutsideCheck<T>(repo: string, touched: string[], fn: () => T): Checked<T> {
  let run: ReturnType<typeof activeRun> = null;
  try {
    run = activeRun(repo);
  } catch {
    run = null;
  }
  if (!run) return { result: fn(), changedOutside: [] };
  const runId = run.runId;

  let bd: ReturnType<typeof bdRunner> | null = null;
  let seen: Seen | null = null;
  let before: Snapshot | null = null;
  let error: string | undefined;
  try {
    bd = bdRunner(repo);
    seen = load(repo, runId);
    before = snapshot(bd);
  } catch (e) {
    error = (e as Error).message;
  }
  const uniq = (...l: string[][]) => [...new Set(l.flat())];
  if (!bd || !before) {
    // The write goes ahead unchecked. Keep what was seen, and mark the touched beads so the next check skips them.
    try {
      const result = fn();
      return { result, changedOutside: [], outsideCheckError: error };
    } finally {
      if (seen) trySave(repo, runId, seen.beads, uniq(seen.stale, touched));
    }
  }
  const first = seen ? diffSnapshots(seen.beads, before, seen.stale) : [];

  let result: T;
  try {
    result = fn();
  } catch (e) {
    try {
      // Keep what was seen before, with only the run's own beads refreshed, so an outside change is still reported next time.
      const after = snapshot(bd);
      const base: Snapshot = { ...(seen?.beads ?? before) };
      for (const id of touched) {
        if (after[id]) base[id] = after[id];
        else delete base[id];
      }
      save(repo, runId, base, seen?.stale ?? []);
    } catch {
      // The refresh failed: the touched beads are unknown until a snapshot succeeds.
      trySave(repo, runId, seen?.beads ?? before, uniq(seen?.stale ?? [], touched));
    }
    throw e;
  }
  try {
    const after = snapshot(bd);
    const second = diffSnapshots(before, after, touched);
    trySave(repo, runId, after);
    return { result, changedOutside: merge(first, second) };
  } catch (e) {
    // `before` is good, and `first` was found against it. Save it, with the run's own write marked as not yet seen.
    trySave(repo, runId, before, touched);
    return { result, changedOutside: first, outsideCheckError: (e as Error).message };
  }
}

// Notice when something other than the run changes the project's beads while a run is active. A snapshot of
// every bead is kept beside the run marker; each bead write the run makes compares it with what beads says
// now, and reports what changed that the run did not do itself. It never blocks or undoes anything.
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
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

function load(repo: string, runId: string): Snapshot | null {
  try {
    const f = seenFile(repo);
    if (!existsSync(f)) return null;
    const j = JSON.parse(readFileSync(f, 'utf8'));
    return j && j.runId === runId && j.beads && typeof j.beads === 'object' ? (j.beads as Snapshot) : null;
  } catch {
    return null;
  }
}

function save(repo: string, runId: string, beads: Snapshot): void {
  const f = seenFile(repo);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify({ runId, beads }) + '\n');
}

export function removeSeen(repo: string): void {
  try {
    rmSync(seenFile(repo), { force: true });
  } catch {
    // Nothing to remove.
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
  let saved: Snapshot | null = null;
  let before: Snapshot | null = null;
  let error: string | undefined;
  try {
    bd = bdRunner(repo);
    saved = load(repo, runId);
    before = snapshot(bd);
  } catch (e) {
    error = (e as Error).message;
  }
  if (!bd || !before) return { result: fn(), changedOutside: [], outsideCheckError: error };
  const first = saved ? diffSnapshots(saved, before) : [];

  let result: T;
  try {
    result = fn();
  } catch (e) {
    try {
      // Keep what was seen before, with only the run's own beads refreshed, so an outside change is still reported next time.
      const after = snapshot(bd);
      const base: Snapshot = { ...(saved ?? before) };
      for (const id of touched) {
        if (after[id]) base[id] = after[id];
        else delete base[id];
      }
      save(repo, runId, base);
    } catch {
      // Best effort.
    }
    throw e;
  }
  try {
    const after = snapshot(bd);
    const second = diffSnapshots(before, after, touched);
    save(repo, runId, after);
    return { result, changedOutside: merge(first, second) };
  } catch (e) {
    return { result, changedOutside: first, outsideCheckError: (e as Error).message };
  }
}

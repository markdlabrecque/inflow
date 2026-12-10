// The bead writes a run makes. Only the orchestrator calls these, one at a time (embedded Dolt takes one
// writer); stage agents never touch beads.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bdRunner, type BdRunner } from '../bd/run.ts';
import { InflowError } from '../errors.ts';
import { beadDir, checkBead, runDir } from '../paths.ts';
import { DROPPED_LABEL, loadPlan, toBead, type Bead } from '../plan/model.ts';
import { activeRun, clearActive, markActive } from '../run-marker.ts';
import { startSnapshot, withOutsideCheck, type OutsideChange } from './outside.ts';

export const RUN_ACTOR = 'inflow';

function show(bd: BdRunner, id: string): Bead {
  const shown: any[] = bd.json(['show', checkBead(id)]);
  if (!shown[0]) throw new InflowError('bead_not_found', `no bead ${id}`);
  return toBead(shown[0]);
}

export function renderBead(b: Bead): string {
  const section = (title: string, body: string) => [`## ${title}`, '', body.trim() || '_None._', ''];
  return [
    `# ${b.id}: ${b.title}`,
    '',
    ...(b.ticketUrl ? [`- Ticket: ${b.ticketUrl}`, ''] : []),
    ...section('Scope', b.scope),
    ...section('Acceptance criteria', b.acceptance),
    ...section('Implementation plan', b.plan),
    ...section('Relevant files', b.meta.files.map((f) => `- ${f}`).join('\n')),
    ...section('Notes', b.notes),
  ].join('\n');
}

/** Write bead.json and bead.md into the bead's run folder, for the stages to read. */
export function fetchBead(repo: string, runId: string, id: string): { json: string; markdown: string; title: string; url: string } {
  const b = show(bdRunner(repo), id);
  const dir = beadDir(repo, runId, id);
  mkdirSync(dir, { recursive: true });
  const json = join(dir, 'bead.json');
  const markdown = join(dir, 'bead.md');
  writeFileSync(json, JSON.stringify(b, null, 2) + '\n');
  writeFileSync(markdown, renderBead(b));
  return { json, markdown, title: b.title, url: b.ticketUrl };
}

export function claimBead(repo: string, id: string): { id: string; status: string } {
  const bd = bdRunner(repo);
  bd.json(['update', checkBead(id), '--status', 'in_progress', `--assignee=${RUN_ACTOR}`]);
  return { id, status: 'in_progress' };
}

export function closeBead(repo: string, id: string, reason: string): { id: string; status: string } {
  const bd = bdRunner(repo);
  const b = show(bd, id);
  if (b.status !== 'closed') bd.json(['close', checkBead(id), '--reason', reason, '--force']);
  return { id, status: 'closed' };
}

/**
 * A dropped bead goes back to open with the dropped label and a note. It is not closed, so in beads it
 * keeps blocking whatever depends on it: dropping never silently unblocks dependents.
 */
export function dropBead(repo: string, id: string, reason: string): { id: string; status: string } {
  const bd = bdRunner(repo);
  bd.json(['update', checkBead(id), '--status', 'open', '--assignee=', `--add-label=${DROPPED_LABEL}`, `--append-notes=Dropped from an inflow run: ${reason}`]);
  return { id, status: 'open' };
}

/**
 * A bead of a cancelled run goes back to open and unassigned, with a note, and loses the dropped label if an
 * earlier run left it: the next /inflow:make can run it again. A closed bead stays closed.
 */
export function releaseBead(repo: string, id: string, reason: string): { id: string; status: string } {
  const bd = bdRunner(repo);
  const b = show(bd, id);
  if (b.status === 'closed') return { id, status: 'closed' };
  const dropped = b.labels.includes(DROPPED_LABEL) ? [`--remove-label=${DROPPED_LABEL}`] : [];
  bd.json(['update', checkBead(id), '--status', 'open', '--assignee=', ...dropped, `--append-notes=${reason}`]);
  return { id, status: 'open' };
}

/** Remove the edge dependent -> blocker in beads, with a note, so the dependent can go on without it. */
export function detachBead(repo: string, dependent: string, blocker: string, reason: string): { dependent: string; blocker: string } {
  const bd = bdRunner(repo);
  bd.raw(['dep', 'remove', checkBead(dependent), checkBead(blocker)]);
  // Keep the plan's own record of the edge in line with beads. The plan then differs from what was approved,
  // so the next /inflow:make asks for it to be reviewed and approved again.
  const raw: any = bd.json<any[]>(['show', dependent])[0] ?? {};
  const meta = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  const blockerKey = toBead(bd.json<any[]>(['show', blocker])[0]).meta.key;
  const inflow = { ...(meta.inflow ?? {}), deps: ((meta.inflow?.deps ?? []) as any[]).filter((d) => d.key !== blockerKey) };
  bd.json(['update', dependent, `--metadata=${JSON.stringify({ ...meta, inflow })}`, `--append-notes=No longer waits for ${blocker}: ${reason}`]);
  return { dependent, blocker };
}

type SavedRun = {
  runId: string;
  status: string;
  epic?: string;
  tickets: Record<string, { status: string; step?: { kind?: string } | null; mergeCommit?: string | null; dropped?: { reason: string } | null }>;
};

/** What beads should say for a run state. */
function wanted(t: SavedRun['tickets'][string]): { status: string; dropped: boolean } | null {
  switch (t.status) {
    case 'active':
    case 'escalated':
    case 'blocked':
    case 'merging':
      // The merge is already in the integration branch while its finish step runs; closing is idempotent.
      if (t.step?.kind === 'finishing' || t.mergeCommit) return { status: 'closed', dropped: false };
      return { status: 'in_progress', dropped: false };
    case 'merged':
      return { status: 'closed', dropped: false };
    case 'dropped':
      return { status: 'open', dropped: true };
    case 'cancelled':
      return { status: 'open', dropped: false };
    default:
      return null; // waiting: whatever beads says is fine
  }
}

/**
 * Run state is the authority: set each bead in beads to match it, and say what changed. Repairs a crash
 * between a merge and the bead's close, or between a drop and its label.
 */
export function syncBeads(repo: string, runId: string): { corrected: { id: string; from: string; to: string }[] } {
  const file = join(runDir(repo, runId), 'state.json');
  if (!existsSync(file)) throw new InflowError('state_missing', `${file} does not exist`);
  const s = JSON.parse(readFileSync(file, 'utf8')) as SavedRun;
  const bd = bdRunner(repo);
  const corrected: { id: string; from: string; to: string }[] = [];
  for (const [id, t] of Object.entries(s.tickets)) {
    const want = wanted(t);
    if (!want) continue;
    const b = show(bd, id);
    const isDropped = b.labels.includes(DROPPED_LABEL);
    if (b.status === want.status && isDropped === want.dropped) continue;
    const from = `${b.status}${isDropped ? ' (dropped)' : ''}`;
    if (want.status === 'closed') closeBead(repo, id, `merged as ${t.mergeCommit ?? 'unknown'} in inflow run ${runId}`);
    else if (want.dropped) dropBead(repo, id, t.dropped?.reason ?? 'dropped');
    else bd.json(['update', id, '--status', want.status, `--assignee=${want.status === 'in_progress' ? RUN_ACTOR : ''}`, ...(isDropped ? [`--remove-label=${DROPPED_LABEL}`] : [])]);
    corrected.push({ id, from, to: `${want.status}${want.dropped ? ' (dropped)' : ''}` });
  }
  return { corrected };
}

/** Mark the run active for every worktree of the repository. Refuses while another run is. */
export function startRun(repo: string, runId: string, epic: string): { runId: string } {
  const cur = activeRun(repo);
  if (cur && cur.runId !== runId) throw new InflowError('run_active', `run ${cur.runId} is already active in this repository (${cur.root})`);
  markActive(repo, { runId, root: repo, epic, at: new Date().toISOString() });
  startSnapshot(repo, runId);
  return { runId };
}

/** The run is over: clear the marker, and close the epic when every bead in it is closed. */
export function finishRun(repo: string, runId: string, epic: string | null): { cleared: boolean; epicClosed: boolean; changedOutside?: OutsideChange[]; outsideCheckError?: string } {
  const checked = withOutsideCheck(repo, epic ? [epic] : [], () => {
    if (!epic) return false;
    const bd = bdRunner(repo);
    const p = loadPlan(bd, epic);
    if (p.beads.length && p.beads.every((b) => b.status === 'closed') && p.epic.status !== 'closed') {
      bd.json(['close', epic, '--reason', `every bead merged; inflow run ${runId}`]);
      return true;
    }
    return false;
  });
  return { cleared: clearActive(repo, runId), epicClosed: checked.result, ...outsideFields(checked) };
}

/** The extra keys a bead write reports when the outside check had something to say. */
export function outsideFields(c: { changedOutside: OutsideChange[]; outsideCheckError?: string }): { changedOutside?: OutsideChange[]; outsideCheckError?: string } {
  return { ...(c.changedOutside.length ? { changedOutside: c.changedOutside } : {}), ...(c.outsideCheckError ? { outsideCheckError: c.outsideCheckError } : {}) };
}

/** Every bead a run's state names: what a sync may write. */
export function runBeadIds(repo: string, runId: string): string[] {
  try {
    return Object.keys((JSON.parse(readFileSync(join(runDir(repo, runId), 'state.json'), 'utf8')) as SavedRun).tickets);
  } catch {
    return [];
  }
}

// End to end with the real pinned bd: plan, approval, a run of five beads from a linked worktree, a dropped
// blocker, and a resume after a crash. Everything runs in a throwaway folder with its own HOME and git
// config; the agents are stand-ins that commit a file, so no model is called. The run is driven by the
// mod's own state machine and the same CLI calls the mod makes, without the Claude Code engine.
//
//   npm run test:e2e                       downloads bd 1.3.4 (about 50 MB) into a throwaway data folder
//   INFLOW_E2E_DATA=<dir> npm run test:e2e reuses a data folder that already holds it
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as m from '../hooks/core/machine.ts';
import { beadDir, worktree as worktreeOf } from '../hooks/core/prompt.ts';
import { buildRunState, runIdAt } from '../hooks/core/start.ts';
import type { RunState } from '../hooks/core/state.ts';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'bin', 'inflow.ts');
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'inflow-e2e-')));
const home = join(scratch, 'home');
const dataDir = process.env.INFLOW_E2E_DATA ?? join(scratch, 'data');
mkdirSync(home);
writeFileSync(join(home, '.gitconfig'), '');
// Nothing from the person's own setup: own HOME, own git config, no hooks.
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_') || k.startsWith('BD_') || k === 'BEADS_DIR') delete process.env[k];
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'init.defaultBranch',
  GIT_CONFIG_VALUE_1: 'main',
  GIT_AUTHOR_NAME: 'inflow e2e',
  GIT_AUTHOR_EMAIL: 'e2e@example.test',
  GIT_COMMITTER_NAME: 'inflow e2e',
  GIT_COMMITTER_EMAIL: 'e2e@example.test',
  CLAUDE_PLUGIN_DATA: dataDir,
});
delete process.env.INFLOW_FAKE_TRACKER;

// The downloaded bd is about 150 MB, and /tmp is often memory with a quota. The small test repository stays, to look into a failure.
after(() => {
  if (!process.env.INFLOW_E2E_DATA) rmSync(dataDir, { recursive: true, force: true });
});

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function inflow(cwd: string, ...args: string[]): { code: number; out: any } {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
  try {
    return { code: r.status ?? 1, out: JSON.parse(r.stdout) };
  } catch {
    throw new Error(`inflow ${args.join(' ')} printed no JSON (exit ${r.status}): ${r.stdout}${r.stderr}`);
  }
}

/** inflow, expecting success. */
function ok(cwd: string, ...args: string[]): any {
  const r = inflow(cwd, ...args);
  assert.equal(r.code, 0, `inflow ${args.join(' ')}: ${JSON.stringify(r.out)}`);
  return r.out;
}

/** A bead as bd shows it, through inflow's read-only passthrough. */
function bead(cwd: string, id: string): { status: string; labels: string[] } {
  const r = spawnSync(process.execPath, [BIN, 'bd', '--', 'show', id, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const b = JSON.parse(r.stdout)[0];
  return { status: b.status, labels: b.labels ?? [] };
}

const YAML = `version: 1
defaults: { max_parallel: 2 }
gates:
  test: "sh check.sh"
start: implement
stages:
  implement:
    mission: Implement {{bead.id}} as {{bead_file}} says.
    next: verify
  verify:
    gates: [test]
    outcomes: { pass: merge, fail: implement }
merge: { on_gate_fail: implement }
`;

// schema first; api and ui need it; search needs api; docs needs ui.
const PLAN = {
  epic: null as string | null,
  title: 'Catalogue',
  summary: 'A five-bead plan with no tickets.',
  tickets: [],
  beads: [
    { key: 'schema', title: 'Schema', model: 'haiku', deps: [] as any[] },
    { key: 'api', title: 'API', model: 'sonnet', deps: [{ key: 'schema', reason: 'reads the new tables' }] },
    { key: 'ui', title: 'UI', model: 'sonnet', deps: [{ key: 'schema', reason: 'shows the new fields' }, { key: 'api', type: 'related', reason: 'same routes file' }] },
    { key: 'search', title: 'Search', model: 'opus', deps: [{ key: 'api', reason: 'indexes what the API returns' }] },
    { key: 'docs', title: 'Docs', model: 'haiku', deps: [{ key: 'ui', reason: 'screenshots of the new UI' }] },
  ].map((b) => ({ ...b, scope: `Scope of ${b.key}.`, acceptance: `- ${b.key}.txt exists`, plan: `1. Add ${b.key}.txt.`, files: [`${b.key}.txt`], model_reason: 'test' })),
};

let main = '';
let linked = '';
let epic = '';
let ids: Record<string, string> = {};
let s: RunState;
const merged: string[] = [];
const seenModels: Record<string, string | undefined> = {};
let clock = Date.UTC(2026, 11, 6, 12, 0, 0);
const now = () => clock++;

test('setup: a repository, and a linked worktree to run from', () => {
  main = join(scratch, 'repo');
  mkdirSync(join(main, '.claude'), { recursive: true });
  sh(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, '.claude', 'inflow.yaml'), YAML);
  writeFileSync(join(main, '.gitignore'), '.claude/inflow-runs/\n.claude/worktrees/\n');
  writeFileSync(join(main, 'check.sh'), 'test ! -f FAIL\n');
  writeFileSync(join(main, 'AGENTS.md'), '# agents\n');
  sh(main, 'add', '-A');
  sh(main, 'commit', '-q', '-m', 'initial');
  linked = join(scratch, 'feature');
  sh(main, 'worktree', 'add', '-q', '-b', 'feature', linked);
});

test('make is refused with no plan, and installs the pinned bd without creating a database', () => {
  const r = inflow(linked, 'make', 'preflight');
  assert.equal(r.code, 1);
  assert.equal(r.out.next, 'plan', JSON.stringify(r.out));
  assert.match(r.out.problems.join('\n'), /no beads database yet\. Run \/inflow:plan first/);
  assert.equal(ok(main, 'bd', 'status').installed, true);
  assert.equal(existsSync(join(main, '.beads')), false);
});

/** A plan's text with its bead ids turned back into keys, to compare with a dry run's. A new plan's epic id shows as `new` in a dry run. */
const withKeys = (text: string, byKey: Record<string, string>, newEpicId?: string) => {
  let out = newEpicId ? text.replace(newEpicId, 'new') : text;
  for (const [k, id] of Object.entries(byKey)) out = out.split(id).join(k);
  return out;
};

test('plan writes the graph in one step; make refuses it until it is approved', () => {
  const dry = ok(main, 'plan', 'write', '--dry-run', '--file', writePlan());
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.problems, []);
  assert.equal(existsSync(join(main, '.beads')), false, 'a dry run makes no database');
  const w = ok(main, 'plan', 'write', '--file', writePlan());
  epic = w.epic;
  ids = w.ids;
  assert.equal(withKeys(ok(main, 'plan', 'show').text, ids, epic), dry.text, 'the dry run shows the plan as written, in the same order');
  assert.equal(Object.keys(ids).length, 5);
  const r = inflow(linked, 'make', 'preflight');
  assert.equal(r.code, 1);
  assert.equal(r.out.next, 'approve');
  assert.match(r.out.problems.join('\n'), /is not approved\. Run \/inflow:plan to review and approve it/);
});

test('re-planning updates the same beads, and a write after approval needs approval again', () => {
  ok(main, 'plan', 'approve');
  PLAN.epic = epic;
  const before = ok(main, 'plan', 'show');
  const dry = ok(main, 'plan', 'write', '--dry-run', '--file', writePlan());
  assert.equal(dry.epic, epic);
  assert.equal(dry.changes.updated.length, 5);
  assert.deepEqual(ok(main, 'plan', 'show').plan, before.plan, 'a dry run changes no bead');
  assert.equal(ok(main, 'plan', 'show').approved, true, 'a dry run keeps the approval');
  const listed = ok(main, 'plan', 'show');
  assert.equal(listed.branch, 'main', 'plan show names the checked-out branch');
  assert.equal(ok(linked, 'plan', 'show').branch, 'feature', 'plan show names the linked worktree branch');
  const textIds = Object.values(ids as Record<string, string>)
    .map((id) => ({ id, at: listed.text.indexOf(id) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((x) => x.id);
  assert.deepEqual(listed.order, textIds, 'plan show lists every bead in the order its text numbers them');
  // What a changed plan would add and delete, before anything is written.
  const changed = join(scratch, 'plan-changed.json');
  const extra = { ...PLAN.beads[0]!, key: 'extra', title: 'Extra', deps: [] };
  writeFileSync(changed, JSON.stringify({ ...PLAN, beads: [...PLAN.beads.filter((b) => b.key !== 'docs'), extra] }));
  const preview = ok(main, 'plan', 'write', '--dry-run', '--file', changed);
  assert.deepEqual(preview.changes.added, ['extra']);
  assert.deepEqual(preview.changes.deleted.map((d: any) => d.key), ['docs']);
  assert.equal(ok(main, 'plan', 'show').plan.beads.length, 5, 'nothing was deleted or added');
  const w = ok(main, 'plan', 'write', '--file', writePlan());
  assert.equal(ok(main, 'plan', 'show').text, dry.text, 're-plan dry run shows the real ids');
  assert.equal(w.created.length, 0);
  assert.equal(w.updated.length, 5);
  assert.deepEqual(w.ids, ids);
  assert.equal(inflow(linked, 'make', 'preflight').out.next, 'approve');
  // A re-plan that adds a bead lists it where the real write puts it.
  const grown = join(scratch, 'plan-grown.json');
  writeFileSync(grown, JSON.stringify({ ...PLAN, beads: [PLAN.beads[0]!, extra, ...PLAN.beads.slice(1)] }));
  const growDry = ok(main, 'plan', 'write', '--dry-run', '--file', grown);
  assert.deepEqual(growDry.changes.added, ['extra']);
  const grow = ok(main, 'plan', 'write', '--file', grown);
  assert.equal(withKeys(ok(main, 'plan', 'show').text, grow.ids), withKeys(growDry.text, grow.ids));
  assert.deepEqual(ok(main, 'plan', 'write', '--file', writePlan()).deleted, [grow.ids.extra]);
  // A bead listed before its two blockers: swapping them in the file changes no edge, and no text either way.
  const early = join(scratch, 'plan-early.json');
  for (const blockers of [['search', 'ui'], ['ui', 'search']]) {
    const docs = { ...PLAN.beads.find((b) => b.key === 'docs')!, deps: blockers.map((key) => ({ key, reason: 'documents it' })) };
    writeFileSync(early, JSON.stringify({ ...PLAN, beads: [docs, ...PLAN.beads.filter((b) => b.key !== 'docs')] }));
    const earlyDry = ok(main, 'plan', 'write', '--dry-run', '--file', early);
    ok(main, 'plan', 'write', '--file', early);
    assert.equal(ok(main, 'plan', 'show').text, earlyDry.text, blockers.join());
  }
  ok(main, 'plan', 'write', '--file', writePlan());
  const shown = ok(main, 'plan', 'show');
  assert.match(shown.text, /after .* Schema: reads the new tables/);
  assert.match(shown.text, /related to .* API: same routes file/);
  ok(main, 'plan', 'approve');
});

test('bd finds the main checkout database from the linked worktree', () => {
  const where = spawnSync(process.execPath, [BIN, 'bd', '--', 'where', '--json'], { cwd: linked, encoding: 'utf8' });
  assert.equal(JSON.parse(where.stdout).path, join(main, '.beads'));
  // bd's own discovery agrees, without inflow pointing it there.
  const bd = join(dataDir, 'bd', '1.3.4', 'bd');
  const env = { ...process.env, BD_DISABLE_METRICS: '1', DO_NOT_TRACK: '1', BD_NON_INTERACTIVE: '1', DOLT_ROOT_PATH: join(dataDir, 'dolt-root') };
  const own = spawnSync(bd, ['where', '--json'], { cwd: linked, env, encoding: 'utf8' });
  assert.equal(own.status, 0, own.stderr);
  assert.equal(JSON.parse(own.stdout).path, join(main, '.beads'));
});

test('make runs from the linked worktree in dependency order; a crash between merge and close is repaired on resume', () => {
  const pf = ok(linked, 'make', 'preflight');
  assert.equal(pf.integration.branch, 'feature');
  assert.equal(pf.integration.root, linked);
  assert.deepEqual(pf.ready, [ids.schema]);
  assert.equal(pf.tracker, null, 'a plan with no tickets never touches a tracker');
  const runId = runIdAt(now());
  s = buildRunState(pf, runId, now());
  ok(linked, 'make', 'start', '--run-id', runId, '--epic', epic);

  // Run until schema merges, skipping its close in beads, as if the session died right there.
  drive({ skipClose: new Set([ids.schema!]), stopWhen: (x) => x.tickets[ids.schema!]!.status === 'merged' });
  assert.equal(bead(main, ids.schema!).status, 'in_progress');

  // Restart: load what was saved, check it against git, bring beads in line with it.
  s = JSON.parse(readFileSync(stateFile(), 'utf8'));
  const rec = ok(linked, 'git', 'reconcile', '--run-id', runId);
  assert.equal(rec.consistent, true, JSON.stringify(rec.problems));
  const synced = ok(linked, 'beads', 'sync', '--run-id', runId);
  assert.equal(synced.changedOutside, undefined, 'a normal run reports nothing');
  assert.ok(synced.corrected.some((c: any) => c.id === ids.schema && c.to === 'closed'), JSON.stringify(synced));
  assert.equal(bead(main, ids.schema!).status, 'closed');
  m.prepareResume(s);

  drive({});
  // ui escalated (its stand-in agent does); the rest that could run has merged.
  assert.equal(s.tickets[ids.ui!]!.status, 'escalated');
  assert.deepEqual(merged, [ids.schema, ids.api, ids.search]);
  assert.equal(seenModels[ids.schema!], 'haiku');
  assert.equal(seenModels[ids.search!], 'opus');
});

test('dropping a blocker leaves it and its dependents open in beads, so nothing is silently unblocked', () => {
  const refused = m.resolve(s, ids.ui!, { kind: 'drop', reason: 'out of scope' }, now(), 'command');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /depends on/);
  assert.ok(m.resolve(s, ids.ui!, { kind: 'drop', dependents: 'drop', reason: 'out of scope' }, now(), 'command').ok);
  drive({});
  assert.equal(s.status, 'complete');

  for (const k of ['schema', 'api', 'search']) assert.equal(bead(main, ids[k]!).status, 'closed', k);
  for (const k of ['ui', 'docs']) {
    const b = bead(main, ids[k]!);
    assert.equal(b.status, 'open', k);
    assert.ok(b.labels.includes('inflow:dropped'), k);
  }
  const ready = spawnSync(process.execPath, [BIN, 'bd', '--', 'ready', '--parent', epic, '--json'], { cwd: main, encoding: 'utf8' });
  assert.ok(!JSON.parse(ready.stdout).some((b: any) => b.id === ids.docs), 'docs still waits on the dropped ui');
  assert.equal(bead(main, epic).status, 'open', 'the plan stays open while dropped beads are');

  const next = inflow(linked, 'make', 'preflight');
  assert.equal(next.code, 1);
  assert.equal(next.out.next, 'plan');
  assert.deepEqual(next.out.excluded.map((x: any) => x.id).sort(), [ids.ui, ids.docs].sort());
  assert.equal(ok(main, 'plan', 'context').activeRun, null);
});

test('a dry run of a re-plan after the run keeps the beads the run touched', () => {
  const dry = ok(main, 'plan', 'write', '--dry-run', '--file', writePlan());
  assert.deepEqual(dry.problems, []);
  assert.deepEqual(dry.changes.kept.map((k: any) => k.key).sort(), ['api', 'schema', 'search']);
  assert.match(dry.changes.kept[0].reason, /finished in a run|started in a run/);
  assert.deepEqual(dry.changes.updated.map((u: any) => u.key).sort(), ['docs', 'ui']);
  assert.equal(bead(main, ids.schema!).status, 'closed');
});

test('a re-plan that makes a finished bead depend on a new bead is refused and writes nothing', () => {
  const extra = { ...PLAN.beads[0]!, key: 'extra', title: 'Extra', deps: [] };
  const beads = [...PLAN.beads.map((b) => (b.key === 'schema' ? { ...b, deps: [{ key: 'extra', type: 'blocks', reason: 'needs it' }] } : b)), extra];
  const f = join(scratch, 'plan-locked-edge.json');
  writeFileSync(f, JSON.stringify({ ...PLAN, beads }));
  const dryRun = inflow(main, 'plan', 'write', '--dry-run', '--file', f);
  assert.equal(dryRun.code, 1);
  const dry = dryRun.out;
  assert.equal(dry.problems.length, 1);
  assert.match(dry.problems[0], /schema -> extra: .*already started or finished.*kept as it is.*remove the dependency or put the work in a new bead/i);
  const w = inflow(main, 'plan', 'write', '--file', f);
  assert.equal(w.code, 1);
  assert.equal(w.out.error.kind, 'plan_refused');
  const shown = ok(main, 'plan', 'show');
  assert.ok(!shown.plan.beads.some((b: any) => b.key === 'extra'));
  assert.deepEqual(shown.problems, [], 'beads and the plan still agree on every blocker');
  assert.equal(shown.approved, true, 'the epic was not rewritten, so the approval still stands');
});

test('a change made behind the run\'s back is reported once, with the bead and field; the run\'s own writes never are', () => {
  const bd = join(dataDir, 'bd', '1.3.4', 'bd');
  const env = { ...process.env, BD_DISABLE_METRICS: '1', DO_NOT_TRACK: '1', BD_NON_INTERACTIVE: '1', DOLT_ROOT_PATH: join(dataDir, 'dolt-root') };
  const direct = (...args: string[]) => {
    const r = spawnSync(bd, args, { cwd: main, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const seen = join(main, '.git', 'inflow', 'beads-seen.json');
  const runId = 'e2e-outside';
  ok(linked, 'make', 'start', '--run-id', runId, '--epic', epic);
  assert.equal(existsSync(seen), true, 'starting a run saves the first snapshot');

  // The run's own write reports nothing.
  const own = ok(linked, 'beads', 'drop', '--bead', ids.docs!, '--reason', 'still out of scope');
  assert.equal(own.changedOutside, undefined);

  direct('update', ids.ui!, '--add-label=outside-edit');
  const first = ok(linked, 'beads', 'drop', '--bead', ids.docs!, '--reason', 'still out of scope');
  assert.deepEqual(first.changedOutside, [{ id: ids.ui, change: 'changed', fields: ['labels'] }]);
  assert.equal(first.outsideCheckError, undefined);
  const second = ok(linked, 'beads', 'drop', '--bead', ids.docs!, '--reason', 'still out of scope');
  assert.equal(second.changedOutside, undefined, 'reported once');

  // Put it back; finish reports that change too, and removes the snapshot with the marker.
  direct('update', ids.ui!, '--remove-label=outside-edit');
  const done = ok(linked, 'make', 'finish', '--run-id', runId, '--epic', epic);
  assert.equal(done.cleared, true);
  assert.deepEqual(done.changedOutside, [{ id: ids.ui, change: 'changed', fields: ['labels'] }]);
  assert.equal(existsSync(seen), false);
  assert.equal(ok(main, 'plan', 'context').activeRun, null);
});

test('nothing leaked: main untouched, merges only on feature, beads never in git, HOME clean', () => {
  assert.equal(sh(main, 'log', '-1', '--format=%s', 'main'), 'initial');
  assert.equal(sh(main, 'status', '--porcelain'), '');
  assert.equal(sh(linked, 'status', '--porcelain'), '');
  const subjects = sh(linked, 'log', '--format=%s', 'feature').split('\n');
  for (const k of ['schema', 'api', 'search']) assert.ok(subjects.includes(`Merge ${ids[k]}: ${PLAN.beads.find((b) => b.key === k)!.title}`), k);
  assert.equal(sh(main, 'log', '--all', '--format=%H', '--', '.beads').trim(), '');
  assert.equal(readFileSync(join(main, 'AGENTS.md'), 'utf8'), '# agents\n');
  assert.deepEqual(readdirSync(home), ['.gitconfig']);
  assert.equal(readFileSync(join(home, '.gitconfig'), 'utf8'), '');
});

function writePlan(): string {
  const f = join(scratch, 'plan.json');
  writeFileSync(f, JSON.stringify(PLAN));
  return f;
}

const stateFile = () => join(s.integration.root, '.claude', 'inflow-runs', s.runId, 'state.json');

function save() {
  mkdirSync(dirname(stateFile()), { recursive: true });
  writeFileSync(stateFile(), JSON.stringify(s, null, 2));
}

let agents = 0;

/** Carry out the schedule's actions one at a time, the way the mod's executor does, with stand-in agents. */
function drive(opts: { skipClose?: Set<string>; stopWhen?: (s: RunState) => boolean }) {
  const root = s.integration.root;
  const actions = m.schedule(s, now());
  save();
  while (actions.length) {
    const a = actions.shift()!;
    const run = a.kind === 'stop' ? [] : ['--run-id', s.runId, '--bead', a.iid];
    switch (a.kind) {
      case 'start': {
        ok(root, 'beads', 'fetch', ...run);
        assert.equal(ok(root, 'beads', 'claim', '--bead', a.iid).changedOutside, undefined);
        const st = ok(root, 'git', 'start', ...run, '--integration-branch', s.integration.branch);
        m.onStarted(s, a.iid, st.status === 'setup_failed' ? { status: 'setup_failed', setupLog: st.setupLog } : { status: 'started' }, now());
        break;
      }
      case 'agent': {
        const t = s.tickets[a.iid]!;
        const wt = worktreeOf(s, a.iid);
        seenModels[a.iid] = a.model;
        // The bead it works from holds the plan, and everything it waits for is already merged in.
        assert.match(readFileSync(join(beadDir(s, a.iid), 'bead.md'), 'utf8'), /## Acceptance criteria/);
        for (const dep of t.dependsOn) assert.ok(existsSync(join(wt, `${dep}.txt`)), `${a.iid} started before ${dep} merged`);
        assert.equal(bead(root, a.iid).status, 'in_progress');
        const id = `ag-${++agents}`;
        m.onAgentSpawned(s, a.iid, id);
        let outcome = 'done';
        if (a.iid === ids.ui) outcome = 'escalate';
        else {
          writeFileSync(join(wt, `${a.iid}.txt`), `${t.title}\n`);
          sh(wt, 'add', '-A');
          sh(wt, 'commit', '-q', '-m', `Implement ${a.iid}`);
        }
        assert.equal(m.recordReport(s, id, { outcome, summary: `${outcome} by the stand-in`, file: join(beadDir(s, a.iid), 'x.md') }), null);
        m.onAgentFinished(s, id, now());
        break;
      }
      case 'gates': {
        const r = ok(root, 'git', 'gate', ...run, '--gates', a.gates.join(','));
        m.onGatesFinished(s, a.iid, r.status === 'pass' ? { status: 'pass' } : { status: 'fail', failure: r.failure }, now());
        break;
      }
      case 'merge': {
        const r = ok(root, 'git', 'merge', ...run, '--integration-branch', s.integration.branch);
        if (r.status === 'merged') merged.push(a.iid);
        m.onMergeFinished(s, a.iid, r, now());
        break;
      }
      case 'finish': {
        if (!opts.skipClose?.has(a.iid)) assert.equal(ok(root, 'beads', 'close', '--bead', a.iid, '--reason', `merged as ${s.tickets[a.iid]!.mergeCommit}`).changedOutside, undefined);
        ok(root, 'git', 'cleanup', ...run, '--integration-branch', s.integration.branch);
        m.onFinished(s, a.iid, [], now());
        break;
      }
      case 'drop': {
        assert.equal(ok(root, 'beads', 'drop', '--bead', a.iid, '--reason', s.tickets[a.iid]!.dropped?.reason ?? 'dropped').changedOutside, undefined);
        for (const dep of a.detach) ok(root, 'beads', 'detach', '--bead', dep, '--blocker', a.iid, '--reason', 'dropped');
        if (existsSync(worktreeOf(s, a.iid))) ok(root, 'git', 'cleanup', ...run, '--integration-branch', s.integration.branch, '--keep-branch');
        m.onDropped(s, a.iid, [], now());
        break;
      }
      case 'stop':
        break;
    }
    const wasComplete = s.status === 'complete';
    actions.push(...m.schedule(s, now()));
    save();
    if (s.status === 'complete' && !wasComplete) ok(root, 'make', 'finish', '--run-id', s.runId, '--epic', epic);
    if (opts.stopWhen?.(s)) return;
  }
}

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { driveBead } from '../src/pr/drive.ts';
import { dropPullRequest } from '../src/pr/drop.ts';
import { unfixedAskUser, type Finding } from '../src/pr/no-mistakes.ts';
import { commitFile, INFLOW_BIN, runInflow, sh } from './helpers.ts';
import { BEAD, BRANCH, pr, RUN, setup, statusText } from './pr-helpers.ts';

type Setup = Awaited<ReturnType<typeof setup>>;
const saveState = (s: Setup, decisions: object[] = []) => {
  const state = { runId: RUN, integration: { root: s.repo, branch: 'main', startHead: 'x' }, tickets: { [BEAD]: { status: 'dropped', pr: { decisions } } } };
  mkdirSync(join(s.repo, '.claude', 'inflow-runs', RUN), { recursive: true });
  writeFileSync(join(s.repo, '.claude', 'inflow-runs', RUN, 'state.json'), JSON.stringify(state));
};
const drop = (s: Setup) => dropPullRequest({ ...s.args, reason: 'out of scope', pollMs: 1 });
const acts = (s: Setup) => s.calls().filter((c) => !/status|rounds/.test(c));
const closes = (s: Setup) => s.calls('gh').filter((c) => c.startsWith('pr close'));
const CANCELLED = { status: 'cancelled', outcome: 'cancelled' };

test('drop stops the run, takes its commits, closes the pull request with the reason and keeps the branch', async () => {
  const s = await setup();
  saveState(s);
  const pushed = s.push();
  s.script({ before: { status: statusText({ head: pushed }), prs: [pr(pushed)] }, after: [{ status: statusText({ ...CANCELLED, head: pushed }), prs: [pr(pushed)] }] });
  const r = runInflow(['pr', 'drop', '--run-id', RUN, '--bead', BEAD, '--reason', 'out of scope'], { cwd: s.repo });
  assert.deepEqual(r.json, { ok: true, status: 'dropped', adopted: 'fast_forwarded', closed: 7, warnings: [] });
  assert.ok(acts(s).includes('axi abort --run nm-1'));
  assert.deepEqual(closes(s), [`pr close 7 --repo github.com/owner/app --comment Dropped from inflow run ${RUN}: out of scope`]);
  assert.equal(sh(s.repo, 'rev-parse', BRANCH), pushed);
  assert.equal(sh(s.bare, 'rev-parse', BRANCH), pushed);
});

test('drop stops the run and closes the pull request when the commits cannot be taken', async () => {
  const s = await setup();
  saveState(s);
  const pushed = s.push();
  const mine = commitFile(s.worktree, 'mine.txt', 'x');
  s.script({ before: { status: statusText({ head: pushed }), prs: [pr(pushed)] }, after: [{ status: statusText({ ...CANCELLED, head: pushed }), prs: [pr(pushed)] }] });
  const r = drop(s);
  assert.deepEqual([r.adopted, r.closed, r.warnings.length], [null, 7, 1]);
  assert.match(r.warnings[0]!, /never saw/);
  assert.deepEqual(acts(s), ['axi abort --run nm-1']);
  assert.equal(sh(s.worktree, 'rev-parse', 'HEAD'), mine);
});

test('drop leaves a closed or missing pull request alone, and a failed close is a warning', async () => {
  const s = await setup();
  saveState(s);
  for (const prs of [[], [pr(s.head, { state: 'CLOSED' })], [pr(s.head, { state: 'MERGED' })]]) {
    s.script({ before: { status: statusText(null), prs } });
    assert.deepEqual(drop(s), { status: 'dropped', adopted: 'current', closed: null, warnings: [] });
  }
  assert.deepEqual(closes(s), []);
  s.script({ before: { status: statusText(null), prs: [pr(s.head)] } });
  writeFileSync(join(s.bin, 'refuse-close'), '');
  assert.match(drop(s).warnings.join(), /pull request was not closed/);
});

test('drop stops a pr drive that still waits, and so does a second drive', async () => {
  const s = await setup();
  saveState(s);
  const busy = { status: statusText({ head: s.head, pr: '', steps: { review: 'running', test: 'pending', pr: 'pending', ci: 'pending' } }), prs: [] };
  s.script({ after: [busy] });
  const start = () => {
    const child = spawn(process.execPath, [INFLOW_BIN, 'pr', 'drive', '--run-id', RUN, '--bead', BEAD, '--integration-branch', 'main'], { cwd: s.repo, stdio: ['ignore', 'pipe', 'inherit'] });
    const result = { out: '' };
    child.stdout.on('data', (d) => (result.out += d));
    return { child, result, closed: once(child, 'close') };
  };
  const first = start();
  while (s.calls().length < 5 && first.child.exitCode === null) await sleep(20);
  const second = start();
  await first.closed;
  // Each look asks no-mistakes, then gh. After its second look the drive sleeps, so it can't read the scene set below.
  const looks = () => s.calls('gh').filter((c) => c.startsWith('pr list')).length;
  const seen = looks();
  while (looks() < seen + 2 && second.child.exitCode === null) await sleep(20);
  assert.equal(JSON.parse(first.result.out).status, 'stopped');
  s.script({ before: busy, after: [{ status: statusText({ ...CANCELLED, head: s.head }), prs: [] }] });
  assert.deepEqual(drop(s).warnings, []);
  await second.closed;
  assert.equal(JSON.parse(second.result.out).status, 'stopped');
  assert.equal(s.calls().filter((c) => c.startsWith('axi run')).length, 1);
});

test('a drive.pid that names some other process is left alone', async () => {
  const s = await setup();
  saveState(s);
  const other = spawn('sleep', ['30']);
  writeFileSync(join(s.dir, 'drive.pid'), String(other.pid));
  drop(s);
  await sleep(50);
  assert.equal(other.signalCode, null);
  other.kill();
});

const finding = (id: string, more: Partial<Finding> = {}): Finding => ({ id, action: 'ask-user', severity: 'high', description: `about ${id}`, ...more });

test('unfixedAskUser: declined, approved, fixed later, and left out of an automatic round', () => {
  const ids = (...rounds: Parameters<typeof unfixedAskUser>[0]) => unfixedAskUser(rounds).map((f) => `${f.round}:${f.id}`);
  const f1 = finding('f1');
  const f2 = finding('f2');
  assert.deepEqual(ids({ round: 1, findings: [f1, finding('a', { action: 'auto-fix' })] }), ['1:f1']);
  assert.deepEqual(ids({ round: 1, findings: [f1, f2], selected_finding_ids: ['f1'], selection_source: 'user' }, { round: 2, findings: [] }), ['1:f2']);
  assert.deepEqual(ids({ round: 1, findings: [f1], selection_source: 'user' }, { round: 2, findings: [finding('x', { description: f1.description })], selected_finding_ids: ['x'] }), []);
  assert.deepEqual(ids({ round: 1, findings: [f1], selection_source: 'user' }, { round: 2, findings: [finding('f1', { description: 'another' })], selected_finding_ids: ['f1'] }), ['1:f1']);
  assert.deepEqual(ids({ round: 1, findings: [f1], selected_finding_ids: [], selection_source: 'auto_fix' }, { round: 2, findings: [] }), []);
  assert.deepEqual(ids({ round: 1, findings: [f1], selection_source: 'auto_fix' }), ['1:f1']);
});

test('drive lists unfixed findings when ready, and for an override until state.json has the person\'s decision', async () => {
  const s = await setup();
  const drive = () => driveBead({ ...s.args, integrationBranch: 'main', pollMs: 5, settleMs: 0, maxMs: 20_000 }) as Promise<any>;
  const steps = Object.fromEntries(['intent', 'rebase', 'document', 'lint', 'push', 'ci'].map((x) => [x, 'skipped']));
  s.script({ after: [{ status: statusText({ head: s.head, outcome: 'passed-with-override', steps }), prs: [pr(s.head)] }] });
  const plain = await drive();
  assert.deepEqual([plain.status, plain.unfixed.map((f: any) => f.id)], ['failed', ['override']]);
  s.script({ rounds: { rounds: [{ round: 1, findings: [finding('f1')] }] } });
  const r = await drive();
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.unfixed[0], { ...finding('f1'), round: 1, step: 'review', runId: 'nm-1' });
  saveState(s, [{ by: 'person', runId: 'nm-1', step: 'review', round: 1, id: 'f1', note: 'fine' }]);
  const ready = await drive();
  assert.deepEqual([ready.status, ready.unfixed.map((f: any) => f.step)], ['ready', ['review', 'test', 'pr']]);
  assert.equal(s.record().decisions[0]!.note, 'fine');
  rmSync(join(s.bin, 'rounds'));
  assert.equal((await drive()).unfixed, undefined);
  assert.equal(existsSync(join(s.dir, 'drive.pid')), false);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { requireConfig } from '../src/config.ts';
import { readGateRecords, runGates } from '../src/gates.ts';
import { mergeTicket } from '../src/merge.ts';
import { reconcile } from '../src/reconcile.ts';
import { cleanupTicket, startTicket } from '../src/worktree.ts';
import { commitFile, makeRepo, sh, INFLOW_YAML, writeBeadJson } from './helpers.ts';

const RUN = 'run1';

async function setup(yaml = INFLOW_YAML) {
  const repo = makeRepo(yaml);
  const cfg = requireConfig(repo);
  const start = async (ticket: string) => {
    writeBeadJson(repo, RUN, ticket);
    const r = await startTicket({ repo, cfg, runId: RUN, ticket, integrationBranch: 'main' });
    assert.equal(r.status, 'started');
    return r;
  };
  const merge = (ticket: string) => mergeTicket({ repo, cfg, runId: RUN, ticket, integrationBranch: 'main' });
  return { repo, cfg, start, merge };
}

test('start creates the branch and worktree from the integration head', async () => {
  const { repo, start } = await setup();
  const r = await start('1');
  assert.equal(r.branch, 'inflow/run1/1');
  assert.equal(r.worktree, join(repo, '.claude/worktrees/run1/1'));
  assert.equal(r.base, sh(repo, 'rev-parse', 'main'));
  assert.equal(sh(r.worktree, 'branch', '--show-current'), 'inflow/run1/1');
});

test('start refuses an existing branch', async () => {
  const { repo, cfg, start } = await setup();
  await start('1');
  await assert.rejects(startTicket({ repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main' }), /already exists/);
});

test('a failing setup hook is reported with its log', async () => {
  const yaml = INFLOW_YAML.replace('start: implement', 'worktree:\n  setup: "echo setting up $INFLOW_BEAD; exit 3"\nstart: implement');
  const repo = makeRepo(yaml);
  const cfg = requireConfig(repo);
  const r = await startTicket({ repo, cfg, runId: RUN, ticket: '5', integrationBranch: 'main' });
  assert.equal(r.status, 'setup_failed');
  assert.ok(r.status === 'setup_failed' && r.exitCode === 3);
  assert.match(readFileSync(r.setupLog!, 'utf8'), /setting up 5/);
});

test('gates pass, fail and record by tree', async () => {
  const { repo, cfg, start } = await setup();
  const { worktree } = await start('1');
  const pass = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: false });
  assert.equal(pass.status, 'pass');
  commitFile(worktree, 'FAIL', 'x');
  const fail = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: false });
  assert.equal(fail.status, 'fail');
  assert.equal(fail.failure?.gate, 'test');
  assert.deepEqual(fail.results.map((r) => r.gate), ['test', 'lint'], 'runs every gate');
  assert.deepEqual(fail.failure?.failed, ['test']);
  const records = readGateRecords(repo, RUN, '1');
  assert.deepEqual(records.map((r) => [r.gate, r.passed]), [['test', true], ['lint', true], ['test', false], ['lint', true]]);
  assert.notEqual(records[0]!.tree, records[2]!.tree);
});

test('several failing gates all run and share one combined log', async () => {
  const yaml = INFLOW_YAML.replace('lint: "true"', 'lint: "seq 1 60; exit 3"');
  const { repo, cfg, start } = await setup(yaml);
  const { worktree } = await start('1');
  commitFile(worktree, 'FAIL', 'x');
  const r = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: false });
  assert.equal(r.status, 'fail');
  assert.equal(r.failure?.gate, 'test');
  assert.equal(r.failure?.reason, 'exit_code');
  assert.deepEqual(r.failure?.failed, ['test', 'lint']);
  assert.deepEqual(r.results.map((x) => x.status), ['fail', 'fail']);
  const log = readFileSync(r.failure!.log, 'utf8');
  assert.match(log, /== test: exit_code/);
  assert.match(log, /== lint: exit_code/);
  assert.match(log, /lint-1\.log/);
  assert.match(log, /\n60\n/);
  assert.doesNotMatch(log, /\n20\n/, 'only the last 40 lines');
});

test('a gate that modifies files stops the run before later gates', async () => {
  const yaml = INFLOW_YAML.replace('test: "test ! -f FAIL"', 'test: "echo changed >> shared.txt"');
  const { repo, cfg, start } = await setup(yaml);
  await start('1');
  const r = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: false });
  assert.equal(r.failure?.reason, 'gate_modified_worktree');
  assert.deepEqual(r.results.map((x) => x.gate), ['test']);
});

test('a modifying gate after a normal failure keeps the earlier failure and skips later gates', async () => {
  const yaml = INFLOW_YAML.replace('lint: "true"', 'lint: "echo changed >> shared.txt"\n  extra: "true"');
  const { repo, cfg, start } = await setup(yaml);
  const { worktree } = await start('1');
  commitFile(worktree, 'FAIL', 'x');
  const r = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint', 'extra'], reuse: false });
  assert.equal(r.status, 'fail');
  assert.equal(r.failure?.gate, 'test');
  assert.equal(r.failure?.reason, 'exit_code');
  assert.deepEqual(r.failure?.failed, ['test', 'lint']);
  assert.deepEqual(r.results.map((x) => x.gate), ['test', 'lint']);
  const log = readFileSync(r.failure!.log, 'utf8');
  assert.match(log, /== test: exit_code/);
  assert.match(log, /== lint: gate_modified_worktree/);
});

test('reuse skips passed gates and reruns only the failed one', async () => {
  const { repo, cfg, start } = await setup();
  const { worktree } = await start('1');
  commitFile(worktree, 'FAIL', 'x');
  await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: true });
  const again = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: true });
  assert.deepEqual(again.results.map((x) => [x.gate, x.reused]), [['test', false], ['lint', true]]);
});

test('gates refuse uncommitted changes and gates that modify files', async () => {
  const yaml = INFLOW_YAML.replace('lint: "true"', 'lint: "echo changed >> shared.txt"');
  const { repo, cfg, start } = await setup(yaml);
  const { worktree } = await start('1');
  writeFileSync(join(worktree, 'shared.txt'), 'dirty\n');
  const dirty = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test'], reuse: false });
  assert.equal(dirty.failure?.reason, 'uncommitted_changes');
  sh(worktree, 'checkout', '--', 'shared.txt');
  const modified = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['lint'], reuse: false });
  assert.equal(modified.failure?.reason, 'gate_modified_worktree');
});

test('merge: --no-ff merge commit whose tree is what the gates passed on', async () => {
  const { repo, start, merge } = await setup();
  const { worktree } = await start('1');
  commitFile(worktree, 'feature.txt', 'feature 1\n');
  const r = await merge('1');
  assert.equal(r.status, 'merged');
  if (r.status !== 'merged') return;
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), r.commit);
  assert.equal(sh(repo, 'rev-parse', 'HEAD^{tree}'), r.tree);
  assert.equal(sh(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'merge commit has two parents');
  assert.equal(sh(repo, 'log', '-1', '--format=%s'), 'Merge 1: Bead 1');
});

test("merge: ticket references and @names in a bead's title are broken in the commit message", async () => {
  const { repo, start, merge } = await setup();
  const { worktree } = await start('1');
  const title = 'Fix #13, closes GH-14 for @someone';
  writeBeadJson(repo, RUN, '1', title);
  commitFile(worktree, 'feature.txt', 'feature 1\n');
  assert.equal((await merge('1')).status, 'merged');
  const message = sh(repo, 'log', '-1', '--format=%B');
  assert.doesNotMatch(message, /#13|GH-14|@someone/);
  assert.equal(message.replaceAll('​', ''), `Merge 1: ${title}`);
});

test("merge: a reference in the person's own merge.message is kept as written", async () => {
  const { repo, start, merge } = await setup(`${INFLOW_YAML}  message: "Merge {{bead.id}} (closes #5) {{bead.url}}"\n`);
  const { worktree } = await start('1');
  commitFile(worktree, 'feature.txt', 'feature 1\n');
  assert.equal((await merge('1')).status, 'merged');
  assert.equal(sh(repo, 'log', '-1', '--format=%B'), 'Merge 1 (closes #5) https://example.test/1');
});

test('merge: a second ticket gets the first merged in and its gates re-run on the combined tree', async () => {
  const { repo, start, merge } = await setup();
  const a = await start('1');
  const b = await start('2');
  commitFile(a.worktree, 'a.txt', 'a\n');
  commitFile(b.worktree, 'b.txt', 'b\n');
  assert.equal((await merge('1')).status, 'merged');
  const r = await merge('2');
  assert.equal(r.status, 'merged');
  if (r.status !== 'merged') return;
  assert.ok(r.gates.every((g) => !g.reused), 'gates ran on the new tree');
  assert.ok(existsSync(join(repo, 'a.txt')) && existsSync(join(repo, 'b.txt')));
});

test('merge: gate records on the same tree are reused', async () => {
  const { repo, cfg, start, merge } = await setup();
  const { worktree } = await start('1');
  commitFile(worktree, 'feature.txt', 'x\n');
  await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['test', 'lint'], reuse: false });
  const r = await merge('1');
  assert.ok(r.status === 'merged' && r.gates.every((g) => g.reused));
});

test('merge: a conflict stops before touching the integration branch', async () => {
  const { repo, start, merge } = await setup();
  const before = sh(repo, 'rev-parse', 'main');
  const { worktree } = await start('1');
  commitFile(worktree, 'shared.txt', 'ticket version\n');
  commitFile(repo, 'shared.txt', 'main version\n');
  const mainHead = sh(repo, 'rev-parse', 'main');
  const r = await merge('1');
  assert.equal(r.status, 'conflict');
  assert.ok(r.status === 'conflict' && r.files.includes('shared.txt'));
  assert.equal(sh(repo, 'rev-parse', 'main'), mainHead);
  assert.notEqual(before, mainHead);
  // Still conflicted on a second call.
  assert.equal((await merge('1')).status, 'conflict');
  // Resolve, commit, merge.
  writeFileSync(join(worktree, 'shared.txt'), 'resolved\n');
  sh(worktree, 'add', 'shared.txt');
  sh(worktree, 'commit', '-q', '--no-edit');
  assert.equal((await merge('1')).status, 'merged');
  assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'resolved\n');
});

test('merge: a failing gate blocks the merge', async () => {
  const { repo, start, merge } = await setup();
  const before = sh(repo, 'rev-parse', 'main');
  const { worktree } = await start('1');
  commitFile(worktree, 'FAIL', 'x');
  const r = await merge('1');
  assert.equal(r.status, 'gate_failed');
  assert.ok(r.status === 'gate_failed' && r.failure.gate === 'test');
  assert.equal(sh(repo, 'rev-parse', 'main'), before);
});

test('merge: refuses a dirty integration checkout or the wrong branch', async () => {
  const { repo, start, merge } = await setup();
  const { worktree } = await start('1');
  commitFile(worktree, 'feature.txt', 'x\n');
  writeFileSync(join(repo, 'shared.txt'), 'uncommitted\n');
  await assert.rejects(merge('1'), /uncommitted changes/);
  sh(repo, 'checkout', '--', 'shared.txt');
  sh(repo, 'checkout', '-q', '-b', 'other');
  await assert.rejects(merge('1'), /not main/);
});

test('merge: a second merge while one holds the lock is refused', async () => {
  const { repo, start, merge } = await setup();
  await start('1');
  mkdirSync(join(repo, '.claude/inflow-runs', RUN, 'merge.lock'));
  await assert.rejects(merge('1'), /another merge is running/);
});

test('merge: the lock of a merge that died is removed, and a live one is respected', async () => {
  const { repo, start, merge } = await setup();
  commitFile((await start('1')).worktree, 'a.txt', 'a\n');
  const lock = join(repo, '.claude/inflow-runs', RUN, 'merge.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), String(process.pid));
  await assert.rejects(merge('1'), /another merge is running/);
  writeFileSync(join(lock, 'pid'), String(spawnSync('true').pid));
  assert.equal((await merge('1')).status, 'merged');
  assert.equal(existsSync(lock), false);
});

test('cleanup removes worktree and merged branch, and keeps unmerged branches only on request', async () => {
  const { repo, cfg, start, merge } = await setup();
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  const r = await cleanupTicket({ repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: false, force: false });
  assert.deepEqual([r.worktreeRemoved, r.branchDeleted], [true, true]);
  assert.ok(!existsSync(a.worktree));

  const b = await start('2');
  commitFile(b.worktree, 'b.txt', 'b\n');
  await assert.rejects(
    cleanupTicket({ repo, cfg, runId: RUN, ticket: '2', integrationBranch: 'main', keepBranch: false, force: false }),
    /not merged/,
  );
  const kept = await cleanupTicket({ repo, cfg, runId: RUN, ticket: '2', integrationBranch: 'main', keepBranch: true, force: false });
  assert.equal(kept.branchDeleted, false);
  assert.equal(sh(repo, 'rev-parse', '--verify', '-q', 'inflow/run1/2').length, 40);
});

test('cleanup keeps a worktree with an untracked file, never forces, and says which file', async () => {
  const { repo, cfg, start, merge } = await setup();
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  writeFileSync(join(a.worktree, 'scratch.txt'), 'mine\n');
  const args = { repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: false, force: false };
  await assert.rejects(cleanupTicket(args), (e: any) => e.kind === 'worktree_dirty' && /scratch\.txt/.test(e.message) && e.details.path === a.worktree);
  assert.ok(existsSync(join(a.worktree, 'scratch.txt')));
  // Once the file is gone, a later try removes it.
  rmSync(join(a.worktree, 'scratch.txt'));
  const r = await cleanupTicket(args);
  assert.deepEqual([r.worktreeRemoved, r.branchDeleted], [true, true]);
});

test('cleanup names the files a teardown left behind and never suggests --force', async () => {
  const { repo, cfg, start, merge } = await setup();
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  const withTeardown = { ...cfg, worktree: { ...cfg.worktree, teardown: 'echo left > late.txt' } };
  await assert.rejects(
    cleanupTicket({ repo, cfg: withTeardown, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: false, force: false }),
    (e: any) => e.kind === 'worktree_dirty' && /late\.txt/.test(e.message) && !/--force/.test(e.message) && e.details.path === a.worktree && e.details.files.some((f: string) => /late\.txt/.test(f)),
  );
  assert.ok(existsSync(join(a.worktree, 'late.txt')));
});

test('cleanup keeps a worktree with a modified tracked file', async () => {
  const { repo, cfg, start, merge } = await setup();
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  writeFileSync(join(a.worktree, 'a.txt'), 'changed\n');
  await assert.rejects(
    cleanupTicket({ repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: true, force: false }),
    /a\.txt/,
  );
  assert.ok(existsSync(a.worktree));
});

test('cleanup removes ignored files and the then-empty run folder', async () => {
  const { repo, cfg, start, merge } = await setup();
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  writeFileSync(join(a.worktree, '.gitignore'), 'out/\n');
  sh(a.worktree, 'add', '.gitignore');
  sh(a.worktree, 'commit', '-q', '-m', 'ignore');
  await merge('1');
  mkdirSync(join(a.worktree, 'out'));
  writeFileSync(join(a.worktree, 'out', 'x.log'), 'x');
  const r = await cleanupTicket({ repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: false, force: false });
  assert.equal(r.worktreeRemoved, true);
  assert.ok(!existsSync(join(repo, '.claude/worktrees', RUN)), 'empty run folder removed');
});

test('cleanup leaves the run folder while another worktree is in it', async () => {
  const { repo, cfg, start, merge } = await setup();
  const a = await start('1');
  const b = await start('2');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  await cleanupTicket({ repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: false, force: false });
  assert.ok(existsSync(b.worktree));
});

test('a bead that depends on a merged one starts from a commit containing it', async () => {
  const { repo, start, merge } = await setup();
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  await merge('1');
  const b = await start('2');
  assert.ok(existsSync(join(b.worktree, 'a.txt')));
  assert.equal(b.base, sh(repo, 'rev-parse', 'main'));
});

test('reconcile: a bead finishing after a crash that removed its branch and worktree is not a problem', async () => {
  const { repo, cfg } = await setup();
  const head = sh(repo, 'rev-parse', 'main');
  const stateFile = join(repo, '.claude/inflow-runs', RUN, 'state.json');
  mkdirSync(join(repo, '.claude/inflow-runs', RUN), { recursive: true });
  writeFileSync(
    stateFile,
    JSON.stringify({ runId: RUN, integration: { root: repo, branch: 'main', startHead: head, lastMergeHead: null }, tickets: { '1': { status: 'merging', step: { kind: 'finishing' } } } }),
  );
  assert.deepEqual(reconcile(repo, cfg, RUN), { consistent: true, problems: [] });
});

test('reconcile compares the saved run to git', async () => {
  const { repo, cfg, start } = await setup();
  await start('1');
  const head = sh(repo, 'rev-parse', 'main');
  const stateFile = join(repo, '.claude/inflow-runs', RUN, 'state.json');
  const write = (tickets: Record<string, { status: string; step?: { kind: string } }>, lastMergeHead: string | null = null) =>
    writeFileSync(stateFile, JSON.stringify({ runId: RUN, integration: { root: repo, branch: 'main', startHead: head, lastMergeHead }, tickets }));

  // The mod's state.json says `status`; reconcile must read it, or it never checks anything.
  write({ '1': { status: 'active' }, '2': { status: 'waiting' } });
  assert.deepEqual(reconcile(repo, cfg, RUN), { consistent: true, problems: [] });

  // A bead the session died while starting has no branch or worktree yet; resume starts it again.
  write({ '1': { status: 'active' }, '4': { status: 'active', step: { kind: 'starting' } } });
  assert.deepEqual(reconcile(repo, cfg, RUN), { consistent: true, problems: [] });

  write({ '1': { status: 'active' }, '3': { status: 'escalated' } }, 'f'.repeat(40));
  const r = reconcile(repo, cfg, RUN);
  assert.equal(r.consistent, false);
  assert.equal(r.problems.length, 3);
});

test('a crash after a merge without pull requests: reconcile accepts it, and the merge is returned, not made twice', async () => {
  const { repo, cfg, start, merge } = await setup();
  const { worktree } = await start('1');
  commitFile(worktree, 'feature.txt', 'feature 1\n');
  const before = sh(repo, 'rev-parse', 'main');
  const first = await merge('1');
  assert.equal(first.status, 'merged');
  if (first.status !== 'merged') return;
  const stateFile = join(repo, '.claude/inflow-runs', RUN, 'state.json');
  const write = (step: string) =>
    writeFileSync(stateFile, JSON.stringify({ runId: RUN, integration: { root: repo, branch: 'main', startHead: before, lastMergeHead: null }, tickets: { '1': { status: 'merging', step: { kind: step } } } }));
  write('merge');
  assert.deepEqual(reconcile(repo, cfg, RUN), { consistent: true, problems: [] });
  const again = await merge('1');
  assert.equal(again.status, 'merged');
  if (again.status !== 'merged') return;
  assert.equal(again.commit, first.commit);
  assert.equal(sh(repo, 'rev-parse', 'main'), first.commit);
  // A bead that is not at its merge step does not excuse the moved head.
  write('agent');
  assert.equal(reconcile(repo, cfg, RUN).consistent, false);
});

test('a gate past its timeout fails with reason timeout', async () => {
  const yaml = INFLOW_YAML.replace('lint: "true"', 'lint: { run: "sleep 30", timeout: 1s }');
  const { repo, cfg, start } = await setup(yaml);
  await start('1');
  const started = Date.now();
  const r = await runGates({ repo, cfg, runId: RUN, ticket: '1', gates: ['lint'], reuse: false });
  assert.equal(r.failure?.reason, 'timeout');
  assert.ok(Date.now() - started < 10_000);
});

test('merge: if the integration branch moves while gates run, it merges the new head and checks again', async () => {
  const moveOnce =
    'if [ ! -f "$INFLOW_RUN_DIR/moved" ]; then touch "$INFLOW_RUN_DIR/moved"; git -C "$INFLOW_INTEGRATION_ROOT" commit -q --allow-empty -m moved; fi';
  const yaml = INFLOW_YAML.replace('lint: "true"', `lint: '${moveOnce}'`);
  const { repo, start, merge } = await setup(yaml);
  const { worktree } = await start('1');
  commitFile(worktree, 'feature.txt', 'x\n');
  const r = await merge('1');
  assert.equal(r.status, 'merged');
  if (r.status !== 'merged') return;
  assert.equal(sh(repo, 'log', '-1', '--format=%s', 'HEAD^1'), 'moved');
  assert.equal(r.integrationHead, sh(repo, 'rev-parse', 'HEAD^1'));
});

test('cleanup with force and discardBranch removes a dirty worktree and its unmerged branch, and leaves the integration branch', async () => {
  const { repo, cfg, start } = await setup();
  const mainBefore = sh(repo, 'rev-parse', 'main');
  const a = await start('1');
  commitFile(a.worktree, 'a.txt', 'a\n');
  writeFileSync(join(a.worktree, 'scratch.txt'), 'uncommitted');
  const r = await cleanupTicket({ repo, cfg, runId: RUN, ticket: '1', integrationBranch: 'main', keepBranch: false, force: true, discardBranch: true });
  assert.deepEqual([r.worktreeRemoved, r.branchDeleted], [true, true]);
  assert.ok(!existsSync(a.worktree));
  assert.equal(sh(repo, 'branch', '--list', 'inflow/run1/1'), '');
  assert.equal(sh(repo, 'rev-parse', 'main'), mainBefore);
});

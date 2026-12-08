import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeTicket } from '../src/merge.ts';
import { completeBead } from '../src/pr/complete.ts';
import { reconcile } from '../src/reconcile.ts';
import { commitFile, runInflow, sh, tmp } from './helpers.ts';
import { BEAD, BRANCH, pr, RUN, setup, statusText } from './pr-helpers.ts';

type Setup = Awaited<ReturnType<typeof setup>>;

/** A bead whose pull request is open on the worktree's commit and was reported ready. */
async function ready() {
  const s = await setup();
  sh(s.worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  s.writeRecord({ readyHead: s.head, knownHeads: [s.head] });
  show(s, pr(s.head));
  return { ...s, start: sh(s.repo, 'rev-parse', 'main') };
}

const show = (s: Setup, p: object, run: Parameters<typeof statusText>[0] = null) => s.script({ before: { status: statusText(run), prs: [p] } });
const merge = (s: Setup) => mergeTicket({ repo: s.repo, cfg: s.cfg, runId: RUN, ticket: BEAD, integrationBranch: 'main', pullRequest: true });
const remote = (s: Setup, ref = 'main') => sh(s.bare, 'rev-parse', ref);
const local = (s: Setup) => sh(s.repo, 'rev-parse', 'main');
const gate = (s: Setup, run: string) => {
  s.cfg.gates.lint!.run = run;
};

/** Someone else pushes a commit to main. */
function pushMain(s: Setup, file = 'theirs.txt', content = 'x\n') {
  const clone = tmp('inflow-other-');
  sh(clone, 'clone', '-q', s.bare, '.');
  const sha = commitFile(clone, file, content);
  sh(clone, 'push', '-q', 'origin', 'main');
  return sha;
}

/** A commit on main that is in the bare repository but on no branch yet, and the shell that moves main to it. */
function preparedMove(s: Setup) {
  const clone = tmp('inflow-other-');
  sh(clone, 'clone', '-q', s.bare, '.');
  const sha = commitFile(clone, 'during.txt', 'x\n');
  sh(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/prepared');
  return { sha, move: `git -C "${s.bare}" update-ref refs/heads/main ${sha}` };
}

function refusePushes(s: Setup) {
  // The tests switch hooks off through core.hooksPath, so the bare repository's hook needs its own receive-pack.
  mkdirSync(join(s.bare, 'hooks'), { recursive: true });
  const hook = join(s.bare, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "main is protected" >&2\nexit 1\n', { mode: 0o755 });
  sh(s.repo, 'config', 'remote.origin.receivepack', `GIT_CONFIG_VALUE_0="${join(s.bare, 'hooks')}" git-receive-pack`);
  return () => rmSync(hook);
}

async function rejects(s: Setup, kind: string, why = /./) {
  const before = [local(s), sh(s.worktree, 'rev-parse', 'HEAD')];
  await assert.rejects(merge(s), (e: any) => {
    assert.equal(e.kind, kind, e.message);
    return why.test(e.message);
  });
  assert.deepEqual([local(s), sh(s.worktree, 'rev-parse', 'HEAD')], before);
}

async function merged(s: Setup) {
  const r = await merge(s);
  if (r.status !== 'merged') assert.fail(JSON.stringify(r));
  assert.equal(remote(s), local(s));
  assert.equal(sh(s.repo, 'status', '--porcelain'), '');
  return r;
}

test('merges the pushed commit and pushes, from the CLI; again returns the same merge', async () => {
  const s = await ready();
  const args = ['git', 'merge', '--run-id', RUN, '--bead', BEAD, '--integration-branch', 'main', '--pull-request'];
  const r = runInflow(args, { cwd: s.repo }).json;
  assert.equal(r.status, 'merged');
  assert.equal(sh(s.repo, 'log', '-1', '--format=%H %P', 'main'), `${r.commit} ${s.start} ${s.head}`);
  assert.equal(remote(s), r.commit);
  show(s, pr(s.head, { state: 'MERGED' }));
  const later = pushMain(s);
  const again = runInflow(args, { cwd: s.repo }).json;
  assert.deepEqual([again.status, again.commit, again.tree, again.integrationHead], ['merged', r.commit, r.tree, s.start]);
  sh(s.repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  assert.equal((await merged(s)).commit, r.commit);
  assert.equal(remote(s), later);
});

test('a pull request that is closed, missing, elsewhere or never ready is pr_changed, with main left alone', async () => {
  const s = await ready();
  const theirs = pushMain(s);
  const changed = async (why: RegExp) => {
    const r = await merge(s);
    assert.ok(r.status === 'pr_changed' && why.test(r.reason), JSON.stringify(r));
    assert.deepEqual([local(s), remote(s)], [s.start, theirs]);
  };
  show(s, pr(s.head, { state: 'CLOSED' }));
  await changed(/closed/);
  show(s, pr('a'.repeat(40)));
  await changed(/was ready/);
  s.script({});
  await changed(/no pull request/);
  s.writeRecord({ knownHeads: [s.head] });
  await changed(/not reported/);
});

test('a head pushed before GitHub shows it, or while the gates run, is pr_changed', async () => {
  const s = await ready();
  gate(s, `printf '%s' '${JSON.stringify([pr('b'.repeat(40))])}' > "$(dirname "$(command -v gh)")/prs-before"`);
  let r = await merge(s);
  assert.equal(r.status, 'pr_changed');
  show(s, pr(s.head));
  s.push();
  r = await merge(s);
  assert.ok(r.status === 'pr_changed' && /on origin/.test(r.reason));
  assert.deepEqual([local(s), remote(s)], [s.start, s.start]);
});

test('a conflict is undone in the worktree and returned as pr_changed', async () => {
  const s = await ready();
  pushMain(s, 'page.txt', 'theirs\n');
  const r = await merge(s);
  assert.ok(r.status === 'pr_changed');
  assert.deepEqual(r.files, ['page.txt']);
  assert.equal(sh(s.worktree, 'rev-parse', 'HEAD'), s.head);
  assert.equal(sh(s.worktree, 'status', '--porcelain'), '');
});

test('work no-mistakes has not seen stops the merge', async () => {
  const s = await ready();
  writeFileSync(join(s.worktree, 'page.txt'), 'edited');
  await rejects(s, 'unseen_work', /uncommitted/);
  sh(s.worktree, 'checkout', '-q', 'page.txt');
  commitFile(s.worktree, 'mine.txt', 'x');
  await rejects(s, 'unseen_work', /never saw/);
  assert.equal(remote(s), s.start);
});

test('after others pushed, it fast-forwards and gates the combined content', async () => {
  const s = await ready();
  const theirs = pushMain(s);
  gate(s, 'test ! -f theirs.txt');
  assert.equal((await merge(s)).status, 'gate_failed');
  assert.deepEqual([local(s), remote(s)], [theirs, theirs]);
  const mergeHead = sh(s.worktree, 'rev-parse', 'HEAD');
  assert.equal(s.record().mergeHead, mergeHead);
  assert.ok(s.record().knownHeads.includes(mergeHead));
  gate(s, 'test -f theirs.txt && test -f page.txt');
  const r = await merged(s);
  assert.equal(sh(s.repo, 'log', '-1', '--format=%P', r.commit), `${theirs} ${mergeHead}`);
});

test('a merge of main that a dead call did not save is accepted, one edited by hand is not', async () => {
  const s = await ready();
  pushMain(s);
  sh(s.repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  sh(s.worktree, 'merge', '-q', '--no-ff', '--no-commit', 'main');
  writeFileSync(join(s.worktree, 'page.txt'), 'by hand');
  sh(s.worktree, 'commit', '-q', '-a', '-m', 'edited merge');
  await rejects(s, 'unseen_work');
  sh(s.worktree, 'reset', '-q', '--hard', s.head);
  sh(s.worktree, 'merge', '-q', '--no-ff', '--no-edit', 'main');
  await merged(s);
});

test('main moving on origin during the gates undoes the merge and tries again', async () => {
  const s = await ready();
  const { sha, move } = preparedMove(s);
  gate(s, `test -f during.txt || ${move}`);
  const r = await merged(s);
  assert.equal(r.integrationHead, sha);
  assert.equal(sh(s.repo, 'rev-list', '--count', '--first-parent', `${s.start}..main`), '2');
});

test('diverged branches stop the merge', async () => {
  const s = await ready();
  pushMain(s);
  commitFile(s.repo, 'ours.txt', 'x');
  await rejects(s, 'integration_diverged');
});

test('a refused push undoes the merge and says why', async () => {
  const s = await ready();
  const allow = refusePushes(s);
  await rejects(s, 'push_refused', /main is protected/);
  assert.equal(sh(s.repo, 'status', '--porcelain'), '');
  assert.equal(remote(s), s.start);
  allow();
  await merged(s);
});

/** The state a session leaves when it dies after the local merge: the merge, its lock, and a saved run without it. */
function crash(s: Awaited<ReturnType<typeof ready>>) {
  sh(s.repo, 'merge', '-q', '--no-ff', '-m', 'Merge bead', BRANCH);
  const lock = join(s.repo, '.claude', 'inflow-runs', RUN, 'merge.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), String(spawnSync('true').pid));
  saveState(s);
  return local(s);
}

function saveState(s: Awaited<ReturnType<typeof ready>>, enabled = true) {
  const state = { runId: RUN, integration: { root: s.repo, branch: 'main', startHead: s.start }, config: { pullRequests: { enabled } }, tickets: { [BEAD]: { status: 'merging' } } };
  writeFileSync(join(s.repo, '.claude', 'inflow-runs', RUN, 'state.json'), JSON.stringify(state));
}

for (const pushed of [false, true]) {
  test(`a crash ${pushed ? 'after' : 'before'} the push: resume accepts it and the merge is not made twice`, async () => {
    const s = await ready();
    const commit = crash(s);
    if (pushed) {
      sh(s.repo, 'push', '-q', 'origin', 'main');
      show(s, pr(s.head, { state: 'MERGED' }));
    }
    assert.deepEqual(reconcile(s.repo, s.cfg, RUN), { consistent: true, problems: [] });
    assert.equal((await merged(s)).commit, commit);
    saveState(s, false);
    assert.equal(reconcile(s.repo, s.cfg, RUN).problems.length, 1);
  });
}

test('a crash before the push, then main moved on origin: the merge is redone; resume refuses diverged branches', async () => {
  const s = await ready();
  const commit = crash(s);
  const theirs = pushMain(s);
  assert.match(reconcile(s.repo, s.cfg, RUN).problems.join(), /different commits/);
  const r = await merged(s);
  assert.notEqual(r.commit, commit);
  assert.equal(r.integrationHead, theirs);
});

test('a lock held by a live merge is respected', async () => {
  const s = await ready();
  const lock = join(s.repo, '.claude', 'inflow-runs', RUN, 'merge.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), String(process.pid));
  await rejects(s, 'merge_locked');
});

test('complete waits for origin, GitHub and no-mistakes, then cleans up; again is harmless', async () => {
  const s = await ready();
  saveState(s);
  const kept = `refs/inflow/${RUN}/${BEAD}/abc`;
  const others = [`refs/inflow/${RUN}/${BEAD}.1/abc`, 'refs/no-mistakes/abc'];
  for (const ref of [kept, ...others]) sh(s.repo, 'update-ref', ref, s.head);
  const complete = () => completeBead({ ...s.args, maxMs: 20, pollMs: 5 });
  const waits = async (why: RegExp) => {
    const r = await complete();
    assert.ok(r.status === 'waiting' && why.test(r.reason), JSON.stringify(r));
    assert.equal(sh(s.repo, 'rev-parse', kept), s.head);
    assert.equal(remote(s, BRANCH), s.head);
  };
  await waits(/not on origin/);
  await merged(s);
  await waits(/as open/);
  show(s, pr(s.head, { state: 'MERGED' }), { head: s.head, outcome: 'checks-passed' });
  await waits(/nm-1 has not ended/);

  show(s, pr(s.head, { state: 'MERGED' }), { head: s.head, status: 'completed', outcome: 'passed' });
  const r = runInflow(['pr', 'complete', '--run-id', RUN, '--bead', BEAD], { cwd: s.repo });
  assert.deepEqual(r.json, { ok: true, status: 'completed', branchKept: null, deletedRefs: [kept] });
  assert.equal(sh(s.bare, 'for-each-ref', `refs/heads/${BRANCH}`), '');
  for (const ref of others) assert.equal(sh(s.repo, 'rev-parse', ref), s.head);
  sh(s.repo, 'worktree', 'remove', '--force', s.worktree);
  assert.deepEqual(await complete(), { status: 'completed', branchKept: null, deletedRefs: [] });
  assert.equal(s.calls('gh').filter((c) => /DELETE/.test(c)).length, 1);
});

test('complete keeps a branch that gained commits after the merge', async () => {
  const s = await ready();
  saveState(s);
  await merged(s);
  show(s, pr(s.head, { state: 'MERGED' }));
  const late = s.push();
  const r = await completeBead({ ...s.args, maxMs: 0 });
  assert.ok(r.status === 'completed' && /not in the integration branch/.test(r.branchKept ?? ''));
  assert.equal(remote(s, BRANCH), late);
});

test('merge and complete leave FETCH_HEAD alone, because they can run at once in the same checkout', async () => {
  const s = await ready();
  saveState(s);
  const file = join(s.repo, '.git', 'FETCH_HEAD');
  writeFileSync(file, 'marker\n');
  const theirs = pushMain(s);
  assert.equal((await merged(s)).integrationHead, theirs);
  show(s, pr(s.head, { state: 'MERGED' }));
  assert.deepEqual(await completeBead({ ...s.args, maxMs: 0 }), { status: 'completed', branchKept: null, deletedRefs: [] });
  assert.equal(readFileSync(file, 'utf8'), 'marker\n');
});

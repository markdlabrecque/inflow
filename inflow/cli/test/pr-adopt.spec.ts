import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { adoptPushed } from '../src/pr/adopt.ts';
import { commitFile, runInflow, sh } from './helpers.ts';
import { BEAD, BRANCH, RUN, setup, statusText } from './pr-helpers.ts';

type Setup = Awaited<ReturnType<typeof setup>>;
const adopt = (s: Setup, endRun = false) => adoptPushed({ ...s.args, endRun, pollMs: 1 });
const headOf = (s: Setup) => sh(s.worktree, 'rev-parse', 'HEAD');
const keptRefs = (s: Setup) => sh(s.repo, 'for-each-ref', '--format=%(objectname)', 'refs/inflow/');

function refuses(s: Setup, why: RegExp, endRun = false) {
  const before = [headOf(s), sh(s.worktree, 'status', '--porcelain')];
  assert.throws(() => adopt(s, endRun), (e: any) => e.kind === 'unseen_work' && why.test(e.message));
  assert.deepEqual([headOf(s), sh(s.worktree, 'status', '--porcelain')], before);
  assert.equal(keptRefs(s), '');
  assert.deepEqual(s.calls().filter((c) => /sync|abort/.test(c)), []);
}

test('nothing pushed, or nothing new pushed, is current', async () => {
  const s = await setup();
  assert.deepEqual(adopt(s), { status: 'current', head: s.head, previousHead: s.head, pushedHead: null, keptRef: null });
  sh(s.worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  const ahead = commitFile(s.worktree, 'more.txt', 'x');
  writeFileSync(join(s.worktree, 'page.txt'), 'edited');
  assert.equal(adopt(s).status, 'current');
  assert.equal(headOf(s), ahead);
  assert.equal(readFileSync(join(s.worktree, 'page.txt'), 'utf8'), 'edited');
});

test('fast-forwards through axi sync, from the CLI', async () => {
  const s = await setup();
  const pushed = s.push();
  s.script({ onSync: `git fetch -q origin ${BRANCH} && git merge -q --ff-only FETCH_HEAD` });
  const r = runInflow(['pr', 'adopt', '--run-id', RUN, '--bead', BEAD], { cwd: s.repo });
  assert.deepEqual(r.json, { ok: true, status: 'fast_forwarded', head: pushed, previousHead: s.head, pushedHead: pushed, keptRef: null });
  assert.equal(sh(s.repo, 'rev-parse', BRANCH), pushed);
  assert.ok(s.record().knownHeads.includes(pushed));
});

test('fast-forwards itself when axi sync refuses', async () => {
  const s = await setup();
  const pushed = s.push();
  assert.equal(adopt(s).status, 'fast_forwarded');
  assert.equal(headOf(s), pushed);
});

test('after a rebase it moves the branch and keeps the old commit', async () => {
  const s = await setup();
  s.writeRecord({ knownHeads: [s.head] });
  const pushed = s.push({ rebase: true });
  const r = adopt(s);
  assert.deepEqual(r, { status: 'moved', head: pushed, previousHead: s.head, pushedHead: pushed, keptRef: `refs/inflow/${RUN}/${BEAD}/${s.head.slice(0, 12)}` });
  assert.equal(sh(s.repo, 'rev-parse', BRANCH), pushed);
  assert.equal(keptRefs(s), s.head);
  assert.equal(sh(s.worktree, 'status', '--porcelain'), '');
});

test('refuses a commit no-mistakes never saw, also before stopping a run', async () => {
  const s = await setup();
  s.writeRecord({ knownHeads: [s.head] });
  const pushed = s.push({ rebase: true });
  commitFile(s.worktree, 'mine.txt', 'x');
  s.script({ before: { status: statusText({ head: pushed }), prs: [] } });
  refuses(s, /never saw/);
  refuses(s, /never saw/, true);
});

test('refuses uncommitted changes and an unfinished merge', async () => {
  const s = await setup();
  s.push();
  writeFileSync(join(s.worktree, 'page.txt'), 'edited');
  refuses(s, /uncommitted changes/);
  sh(s.worktree, 'checkout', '-q', 'page.txt');
  commitFile(s.repo, 'other.txt', 'x');
  sh(s.worktree, 'merge', '-q', '--no-commit', '--no-ff', 'main');
  refuses(s, /unfinished merge/);
});

test('refuses to overwrite untracked files, ignored ones included', async () => {
  const s = await setup();
  s.push({ file: 'dir/new.txt' });
  writeFileSync(join(s.worktree, 'dir'), 'mine');
  refuses(s, /untracked/);
  sh(s.worktree, 'clean', '-fdq');
  sh(s.repo, 'config', 'core.excludesFile', join(s.dir, 'excludes'));
  s.push({ file: 'plain.txt' });
  writeFileSync(join(s.worktree, 'plain.txt'), 'mine');
  writeFileSync(join(s.dir, 'excludes'), 'plain.txt\n');
  refuses(s, /untracked/);
  assert.equal(readFileSync(join(s.worktree, 'plain.txt'), 'utf8'), 'mine');
});

test('--end-run stops the run and recovers its branch before adopting', async () => {
  const s = await setup();
  s.writeRecord({ knownHeads: [s.head] });
  const pushed = s.push({ rebase: true });
  s.script({
    before: { status: statusText({ head: pushed }), prs: [] },
    after: [{ status: statusText({ head: pushed }), prs: [] }, { status: statusText({ status: 'cancelled', head: pushed, outcome: 'cancelled', extra: 'next: recover_custody' }), prs: [] }],
  });
  assert.equal(adopt(s, true).status, 'moved');
  assert.equal(headOf(s), pushed);
  assert.deepEqual(s.calls().filter((c) => !/status/.test(c)), ['axi abort --run nm-1', 'axi sync --recover', 'axi sync']);
});

test('--end-run keeps recovered commits the pull request does not have yet, and so do later calls', async () => {
  const s = await setup();
  const { submitted, rebased } = s.unpushedRun();
  const r = adopt(s, true);
  assert.deepEqual(r, { status: 'moved', head: rebased, previousHead: submitted, pushedHead: s.head, keptRef: `refs/inflow/${RUN}/${BEAD}/${submitted.slice(0, 12)}` });
  s.script({});
  assert.equal(adopt(s).status, 'current');
  assert.equal(headOf(s), rebased);
  const next = commitFile(s.worktree, 'next.txt', 'x');
  assert.equal(adopt(s).status, 'current');
  assert.equal(headOf(s), next);
});

test('a second recovery still replaces the old pull request head', async () => {
  const s = await setup();
  s.unpushedRun();
  adopt(s, true);
  const { rebased } = s.unpushedRun({ from: s.head });
  assert.equal(adopt(s, true).head, rebased);
  assert.equal(adopt(s).status, 'current');
  assert.equal(headOf(s), rebased);
});

test('after a recovery, a head the worktree never had is still adopted, or refused when that loses a commit', async () => {
  const s = await setup();
  const { rebased } = s.unpushedRun();
  adopt(s, true);
  const pushed = s.push({ rebase: true, file: 'later.txt' });
  assert.equal(adopt(s).status, 'moved');
  assert.equal(headOf(s), pushed);
  sh(s.worktree, 'reset', '-q', '--hard', rebased);
  const mine = commitFile(s.worktree, 'mine.txt', 'x');
  assert.throws(() => adopt(s), (e: any) => e.kind === 'unseen_work' && /never saw/.test(e.message));
  assert.equal(headOf(s), mine);
});

test('a recovery that leaves out a commit no-mistakes never saw is undone', async () => {
  const s = await setup();
  const { latest, rebased } = s.unpushedRun({ unseen: true });
  assert.equal(adopt(s, true).status, 'current');
  assert.equal(headOf(s), latest);
  assert.ok(keptRefs(s).includes(rebased));
});

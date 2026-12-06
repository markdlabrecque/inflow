import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitFile, fakeTracker, makeRepo, runInflow, sh } from './helpers.ts';

const issues = {
  'group/app#1': { title: 'First', description: 'Do the first thing.', comments: [{ author: 'sam', createdAt: '2026-12-01', body: 'Please hurry.' }] },
  'group/app#2': { title: 'Second', description: 'Blocked by: #1' },
};

test('inflow check reports a valid file and gitignore status', () => {
  const repo = makeRepo();
  const r = runInflow(['check'], { cwd: repo });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.warnings, []);
});

test('inflow check fails on an invalid file', () => {
  const repo = makeRepo();
  const file = join(repo, '.claude/inflow.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('next: verify', 'next: nowhere'));
  const r = runInflow(['check'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.ok(r.json.errors.some((e: { path: string }) => e.path === 'stages.implement.next'));
});

test('inflow preflight passes and shows the graph', () => {
  const repo = makeRepo();
  const env = { INFLOW_FAKE_TRACKER: fakeTracker({ issues }) };
  const r = runInflow(['preflight', '--tickets', '2,1'], { cwd: repo, env });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.integration.branch, 'main');
  assert.deepEqual(r.json.graph.ready, ['group/app#1']);
});

test('inflow preflight lists every problem', () => {
  const repo = makeRepo();
  writeFileSync(join(repo, 'shared.txt'), 'dirty\n');
  const env = { INFLOW_FAKE_TRACKER: fakeTracker({ issues, labels: ['inflow::done'] }) };
  const r = runInflow(['preflight', '--tickets', '2'], { cwd: repo, env });
  assert.equal(r.code, 1);
  const text = r.json.problems.join('\n');
  assert.match(text, /uncommitted changes/);
  assert.match(text, /"inflow::in-progress" does not exist/);
  assert.match(text, /blocked by group\/app#1, which is open and not in the batch/);
});

test('fetch, label, start, gate, merge and cleanup through the CLI', () => {
  const repo = makeRepo();
  const trackerFile = fakeTracker({ issues });
  const env = { INFLOW_FAKE_TRACKER: trackerFile };
  const inflow = (...args: string[]) => {
    const r = runInflow(args, { cwd: repo, env });
    assert.equal(r.code, 0, `inflow ${args.join(' ')}: ${r.stdout}`);
    return r.json;
  };
  const fetched = inflow('tracker', 'fetch', '--run-id', 'r1', '--ticket', '#1');
  assert.match(readFileSync(fetched.markdown, 'utf8'), /### sam, 2026-12-01\n\nPlease hurry\./);
  assert.deepEqual(inflow('tracker', 'label', '--ticket', '1', '--event', 'start').add, ['inflow::in-progress']);
  const started = inflow('git', 'start', '--run-id', 'r1', '--ticket', '1', '--integration-branch', 'main');
  commitFile(started.worktree, 'one.txt', '1\n');
  assert.equal(inflow('git', 'gate', '--run-id', 'r1', '--ticket', '1', '--gates', 'test,lint').status, 'pass');
  const merged = inflow('git', 'merge', '--run-id', 'r1', '--ticket', '1', '--integration-branch', 'main');
  assert.equal(merged.status, 'merged');
  assert.equal(merged.gates.every((g: { reused: boolean }) => g.reused), true);
  assert.equal(sh(repo, 'log', '-1', '--format=%s'), 'Merge #1: First');
  inflow('tracker', 'label', '--ticket', '1', '--event', 'merged');
  assert.deepEqual(JSON.parse(readFileSync(trackerFile, 'utf8')).issues['group/app#1'].labels, ['inflow::done']);
  const cleaned = inflow('git', 'cleanup', '--run-id', 'r1', '--ticket', '1', '--integration-branch', 'main');
  assert.equal(cleaned.branchDeleted, true);
});

test('errors come back as JSON with exit code 1', () => {
  const repo = makeRepo();
  const r = runInflow(['git', 'merge', '--run-id', 'r1'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.error.kind, 'bad_argument');
  const bad = runInflow(['tracker', 'label', '--ticket', 'abc', '--event', 'start'], { cwd: repo, env: { INFLOW_FAKE_TRACKER: fakeTracker() } });
  assert.equal(bad.json.error.kind, 'bad_argument');
});

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitFile, fakeTracker, makeRepo, runInflow, sh, writeBeadJson } from './helpers.ts';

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

test('make preflight refuses with a clear message when inflow has no data folder for bd', () => {
  const repo = makeRepo();
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: '' };
  const r = runInflow(['make', 'preflight'], { cwd: repo, env });
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.next, 'install_bd');
  assert.match(r.json.problems.join('\n'), /could not install its copy of bd, so nothing was started: CLAUDE_PLUGIN_DATA is not set/);
});

test('label, start, gate, merge and cleanup through the CLI', () => {
  const repo = makeRepo();
  const trackerFile = fakeTracker({ issues });
  const env = { INFLOW_FAKE_TRACKER: trackerFile };
  const inflow = (...args: string[]) => {
    const r = runInflow(args, { cwd: repo, env });
    assert.equal(r.code, 0, `inflow ${args.join(' ')}: ${r.stdout}`);
    return r.json;
  };
  writeBeadJson(repo, 'r1', 'app-1', 'First');
  assert.deepEqual(inflow('tracker', 'label', '--ticket', 'group/app#1', '--event', 'start').add, ['inflow::in-progress']);
  const started = inflow('git', 'start', '--run-id', 'r1', '--bead', 'app-1', '--integration-branch', 'main');
  commitFile(started.worktree, 'one.txt', '1\n');
  assert.equal(inflow('git', 'gate', '--run-id', 'r1', '--bead', 'app-1', '--gates', 'test,lint').status, 'pass');
  const merged = inflow('git', 'merge', '--run-id', 'r1', '--bead', 'app-1', '--integration-branch', 'main');
  assert.equal(merged.status, 'merged');
  assert.equal(merged.gates.every((g: { reused: boolean }) => g.reused), true);
  assert.equal(sh(repo, 'log', '-1', '--format=%s'), 'Merge app-1: First');
  inflow('tracker', 'label', '--ticket', 'group/app#1', '--event', 'merged');
  assert.deepEqual(JSON.parse(readFileSync(trackerFile, 'utf8')).issues['group/app#1'].labels, ['inflow::done']);
  const cleaned = inflow('git', 'cleanup', '--run-id', 'r1', '--bead', 'app-1', '--integration-branch', 'main');
  assert.equal(cleaned.branchDeleted, true);
});

test('errors come back as JSON with exit code 1', () => {
  const repo = makeRepo();
  const r = runInflow(['git', 'merge', '--run-id', 'r1'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.error.kind, 'bad_argument');
  const bad = runInflow(['tracker', 'label', '--ticket', 'not a ref', '--event', 'start'], { cwd: repo, env: { INFLOW_FAKE_TRACKER: fakeTracker() } });
  assert.equal(bad.json.error.kind, 'bad_argument');
});

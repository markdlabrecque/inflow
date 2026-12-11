import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../src/config.ts';
import { applyLabelEvent } from '../src/labels.ts';
import { FakeTracker } from '../src/tracker/fake.ts';
import { fakeTracker, INFLOW_YAML } from './helpers.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

const cfg = validateConfig(parse(INFLOW_YAML), TEST_BASE).config!;
const ref = { project: 'group/app', iid: 1 };

test('label events add and remove the configured labels', () => {
  const file = fakeTracker({ issues: { 'group/app#1': { title: 'a', labels: ['bug'] } } });
  const t = new FakeTracker(file);
  assert.equal(applyLabelEvent(t, cfg, ref, 'start').ok, true);
  assert.deepEqual(t.getIssue(ref).labels, ['bug', 'inflow::in-progress']);
  assert.equal(applyLabelEvent(t, cfg, ref, 'merged').ok, true);
  assert.deepEqual(t.getIssue(ref).labels, ['bug', 'inflow::done']);
});

test('dropping removes in-progress only', () => {
  const t = new FakeTracker(fakeTracker({ issues: { 'group/app#1': { title: 'a', labels: ['inflow::in-progress'] } } }));
  applyLabelEvent(t, cfg, ref, 'dropped');
  assert.deepEqual(t.getIssue(ref).labels, []);
});

test('label writes retry three times', () => {
  const file = fakeTracker({ issues: { 'group/app#1': { title: 'a' } }, failLabelWrites: 2 });
  const ok = applyLabelEvent(new FakeTracker(file), cfg, ref, 'start');
  assert.deepEqual([ok.ok, ok.attempts], [true, 3]);

  const file2 = fakeTracker({ issues: { 'group/app#1': { title: 'a' } }, failLabelWrites: 3 });
  const failed = applyLabelEvent(new FakeTracker(file2), cfg, ref, 'start');
  assert.deepEqual([failed.ok, failed.attempts], [false, 3]);
  assert.match(failed.error!, /simulated/);
  assert.equal(JSON.parse(readFileSync(file2, 'utf8')).labelLog, undefined);
});

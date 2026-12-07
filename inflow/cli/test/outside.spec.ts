import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bdPath } from '../src/bd/install.ts';
import { diffSnapshots, toRecord, withOutsideCheck, type Snapshot } from '../src/make/outside.ts';
import { markActive } from '../src/run-marker.ts';
import { sh, tmp } from './helpers.ts';

const base = { id: 'a', title: 'A', status: 'open', labels: ['x', 'y'], metadata: { k: 1, z: { p: 1, q: 2 } }, dependencies: [{ type: 'blocks', depends_on_id: 'b' }, { type: 'related', depends_on_id: 'c' }], created_at: 't1', dependency_count: 2 };
const snap = (...beads: any[]): Snapshot => Object.fromEntries(beads.map((b) => [b.id, toRecord(b)]));

test('no difference, and reordered labels, dependencies and metadata keys, report nothing', () => {
  const reordered = { ...base, labels: ['y', 'x'], metadata: { z: { q: 2, p: 1 }, k: 1 }, dependencies: [...base.dependencies].reverse(), updated_at: 't2', dependency_count: 9 };
  assert.deepEqual(diffSnapshots(snap(base), snap(reordered)), []);
});

test('added, deleted and changed beads are reported with the changed fields', () => {
  const before = snap(base, { id: 'gone', title: 'G' });
  const after = snap({ ...base, title: 'A2', notes: 'n', labels: ['x'], metadata: { k: 2 }, dependencies: [] }, { id: 'new', title: 'N' });
  assert.deepEqual(diffSnapshots(before, after), [
    { id: 'a', change: 'changed', fields: ['title', 'notes', 'labels', 'metadata', 'dependencies'] },
    { id: 'gone', change: 'deleted', fields: [] },
    { id: 'new', change: 'added', fields: [] },
  ]);
});

test('ignored beads are never reported', () => {
  const after = snap({ ...base, status: 'closed' }, { id: 'new', title: 'N' });
  assert.deepEqual(diffSnapshots(snap(base), after, ['a']), [{ id: 'new', change: 'added', fields: [] }]);
});

// withOutsideCheck against a stub of the plugin's copy: its `list` prints beads.json, or fails while a file named `fail` exists.
function stub() {
  const data = tmp('inflow-out-data-');
  const repo = tmp('inflow-out-repo-');
  sh(repo, 'init', '-q');
  const bin = bdPath(data);
  mkdirSync(join(bin, '..'), { recursive: true });
  const dir = tmp('inflow-out-state-');
  writeFileSync(bin, `#!/bin/sh\n[ -e "${dir}/fail" ] && { echo locked >&2; exit 1; }\ncat "${dir}/beads.json"\n`);
  chmodSync(bin, 0o755);
  process.env.CLAUDE_PLUGIN_DATA = data;
  markActive(repo, { runId: 'r1', root: repo, epic: 'e', at: '' });
  const beads: Record<string, any> = { 'app-1': { id: 'app-1', title: 'one', status: 'open' }, 'app-2': { id: 'app-2', title: 'two', status: 'open' }, 'app-9': { id: 'app-9', title: 'nine', status: 'open' } };
  const put = () => writeFileSync(join(dir, 'beads.json'), JSON.stringify(Object.values(beads)));
  put();
  return {
    repo,
    outside: (title: string) => { beads['app-9'].title = title; put(); },
    claim: (id: string) => () => { beads[id].status = 'in_progress'; put(); },
    fail: (on: boolean) => (on ? writeFileSync(join(dir, 'fail'), '') : rmSync(join(dir, 'fail'), { force: true })),
  };
}
const ids = (r: { changedOutside: { id: string }[] }) => r.changedOutside.map((c) => c.id);

test('withOutsideCheck: the run\'s own write is never reported; an outside change once', () => {
  const s = stub();
  assert.deepEqual(ids(withOutsideCheck(s.repo, ['app-1'], s.claim('app-1'))), []);
  s.outside('changed');
  assert.deepEqual(ids(withOutsideCheck(s.repo, ['app-2'], s.claim('app-2'))), ['app-9']);
  assert.deepEqual(ids(withOutsideCheck(s.repo, ['app-2'], () => {})), []);
});

test('withOutsideCheck: a failed snapshot before the write does not make the next check report the run\'s own write', () => {
  const s = stub();
  withOutsideCheck(s.repo, ['app-1'], () => {});
  s.outside('changed');
  s.fail(true);
  const r1 = withOutsideCheck(s.repo, ['app-1'], () => { s.fail(false); s.claim('app-1')(); });
  assert.ok(r1.outsideCheckError);
  const r2 = withOutsideCheck(s.repo, ['app-2'], s.claim('app-2'));
  assert.equal(r2.outsideCheckError, undefined);
  assert.deepEqual(ids(r2), ['app-9']);
  assert.deepEqual(ids(withOutsideCheck(s.repo, ['app-2'], () => {})), []);
});

test('withOutsideCheck: a failed snapshot after the write reports an outside change once and not the run\'s own write', () => {
  const s = stub();
  withOutsideCheck(s.repo, ['app-1'], () => {});
  s.outside('changed');
  const r1 = withOutsideCheck(s.repo, ['app-1'], () => { s.claim('app-1')(); s.fail(true); });
  assert.ok(r1.outsideCheckError);
  assert.deepEqual(ids(r1), ['app-9']);
  s.fail(false);
  const r2 = withOutsideCheck(s.repo, ['app-2'], s.claim('app-2'));
  assert.equal(r2.outsideCheckError, undefined);
  assert.deepEqual(ids(r2), []);
});

test('withOutsideCheck: fn throwing with the refresh failing leaves the run\'s own write unreported', () => {
  const s = stub();
  withOutsideCheck(s.repo, ['app-1'], () => {});
  s.outside('changed');
  assert.throws(() => withOutsideCheck(s.repo, ['app-1'], () => { s.claim('app-1')(); s.fail(true); throw new Error('boom'); }), /boom/);
  s.fail(false);
  assert.deepEqual(ids(withOutsideCheck(s.repo, ['app-2'], s.claim('app-2'))), ['app-9']);
});

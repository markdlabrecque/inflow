import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffSnapshots, toRecord, type Snapshot } from '../src/make/outside.ts';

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

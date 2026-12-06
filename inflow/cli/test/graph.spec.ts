import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph } from '../src/graph.ts';
import { FakeTracker } from '../src/tracker/fake.ts';
import { fakeTracker } from './helpers.ts';

const issue = (title: string, description = '', state: 'open' | 'closed' = 'open') => ({ title, description, state });

function tracker(issues: Record<string, ReturnType<typeof issue>>, blockedBy: Record<string, string[]> = {}) {
  return new FakeTracker(fakeTracker({ issues, blockedBy }));
}

test('dependencies from description, native links and --after', () => {
  const t = tracker(
    {
      'group/app#1': issue('one'),
      'group/app#2': issue('two', 'Blocked by: #1'),
      'group/app#3': issue('three'),
      'group/app#4': issue('four'),
    },
    { 'group/app#3': ['group/app#2'] },
  );
  const g = buildGraph(t, { tickets: ['#1', '2', '3', '4'], after: ['4:1'] });
  assert.equal(g.ok, true, JSON.stringify(g.problems));
  assert.deepEqual(g.ready, ['group/app#1']);
  const deps = Object.fromEntries(g.tickets.map((x) => [x.ref, x.dependsOn.map((d) => `${d.ref}:${d.sources.join('+')}`)]));
  assert.deepEqual(deps, { '#1': [], '#2': ['#1:description'], '#3': ['#2:native'], '#4': ['#1:after'] });
});

test('a closed dependency outside the batch is satisfied', () => {
  const t = tracker({ 'group/app#1': issue('done', '', 'closed'), 'group/app#2': issue('two', 'Blocked by: #1') });
  const g = buildGraph(t, { tickets: ['2'] });
  assert.equal(g.ok, true);
  assert.deepEqual(g.satisfied, [{ ticket: 'group/app#2', dependency: 'group/app#1' }]);
  assert.deepEqual(g.ready, ['group/app#2']);
});

test('an open dependency outside the batch is a problem unless ignored', () => {
  const t = tracker({ 'group/app#1': issue('open'), 'group/app#2': issue('two', 'Blocked by: #1') });
  const g = buildGraph(t, { tickets: ['2'] });
  assert.deepEqual(g.problems, [{ kind: 'external_open', ticket: 'group/app#2', dependency: 'group/app#1' }]);
  const ignored = buildGraph(t, { tickets: ['2'], ignoreEdges: ['2:1'] });
  assert.equal(ignored.ok, true);
});

test('cycles are reported with their path', () => {
  const t = tracker({
    'group/app#1': issue('a', 'Blocked by: #3'),
    'group/app#2': issue('b', 'Blocked by: #1'),
    'group/app#3': issue('c', 'Blocked by: #2'),
  });
  const g = buildGraph(t, { tickets: ['1', '2', '3'] });
  const cycle = g.problems.find((p) => p.kind === 'cycle');
  assert.ok(cycle && cycle.kind === 'cycle');
  assert.equal(cycle.cycle.length, 4);
  assert.equal(cycle.cycle[0], cycle.cycle[3]);
});

test('closed, missing and foreign tickets in the batch are problems', () => {
  const t = tracker({ 'group/app#1': issue('closed', '', 'closed') });
  const g = buildGraph(t, { tickets: ['1', '9', 'other/lib#2', 'nonsense'] });
  assert.deepEqual(
    g.problems.map((p) => p.kind).sort(),
    ['bad_reference', 'not_origin_project', 'ticket_closed', 'ticket_not_found'],
  );
});

test('--after must stay inside the batch, and self-references are ignored', () => {
  const t = tracker({ 'group/app#1': issue('a', 'Blocked by: #1'), 'group/app#2': issue('b') });
  const g = buildGraph(t, { tickets: ['1', '2'], after: ['2:7'] });
  assert.deepEqual(g.problems, [{ kind: 'after_outside_batch', edge: '2:7' }]);
  assert.ok(g.warnings.some((w) => w.includes('lists itself')));
});

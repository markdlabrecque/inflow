// The board's groups: status to group, ordering, the progress line and shortening. Unit tier, no engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import { boardGroups, groupOf, progressLine, shorten } from '../hooks/core/groups.ts';
import { newTicket, type RunState, type TicketStatus } from '../hooks/core/state.ts';

const YAML = `version: 1
defaults: { model: sonnet, max_parallel: 1 }
gates: { test: "true" }
start: implement
stages:
  implement:
    mission: Implement {{bead.id}}.
    max_visits: 6
    next: verify
  verify:
    gates: [test]
    outcomes: { pass: merge, fail: implement }
    max_visits: 6
merge: { on_gate_fail: implement }
`;

function run(ids: string[]): RunState {
  const config = validateConfig(parse(YAML)).config!;
  assert.ok(config);
  const tickets: RunState['tickets'] = {};
  for (const id of ids) tickets[id] = newTicket({ iid: id, ref: id, title: id, url: '', dependsOn: [], model: { current: 'haiku', fails: 0, stepUps: [] } });
  return {
    version: 1, runId: 'r1', status: 'running',
    integration: { root: '/repo', branch: 'main', startHead: 'a', lastMergeHead: null },
    config, order: ids, tickets, mergeQueue: [], reports: {}, abandonedAgents: [], createdAt: 0, completedAt: null,
  };
}

test('every status is in exactly one group', () => {
  const all: Record<TicketStatus, string> = {
    active: 'progress', merging: 'progress', escalated: 'progress', blocked: 'progress',
    waiting: 'queued', merged: 'completed', dropped: 'completed',
  };
  for (const [status, group] of Object.entries(all)) assert.equal(groupOf(status as TicketStatus), group, status);
  assert.equal(Object.keys(all).length, 7);
});

test('groups keep run order, with beads that need a decision first in progress', () => {
  const s = run(['a', 'b', 'c', 'd', 'e', 'f']);
  s.tickets.a!.status = 'active';
  s.tickets.b!.status = 'escalated';
  s.tickets.c!.status = 'merging';
  s.tickets.d!.status = 'blocked';
  s.tickets.e!.status = 'merged';
  const g = boardGroups(s);
  assert.deepEqual(g.progress.map((t) => t.iid), ['b', 'd', 'a', 'c']);
  assert.deepEqual(g.queued.map((t) => t.iid), ['f']);
  assert.deepEqual(g.completed.map((t) => t.iid), ['e']);
});

test('progressLine gives stage, attempt and model', () => {
  const s = run(['a']);
  const t = s.tickets.a!;
  t.status = 'active';
  assert.equal(progressLine(s, t), 'starting · attempt 1 · haiku');
  t.stage = 'implement';
  t.visits = { implement: 2 };
  assert.equal(progressLine(s, t), 'implement · attempt 2 · haiku');
  t.stage = 'verify';
  t.visits = { implement: 2, verify: 1 };
  assert.equal(progressLine(s, t), 'verify · attempt 1 · haiku');
  t.stage = 'resolve_conflicts';
  assert.equal(progressLine(s, t), 'resolve_conflicts · attempt 2 · sonnet');
  t.status = 'escalated';
  t.stage = null;
  t.escalation = { reason: 'x', stage: 'implement', at: 0 };
  assert.equal(progressLine(s, t), 'implement · attempt 2 · haiku');
  s.config.defaults.model = 'inherit' as never;
  t.model = null;
  assert.equal(progressLine(s, t), 'implement · attempt 2 · session model');
});

test('shorten cuts with an ellipsis', () => {
  assert.equal(shorten('hello', 10), 'hello');
  assert.equal(shorten('hello world', 6), 'hello…');
  assert.equal(shorten('hello', 5), 'hello');
  assert.equal(shorten('hello', 1), '…');
  assert.equal(shorten('hello', 0), '');
  assert.equal(shorten('one\ntwo\n\n  three', 40), 'one two three');
});

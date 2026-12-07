// The board's groups: status to group, the board row and shortening. Unit tier, no engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import { boardRow, groupOf, shorten } from '../hooks/core/groups.ts';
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

test('boardRow aligns the titles for all three states', () => {
  assert.equal(boardRow('progress', 'a-1', 'Title', 80), 'in progress  a-1 Title');
  assert.equal(boardRow('queued', 'a-2', 'Title', 80), 'queued       a-2 Title');
  assert.equal(boardRow('completed', 'a-3', 'Title', 80), 'completed    a-3 Title');
});

test('boardRow cuts a long title, collapses a newline, and never passes the width', () => {
  assert.equal(boardRow('queued', 'a-1', 'A very long title indeed', 30), 'queued       a-1 A very long…');
  assert.equal(boardRow('queued', 'a-1', 'one\ntwo', 80), 'queued       a-1 one two');
  for (const w of [40, 13, 5]) for (const g of ['progress', 'queued', 'completed'] as const) {
    assert.ok(boardRow(g, 'a-1', 'A very long title\nindeed', w).length <= w, `${g} at ${w}`);
  }
  assert.equal(boardRow('queued', 'a-1', 'x', 13), 'queued       ');
  assert.equal(boardRow('progress', 'a-1', 'x', 5), 'in pr');
});

test('shorten cuts with an ellipsis', () => {
  assert.equal(shorten('hello', 10), 'hello');
  assert.equal(shorten('hello world', 6), 'hello…');
  assert.equal(shorten('hello', 5), 'hello');
  assert.equal(shorten('hello', 1), '…');
  assert.equal(shorten('hello', 0), '');
  assert.equal(shorten('one\ntwo\n\n  three', 40), 'one two three');
});

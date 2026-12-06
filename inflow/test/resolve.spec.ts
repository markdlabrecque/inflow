import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import * as m from '../hooks/core/machine.ts';
import { newTicket, type RunState } from '../hooks/core/state.ts';

const YAML = `version: 1
defaults: { max_parallel: 3 }
tracker: { labels: { in_progress: ip, done: done } }
gates: { test: "true" }
start: implement
stages:
  implement:
    mission: Implement.
    next: review
    max_visits: 1
  review:
    mission: Review.
    outcomes: { approve: merge, changes: implement }
merge: { on_gate_fail: implement }
`;

function run(deps: Record<string, string[]>): RunState {
  const config = validateConfig(parse(YAML)).config!;
  return {
    version: 1,
    runId: 'r1',
    status: 'running',
    integration: { root: '/repo', branch: 'main', startHead: 'aaa', lastMergeHead: null },
    config,
    order: Object.keys(deps),
    tickets: Object.fromEntries(Object.entries(deps).map(([iid, d]) => [iid, newTicket({ iid, ref: `#${iid}`, title: `T${iid}`, url: '', dependsOn: d })])),
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: 0,
    completedAt: null,
  };
}

/** Start ticket 1, spawn its implement agent and have it escalate. */
function escalated(deps: Record<string, string[]> = { '1': [] }) {
  const s = run(deps);
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'started' }, 0);
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.recordReport(s, 'a1', { outcome: 'escalate', summary: 'stuck', file: '/h.md' });
  m.onAgentFinished(s, 'a1', 1);
  assert.equal(s.tickets['1']!.status, 'escalated');
  return s;
}

test('retry re-enters the escalated stage past max_visits, with guidance once', () => {
  const s = escalated();
  const out = m.resolve(s, '1', { kind: 'retry', guidance: 'use subtraction' }, 2, 'main');
  assert.ok(out.ok, out.message);
  const t = s.tickets['1']!;
  assert.equal(t.status, 'active');
  assert.equal(t.stage, 'implement');
  assert.equal(t.visits.implement, 2, 'a person grants a visit past max_visits');
  assert.equal(t.guidance, 'use subtraction');
  assert.deepEqual(t.resolution, { by: 'main', decision: 'retry', at: 2 });
  assert.equal(m.schedule(s, 2)[0]?.kind, 'agent');
});

test('the first decision wins; later ones say who resolved it', () => {
  const s = escalated();
  assert.ok(m.resolve(s, '1', { kind: 'goto', stage: 'review' }, 2, 'command').ok);
  const late = m.resolve(s, '1', { kind: 'retry' }, 3, 'main');
  assert.equal(late.ok, false);
  assert.match(late.message, /already resolved by a \/inflow command \(goto\)/);
  assert.equal(s.tickets['1']!.stage, 'review');
});

test('goto checks the stage; block parks the ticket and keeps the run open', () => {
  const s = escalated();
  assert.match(m.resolve(s, '1', { kind: 'goto', stage: 'nope' }, 2, 'main').message, /not a stage/);
  assert.equal(s.tickets['1']!.status, 'escalated');
  assert.ok(m.resolve(s, '1', { kind: 'block', reason: 'needs product input' }, 2, 'main').ok);
  assert.equal(s.tickets['1']!.status, 'blocked');
  m.schedule(s, 2);
  assert.equal(s.status, 'running');
  assert.ok(m.resolve(s, '1', { kind: 'goto', stage: 'merge' }, 3, 'pane').ok, 'a blocked ticket can be resolved');
  assert.equal(s.tickets['1']!.status, 'merging');
});

test('ask_user leaves the ticket escalated', () => {
  const s = escalated();
  assert.ok(m.resolve(s, '1', { kind: 'ask_user' }, 2, 'main').ok);
  assert.equal(s.tickets['1']!.status, 'escalated');
  assert.ok(m.resolve(s, '1', { kind: 'retry' }, 3, 'command').ok);
});

test('retry after a setup failure starts the ticket over', () => {
  const s = run({ '1': [] });
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'setup_failed', setupLog: '/l' }, 0);
  assert.ok(m.resolve(s, '1', { kind: 'retry' }, 1, 'main').ok);
  assert.equal(s.tickets['1']!.status, 'waiting');
  assert.deepEqual(m.schedule(s, 1).map((a) => a.kind), ['start']);
});

test('drop refuses with dependents unless told to drop or detach them', () => {
  const s = escalated({ '1': [], '2': ['1'], '3': ['2'] });
  const refused = m.resolve(s, '1', { kind: 'drop' }, 2, 'main');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /#2, #3 depend on #1/);
  assert.equal(s.tickets['1']!.status, 'escalated');

  assert.ok(m.drop(s, '1', { dependents: 'drop', reason: 'out of scope' }, 2, 'command').ok);
  for (const iid of ['1', '2', '3']) assert.equal(s.tickets[iid]!.status, 'dropped');
  const actions = m.schedule(s, 2);
  assert.deepEqual(
    actions.map((a) => (a.kind === 'drop' ? `drop:${a.iid}:${a.started}` : a.kind)),
    ['drop:1:true', 'drop:2:false', 'drop:3:false'],
  );
  assert.equal(s.status, 'running', 'cleanup must finish before the run completes');
  for (const iid of ['1', '2', '3']) m.onDropped(s, iid, [], 3);
  m.schedule(s, 3);
  assert.equal(s.status, 'complete');
});

test('detach removes the edge so dependents continue', () => {
  const s = escalated({ '1': [], '2': ['1'] });
  assert.ok(m.drop(s, '1', { dependents: 'detach', reason: 'x' }, 2, 'main').ok);
  assert.deepEqual(s.tickets['2']!.dependsOn, []);
  assert.deepEqual(m.schedule(s, 2).map((a) => a.kind).sort(), ['drop', 'start']);
});

test('dropping a ticket with a running agent stops that agent; finished agents are not stopped', () => {
  const s = run({ '1': [], '2': [] });
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'started' }, 0);
  m.onStarted(s, '2', { status: 'started' }, 0);
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.onAgentSpawned(s, '2', 'a2');
  m.recordReport(s, 'a2', { outcome: 'done', summary: 'ok', file: '/h.md' });
  m.onAgentFinished(s, 'a2', 1);
  assert.ok(m.drop(s, '1', { reason: 'x' }, 1, 'main').ok);
  const stops = m.schedule(s, 1).filter((a) => a.kind === 'stop');
  assert.deepEqual(stops, [{ kind: 'stop', agentId: 'a1' }]);
});

test('a timeout escalates and queues the agent to be stopped', () => {
  const s = run({ '1': [] });
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'started' }, 0);
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.onTimeout(s, '1', 'a1', 5);
  assert.deepEqual(m.schedule(s, 5), [{ kind: 'stop', agentId: 'a1' }]);
});

test('a ticket that is merging cannot be dropped', () => {
  const s = run({ '1': [] });
  m.goTo(s, s.tickets['1']!, 'merge', 0, 'agent');
  m.schedule(s, 0);
  assert.match(m.drop(s, '1', { reason: 'x' }, 0, 'main').message, /merging right now/);
});

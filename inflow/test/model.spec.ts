// Implementer model routing: which model each stage runs on for a bead, and the step-up after failed
// attempts. Unit tier: the pure state machine, no engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import * as m from '../hooks/core/machine.ts';
import { newTicket, type ModelState, type RunState } from '../hooks/core/state.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

const YAML = (implementModel = '', defaultsModel = 'sonnet') => `version: 1
defaults: { model: ${defaultsModel}, max_parallel: 1 }
gates: { test: "true" }
start: implement
stages:
  implement:
    mission: Implement {{bead.id}}.${implementModel ? `\n    model: ${implementModel}` : ''}
    max_visits: 6
    next: verify
  verify:
    gates: [test]
    outcomes: { pass: review, fail: implement }
    max_visits: 6
  review:
    mission: Review.
    model: opus
    max_visits: 6
    outcomes: { approve: merge, changes: implement }
merge: { on_gate_fail: implement }
`;

function run(opts: { implementModel?: string; defaultsModel?: string; bead?: ModelState['current'] | null } = {}): RunState {
  const config = validateConfig(parse(YAML(opts.implementModel, opts.defaultsModel)), TEST_BASE).config!;
  assert.ok(config, 'fixture config is valid');
  const bead = opts.bead === undefined ? 'haiku' : opts.bead;
  const model = m.usesBeadModel(config) && bead ? { current: bead, fails: 0, stepUps: [] } : null;
  return {
    version: 1,
    runId: 'r1',
    status: 'running',
    integration: { root: '/repo', branch: 'main', startHead: 'aaa', lastMergeHead: null },
    config,
    order: ['b1'],
    tickets: { b1: newTicket({ iid: 'b1', ref: 'b1', title: 'B1', url: '', dependsOn: [], model }) },
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: 0,
    completedAt: null,
  };
}

let agents = 0;

/** Start the bead and return the model its first implement agent gets. */
function start(s: RunState): string | undefined {
  m.schedule(s, 0);
  m.onStarted(s, 'b1', { status: 'started' }, 0);
  return implementModel(s);
}

/** The model of the agent the schedule launches next for implement. */
function implementModel(s: RunState): string | undefined {
  const a = m.schedule(s, 0).find((x) => x.kind === 'agent');
  assert.ok(a && a.kind === 'agent' && a.stage === 'implement', `expected an implement agent, got ${JSON.stringify(a)}`);
  return a.model;
}

/** The implement agent finishes, then verify fails: one failed attempt. Returns the next implement model. */
function failGates(s: RunState): string | undefined {
  const id = `ag-${++agents}`;
  m.onAgentSpawned(s, 'b1', id);
  assert.equal(m.recordReport(s, id, { outcome: 'done', summary: 'done', file: '/h.md' }), null);
  m.onAgentFinished(s, id, 1);
  assert.equal(s.tickets.b1!.stage, 'verify');
  m.schedule(s, 1);
  m.onGatesFinished(s, 'b1', { status: 'fail', failure: { gate: 'test', reason: 'exit_code', log: '/l' } }, 1);
  return s.tickets.b1!.status === 'active' ? implementModel(s) : undefined;
}

test('precedence: stages.implement.model, then the bead, then defaults.model; other stages ignore the bead', () => {
  const bead = run({ bead: 'haiku' });
  assert.equal(m.stageModel(bead, bead.tickets.b1!, 'implement'), 'haiku');
  assert.equal(m.stageModel(bead, bead.tickets.b1!, 'review'), 'opus');

  const pinned = run({ implementModel: 'opus', bead: 'haiku' });
  assert.equal(m.usesBeadModel(pinned.config), false);
  assert.equal(m.stageModel(pinned, pinned.tickets.b1!, 'implement'), 'opus');

  const inherit = run({ implementModel: 'inherit', bead: 'haiku' });
  assert.equal(m.usesBeadModel(inherit.config), false, 'an explicit inherit counts as set');
  assert.equal(m.stageModel(inherit, inherit.tickets.b1!, 'implement'), undefined);

  const noBead = run({ defaultsModel: 'opus', bead: null });
  assert.equal(m.stageModel(noBead, noBead.tickets.b1!, 'implement'), 'opus');
  const inheritDefault = run({ defaultsModel: 'inherit', bead: null });
  assert.equal(m.stageModel(inheritDefault, inheritDefault.tickets.b1!, 'implement'), undefined);
});

test('two failed attempts step the bead up a model, haiku to sonnet to opus, then it escalates at the visit limit', () => {
  const s = run({ bead: 'haiku' });
  assert.equal(start(s), 'haiku');
  assert.equal(failGates(s), 'haiku');
  assert.equal(failGates(s), 'sonnet');
  assert.equal(failGates(s), 'sonnet');
  assert.equal(failGates(s), 'opus');
  assert.equal(failGates(s), 'opus');
  const t = s.tickets.b1!;
  assert.deepEqual(t.model!.stepUps.map((u) => `${u.from}>${u.to}`), ['haiku>sonnet', 'sonnet>opus']);
  assert.equal(t.visits.implement, 6);
  failGates(s);
  assert.equal(t.status, 'escalated');
  assert.match(t.escalation!.reason, /visit limit reached for implement/);
  assert.equal(t.model!.current, 'opus');
});

test('review asking for changes counts as a failed attempt too', () => {
  const s = run({ bead: 'sonnet' });
  start(s);
  for (let i = 0; i < 2; i++) {
    const id = `ag-${++agents}`;
    m.onAgentSpawned(s, 'b1', id);
    m.recordReport(s, id, { outcome: 'done', summary: 'done', file: '/h.md' });
    m.onAgentFinished(s, id, 1);
    m.schedule(s, 1);
    m.onGatesFinished(s, 'b1', { status: 'pass' }, 1);
    const r = `ag-${++agents}`;
    m.schedule(s, 1);
    m.onAgentSpawned(s, 'b1', r);
    m.recordReport(s, r, { outcome: 'changes', summary: 'fix it', file: '/r.md' });
    m.onAgentFinished(s, r, 1);
  }
  assert.equal(implementModel(s), 'opus');
});

test('a model set in inflow.yaml never steps up', () => {
  const s = run({ implementModel: 'sonnet' });
  assert.equal(s.tickets.b1!.model, null);
  assert.equal(start(s), 'sonnet');
  for (let i = 0; i < 4; i++) assert.equal(failGates(s), 'sonnet');
});

test('a timeout and a person retry are not failed attempts', () => {
  const s = run({ bead: 'haiku' });
  start(s);
  m.onAgentSpawned(s, 'b1', 'slow');
  m.onTimeout(s, 'b1', 'slow', 1);
  assert.equal(s.tickets.b1!.status, 'escalated');
  assert.ok(m.resolve(s, 'b1', { kind: 'retry' }, 2, 'command').ok);
  assert.equal(implementModel(s), 'haiku');
  assert.equal(s.tickets.b1!.model!.fails, 0);
  assert.equal(failGates(s), 'haiku', 'one real failure after the retry still leaves the bead on haiku');
});

test('resume keeps a stepped-up model', () => {
  const s = run({ bead: 'haiku' });
  start(s);
  failGates(s);
  const id = `ag-${++agents}`;
  m.onAgentSpawned(s, 'b1', id);
  m.recordReport(s, id, { outcome: 'done', summary: 'done', file: '/h.md' });
  m.onAgentFinished(s, id, 1);
  m.schedule(s, 1);
  m.onGatesFinished(s, 'b1', { status: 'fail', failure: { gate: 'test', reason: 'exit_code', log: '/l' } }, 1);
  // Saved before the next implement agent launched, as a crash would leave it.
  const saved = JSON.parse(JSON.stringify(s)) as RunState;
  saved.status = 'paused';
  m.prepareResume(saved, 1);
  assert.equal(implementModel(saved), 'sonnet');
  assert.deepEqual(saved.tickets.b1!.model!.stepUps.map((u) => u.to), ['sonnet']);
});

test('one visit with several failed gates counts as one failed attempt', () => {
  const s = run({ bead: 'haiku' });
  start(s);
  const id = `ag-${++agents}`;
  m.onAgentSpawned(s, 'b1', id);
  assert.equal(m.recordReport(s, id, { outcome: 'done', summary: 'done', file: '/h.md' }), null);
  m.onAgentFinished(s, id, 1);
  m.schedule(s, 1);
  m.onGatesFinished(s, 'b1', { status: 'fail', failure: { gate: 'test', reason: 'exit_code', log: '/l', failed: ['test', 'lint'] } }, 1);
  assert.equal(s.tickets.b1!.model!.fails, 1);
});

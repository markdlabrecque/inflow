import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import * as m from '../hooks/core/machine.ts';
import { agentPrompt } from '../hooks/core/prompt.ts';
import { escalationText } from '../hooks/core/summary.ts';
import { newTicket, type RunState } from '../hooks/core/state.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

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
  const config = validateConfig(parse(YAML), TEST_BASE).config!;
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
  assert.match(refused.message, /2, 3 depend on 1\./);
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

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const FAIL = { id: 'test-1', action: '', severity: 'high', description: 'test command failed' };
const testGate = (more: object = {}): m.PrResult => ({ status: 'gate', step: 'test', round: 1, findings: [FAIL], noMistakesRun: 'nm-1', head: H1, url: null, ...more }) as m.PrResult;
const overridden = (more: object = {}): m.PrResult => ({ status: 'ready', number: 7, url: 'u', head: H1, overrides: [{ step: 'test', round: 1, runId: 'nm-1', head: H1, reason: null, description: 'test command failed', ...more }] });

/** Bead 1 in the pull_request stage, with no-mistakes' results fed in. */
function inPr() {
  const s = run({ '1': [] });
  s.config = validateConfig(parse(`${YAML}pull_requests: { enabled: true }\n`), TEST_BASE).config!;
  const t = s.tickets['1']!;
  m.goTo(s, t, 'review', 0, 'gates');
  const feed = (r: m.PrResult) => {
    m.schedule(s, 0);
    m.onPrFinished(s, '1', t.visits.pull_request!, r, 0);
    m.schedule(s, 0);
  };
  let agents = 0;
  const say = (outcome: string, summary: string) => {
    const id = `p${++agents}`;
    m.onAgentSpawned(s, '1', id);
    assert.equal(m.recordReport(s, id, { outcome, summary, file: '/h.md' }), null);
    m.onAgentFinished(s, id, 1);
  };
  const prompt = () => agentPrompt({ s, t, stage: 'pull_request', visit: 1, outcomes: [], handoffFiles: [], nudge: false });
  return { s, t, feed, say, prompt };
}

test('approve accepts the failed step the agent asked about, for that run, step and commit; retry does not', () => {
  const { s, t, feed, say, prompt } = inPr();
  feed(testGate());
  assert.equal(m.mayApprove(t), false);
  assert.match(prompt(), /--action approve is refused here/);
  assert.match(prompt(), /test-1 \(test step, no action given, high\)/);
  say('ask_person', 'The test fails on main too.');
  assert.match(escalationText(s, t), /\/inflow resolve 1 approve \[reason\].*accepts the test step[^\n]*Retry never does/);
  // A retry goes back to the gate, and the agent still may not approve.
  assert.ok(m.resolve(s, '1', { kind: 'retry', guidance: 'let it through' }, 1, 'command').ok);
  feed(testGate());
  assert.equal(m.mayApprove(t), false);
  say('ask_person', 'Approve it?');
  assert.match(m.resolve(s, '1', { kind: 'approve' }, 1, 'main').message, /needs the person's decision/);
  assert.ok(m.resolve(s, '1', { kind: 'ask_user' }, 1, 'main').ok);
  assert.ok(m.resolve(s, '1', { kind: 'approve', reason: 'Known flake' }, 1, 'main').ok);
  const { description, ...d } = t.pr!.decisions.at(-1)!;
  assert.deepEqual(d, { id: 'test', step: 'test', round: 1, runId: 'nm-1', head: H1, by: 'person', approved: true, note: 'Known flake' });
  // Another round of the step is another gate.
  feed(testGate({ round: 2 }));
  assert.equal(m.mayApprove(t), false);
  say('answered', 'x');
  feed(testGate());
  assert.equal(m.mayApprove(t), true);
  assert.match(prompt(), /The person approved the failed test step as it is\. Answer with --action approve/);
  say('answered', 'test-1: approved');
  feed(overridden());
  assert.equal(t.status, 'merging');
});

test('an override nobody approved for this run, step and commit escalates, one step at a time; retry only asks again', () => {
  const { s, t, feed } = inPr();
  feed(overridden());
  assert.match(t.escalation!.reason, /its test step did not pass and was let through without the person's approval for commit 111111111111/);
  assert.ok(m.resolve(s, '1', { kind: 'retry' }, 1, 'command').ok);
  assert.equal(t.pr!.decisions.length, 0);
  feed(overridden());
  assert.equal(t.status, 'escalated');
  assert.ok(m.resolve(s, '1', { kind: 'approve', reason: 'ok' }, 1, 'command').ok);
  for (const other of [{ head: H2 }, { runId: 'nm-2' }, { step: 'lint' }]) {
    feed(overridden(other));
    assert.equal(t.status, 'escalated', JSON.stringify(other));
    assert.ok(m.resolve(s, '1', { kind: 'approve' }, 1, 'command').ok);
  }
  assert.equal(t.pr!.decisions.filter((d) => d.approved).length, 4, 'approvals for earlier commits are kept');
  feed(overridden({ step: 'override', round: 0 }));
  assert.match(t.escalation!.reason, /a step that did not pass was let through/);
  assert.ok(m.resolve(s, '1', { kind: 'goto', stage: 'implement' }, 1, 'command').ok);
  assert.equal(t.pr!.decisions.length, 4);
});

test('approve is refused on an escalation that names no failed step, such as a review finding', () => {
  const s = escalated();
  assert.match(m.resolve(s, '1', { kind: 'approve' }, 2, 'command').message, /no failed no-mistakes step to approve/);
  assert.equal(s.tickets['1']!.status, 'escalated');
  const b = inPr();
  b.feed(testGate({ step: 'review', findings: [{ ...FAIL, action: 'ask-user' }] }));
  assert.equal(m.mayApprove(b.t), true);
  b.say('ask_person', 'test-1?');
  assert.equal(m.resolve(b.s, '1', { kind: 'approve' }, 2, 'command').ok, false);
});

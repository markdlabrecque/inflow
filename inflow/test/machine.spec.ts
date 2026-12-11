import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import * as m from '../hooks/core/machine.ts';
import { AGENT_SYSTEM_PROMPT, agentPrompt, beadGates, gateLines } from '../hooks/core/prompt.ts';
import { escalationText, haltedText } from '../hooks/core/summary.ts';
import { newTicket, type RunState } from '../hooks/core/state.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

const YAML = `version: 1
defaults: { max_parallel: 2 }
tracker: { labels: { in_progress: ip, done: done } }
gates: { test: "true" }
start: implement
stages:
  implement:
    mission: Implement {{bead.id}} in {{worktree}}.
    next: verify
  verify:
    gates: [test]
    outcomes: { pass: review, fail: implement }
    max_visits: 2
  review:
    mission: Review.
    outcomes: { approve: merge, changes: implement }
merge: { on_gate_fail: implement }
resolve_conflicts: { max_visits: 1 }
`;

function run(deps: Record<string, string[]> = { '1': [], '2': [], '3': [] }): RunState {
  const config = validateConfig(parse(YAML), TEST_BASE).config!;
  const tickets = Object.fromEntries(
    Object.entries(deps).map(([iid, d]) => [iid, newTicket({ iid, ref: `#${iid}`, title: `T${iid}`, url: '', dependsOn: d })]),
  );
  return {
    version: 1,
    runId: 'r1',
    status: 'running',
    integration: { root: '/repo', branch: 'main', startHead: 'aaa', lastMergeHead: null },
    config,
    order: Object.keys(deps),
    tickets,
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: 0,
    completedAt: null,
  };
}

const kinds = (a: m.Action[]) => a.map((x) => `${x.kind}:${'iid' in x ? x.iid : x.agentId}${'stage' in x && x.stage ? `:${x.stage}` : ''}`);

/** Drive one ticket from start to its first agent and report an outcome. */
function report(s: RunState, iid: string, agentId: string, outcome: string) {
  m.onAgentSpawned(s, iid, agentId);
  assert.equal(m.recordReport(s, agentId, { outcome, summary: `${outcome}!`, file: `/h/${agentId}.md` }), null);
  m.onAgentFinished(s, agentId, 1);
}

test('starts up to max_parallel tickets, in order', () => {
  const s = run();
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:1', 'start:2']);
  assert.deepEqual(m.schedule(s, 0), [], 'actions are returned once');
});

test('a ticket waits until its dependencies merge', () => {
  const s = run({ '1': [], '2': ['1'] });
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:1']);
  s.tickets['1']!.status = 'merged';
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:2']);
});

test('happy path: stages, gates, merge queue, finish, complete', () => {
  const s = run({ '1': [] });
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'started' }, 0);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1:implement']);
  report(s, '1', 'a1', 'done');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['gates:1:verify']);
  m.onGatesFinished(s, '1', { status: 'pass' }, 0);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1:review']);
  report(s, '1', 'a2', 'approve');
  assert.deepEqual(s.mergeQueue, ['1']);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:1']);
  m.onMergeFinished(s, '1', { status: 'merged', commit: 'c1' }, 0);
  assert.equal(s.integration.lastMergeHead, 'c1');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['finish:1']);
  m.onFinished(s, '1', [], 0);
  m.schedule(s, 5);
  assert.equal(s.status, 'complete');
  assert.equal(s.completedAt, 5);
});

test('merges run one at a time', () => {
  const s = run({ '1': [], '2': [] });
  for (const iid of ['1', '2']) m.goTo(s, s.tickets[iid]!, 'merge', 0, 'agent');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:1']);
  assert.deepEqual(m.schedule(s, 0), []);
  m.onMergeFinished(s, '1', { status: 'merged', commit: 'c1' }, 0);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:2', 'finish:1']);
});

test('the report tool only accepts the stage outcomes plus escalate', () => {
  const s = run({ '1': [] });
  m.goTo(s, s.tickets['1']!, 'review', 0, 'agent');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  assert.match(m.recordReport(s, 'a1', { outcome: 'done', summary: 'x', file: 'f' })!, /approve, changes, escalate/);
  assert.equal(m.recordReport(s, 'a1', { outcome: 'changes', summary: 'x', file: 'f' }), null);
  assert.match(m.recordReport(s, 'nobody', { outcome: 'changes', summary: 'x', file: 'f' })!, /not running a workflow step/);
});

test('a gate failure routes back with the log, and visit limits escalate', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'verify', 0, 'agent');
  m.schedule(s, 0);
  m.onGatesFinished(s, '1', { status: 'fail', failure: { gate: 'test', reason: 'exit_code', log: '/log/1' } }, 0);
  assert.equal(t.stage, 'implement');
  assert.equal(t.lastFailure, '/log/1');
  m.goTo(s, t, 'verify', 0, 'agent');
  assert.equal(t.visits.verify, 2);
  m.goTo(s, t, 'verify', 0, 'agent');
  assert.equal(t.status, 'escalated');
  assert.match(t.escalation!.reason, /visit limit reached for verify/);
});

test('sending a ticket back to a stage it visited passes the summary as last failure', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'implement', 0, 'scheduler');
  m.goTo(s, t, 'review', 0, 'agent');
  m.schedule(s, 0);
  report(s, '1', 'a1', 'changes');
  assert.equal(t.stage, 'implement');
  assert.equal(t.lastFailure, '/h/a1.md');
});

test('an agent that never reports is reminded, retried once with a fresh agent, then escalated', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'implement', 0, 'scheduler');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.onAgentFinished(s, 'a1', 0);
  assert.deepEqual(m.schedule(s, 0), [{ kind: 'remind', iid: '1', stage: 'implement', agentId: 'a1', outcomes: ['done', 'escalate'] }]);
  assert.deepEqual(m.schedule(s, 0), [], 'reminded once');
  m.onAgentFinished(s, 'a1', 0);
  const again = m.schedule(s, 0);
  assert.deepEqual(again, [{ kind: 'agent', iid: '1', stage: 'implement', visit: 1, nudge: true, model: 'sonnet' }]);
  assert.equal(t.visits.implement, 1, 'a retry is not a visit');
  m.onAgentSpawned(s, '1', 'a2');
  m.onAgentFinished(s, 'a2', 0);
  assert.equal(m.schedule(s, 0)[0]?.kind, 'remind', 'the fresh agent gets its own reminder');
  m.onAgentFinished(s, 'a2', 0);
  assert.equal(t.status, 'escalated');
  m.onAgentFinished(s, 'a1', 0);
  assert.equal(t.status, 'escalated', 'a late completion from an abandoned agent changes nothing');
});

test('a reminded agent that reports moves on; one that cannot be reminded is replaced at once', () => {
  const s = run({ '1': [], '2': [] });
  for (const iid of ['1', '2']) m.goTo(s, s.tickets[iid]!, 'implement', 0, 'scheduler');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.onAgentSpawned(s, '2', 'b1');
  m.onAgentFinished(s, 'a1', 0);
  m.schedule(s, 0);
  assert.equal(m.recordReport(s, 'a1', { outcome: 'done', summary: 'x', file: '/h/a1.md' }), null);
  m.onAgentFinished(s, 'a1', 0);
  assert.equal(s.tickets['1']!.stage, 'verify');
  m.onAgentFinished(s, 'b1', 0, false);
  const fresh = m.schedule(s, 0).find((a) => a.kind === 'agent');
  assert.ok(fresh?.kind === 'agent' && fresh.iid === '2' && fresh.nudge);
});

test('a bead stopped before its reminder goes out sends none', () => {
  const s = run({ '1': [] });
  m.goTo(s, s.tickets['1']!, 'implement', 0, 'scheduler');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.onAgentFinished(s, 'a1', 0);
  m.onTimeout(s, '1', 'a1', 0);
  assert.deepEqual(m.schedule(s, 0).map((a) => a.kind), ['stop']);
});

test('escalate outcome, timeouts and setup failures escalate', () => {
  const s = run({ '1': [], '2': [], '3': [] });
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'setup_failed', setupLog: '/setup.log' }, 0);
  assert.match(s.tickets['1']!.escalation!.reason, /setup failed/);
  m.onStarted(s, '2', { status: 'started' }, 0);
  m.schedule(s, 0);
  report(s, '2', 'a2', 'escalate');
  assert.equal(s.tickets['2']!.escalation!.reason, 'escalate!');
  assert.equal(s.tickets['2']!.escalation!.stage, 'implement');
  const t3 = s.tickets['3']!;
  m.goTo(s, t3, 'implement', 0, 'scheduler');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '3', 'a3');
  m.onTimeout(s, '3', 'a3', 0);
  assert.equal(t3.status, 'escalated');
  assert.ok(s.abandonedAgents.includes('a3'));
});

test('escalated tickets free a parallel slot', () => {
  const s = run();
  m.schedule(s, 0);
  m.onStepError(s, '1', 'boom', 0);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:3']);
});

test('merge conflicts go to resolve_conflicts, then back to merge; gate failures go to on_gate_fail', () => {
  const s = run({ '1': [], '2': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'merge', 0, 'agent');
  m.schedule(s, 0);
  m.onMergeFinished(s, '1', { status: 'conflict', files: ['a.txt'] }, 0);
  assert.equal(t.stage, 'resolve_conflicts');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1']);
  report(s, '1', 'r1', 'done');
  assert.equal(t.status, 'merging');
  m.schedule(s, 0);
  m.onMergeFinished(s, '1', { status: 'conflict', files: ['a.txt'] }, 0);
  assert.equal(t.status, 'escalated', 'resolve_conflicts max_visits is 1');

  const t2 = s.tickets['2']!;
  m.goTo(s, t2, 'merge', 0, 'agent');
  m.schedule(s, 0);
  m.onMergeFinished(s, '2', { status: 'gate_failed', failure: { gate: 'test', reason: 'exit_code', log: '/g' } }, 0);
  assert.equal(t2.stage, 'implement');
  assert.equal(t2.lastFailure, '/g');
});

test('a gate failure at merge clears gatesPassed even when on_gate_fail is not implement', () => {
  const s = run({ '1': [] });
  s.config.merge.onGateFail = 'review';
  const t = s.tickets['1']!;
  m.goTo(s, t, 'merge', 0, 'agent');
  t.gatesPassed = { gates: ['test'], commit: 'c1' };
  m.schedule(s, 0);
  m.onMergeFinished(s, '1', { status: 'gate_failed', failure: { gate: 'test', reason: 'exit_code', log: '/g' } }, 0);
  assert.equal(t.stage, 'review');
  assert.equal(t.gatesPassed, null);
});

test('resume relaunches process steps but not running agents', () => {
  const s = run({ '1': [], '2': [] });
  m.goTo(s, s.tickets['1']!, 'verify', 0, 'agent');
  m.goTo(s, s.tickets['2']!, 'implement', 0, 'agent');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '2', 'a2');
  s.status = 'paused';
  assert.deepEqual(m.schedule(s, 0), []);
  assert.deepEqual(m.prepareResume(s, 1, new Set(), [agent('a2')]), [{ iid: '2', stage: 'implement', agentId: 'a2', startedAt: 0 }]);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['gates:1:verify']);
});

const agent = (id: string, description = '', type = 'inflow:stage-implement') => ({ id, description, type });

/** Bead 1 with a launched implement agent, as a dead session leaves it. */
function launched(agentId: string | null) {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'implement', 0, 'agent');
  t.guidance = 'Keep the API.';
  m.schedule(s, 0);
  if (agentId) m.onAgentSpawned(s, '1', agentId);
  return { s, t };
}

test('resume replaces a dead agent within the visit, with its guidance, and drops its reminder', () => {
  const { s, t } = launched('a1');
  m.onAgentFinished(s, 'a1', 0);
  assert.deepEqual(s.remindQueue, ['a1']);
  assert.equal(t.guidance, null);
  assert.deepEqual(m.prepareResume(s, 1, new Set(), [agent('other')]), []);
  assert.deepEqual(m.schedule(s, 5), [{ kind: 'agent', iid: '1', stage: 'implement', visit: 1, nudge: false, interrupted: true, model: 'sonnet' }]);
  assert.deepEqual(s.abandonedAgents, ['a1']);
  assert.equal(t.guidance, 'Keep the API.');
  assert.equal(t.visits.implement, 1);
  assert.equal((t.step as { startedAt: number }).startedAt, 5);
});

test('resume takes the id of a live agent of the same bead, stage and visit only, never an abandoned one', () => {
  const take = (agents: m.LiveAgent[], abandoned: string[] = []) => {
    const { s } = launched(null);
    s.abandonedAgents = abandoned;
    return m.prepareResume(s, 1, new Set(), agents).map((k) => k.agentId);
  };
  assert.deepEqual(take([agent('a1', '#1 implement')]), ['a1']);
  assert.deepEqual(take([agent('a1', '#1 implement')], ['a1']), []);
  assert.deepEqual(take([agent('a1', '#1 review'), agent('a2', '#2 implement'), agent('a3', '#1 implement (visit 2)'), agent('a4', '#1 implement', 'general-purpose')]), []);
});

test('resume uses the report of a dead agent, and replaces a dead resolve_conflicts agent', () => {
  const { s, t } = launched('a1');
  m.recordReport(s, 'a1', { outcome: 'done', summary: 'x', file: '/h' });
  m.prepareResume(s, 1);
  assert.deepEqual(kinds(m.schedule(s, 1)), ['gates:1:verify']);
  t.step = { kind: 'resolve', visit: 1, launched: true, agentId: 'r1', nudged: false, startedAt: 0 };
  m.prepareResume(s, 2);
  assert.deepEqual(m.schedule(s, 2).map((a) => [a.kind, 'interrupted' in a && a.interrupted]), [['agent', true]]);
});

test('resume leaves steps whose work is still running in this session alone', () => {
  const s = run({ '1': [], '2': [] });
  m.goTo(s, s.tickets['1']!, 'verify', 0, 'agent');
  m.goTo(s, s.tickets['2']!, 'verify', 0, 'agent');
  assert.equal(m.schedule(s, 0).length, 2);
  s.status = 'paused';
  m.prepareResume(s, 1, new Set([s.tickets['1']!.step!]));
  assert.deepEqual(kinds(m.schedule(s, 0)), ['gates:2:verify']);
});

test('undoLaunch puts a started bead back to waiting and unlaunches every other step', () => {
  const s = run({ '1': [], '2': [] });
  const first = m.schedule(s, 0);
  assert.deepEqual(kinds(first), ['start:1', 'start:2']);
  m.undoLaunch(s, first);
  for (const t of Object.values(s.tickets)) {
    assert.equal(t.status, 'waiting');
    assert.equal(t.step, null);
    assert.deepEqual(t.history, []);
  }
  const again = m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'started' }, 0);
  const next = m.schedule(s, 0);
  m.undoLaunch(s, next);
  assert.equal(s.tickets['1']!.step?.kind, 'agent');
  assert.equal((s.tickets['1']!.step as { launched: boolean }).launched, false);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1:implement']);
  assert.equal(again.length, 2);
});

test('undoLaunch puts reminders and stops back on their queues', () => {
  const s = run({ '1': [] });
  s.remindQueue = [];
  s.stopQueue = [];
  m.undoLaunch(s, [{ kind: 'remind', iid: '1', stage: null, agentId: 'a1', outcomes: [] }, { kind: 'stop', agentId: 'a2' }]);
  assert.deepEqual(s.remindQueue, ['a1']);
  assert.deepEqual(s.stopQueue, ['a2']);
});

test('an error after a merge is a warning: the bead is not escalated', () => {
  const s = run({ '1': [] });
  s.tickets['1']!.mergeCommit = 'abc';
  m.onStepError(s, '1', 'disk full', 0);
  assert.notEqual(s.tickets['1']!.status, 'escalated');
  assert.deepEqual(s.tickets['1']!.warnings, ['disk full']);
  const other = run({ '1': [] });
  m.onStepError(other, '1', 'boom', 0);
  assert.equal(other.tickets['1']!.status, 'escalated');
});

test('a stage after a passed gate stage is told which gates passed and on which commit', () => {
  const s = run({ '1': [] });
  m.schedule(s, 0);
  m.onStarted(s, '1', { status: 'started' }, 0);
  m.schedule(s, 0);
  report(s, '1', 'a1', 'done');
  m.schedule(s, 0);
  m.onGatesFinished(s, '1', { status: 'pass', commit: 'abc123' }, 0);
  const t = s.tickets['1']!;
  assert.deepEqual(t.gatesPassed, { gates: ['test'], commit: 'abc123' });
  const p = agentPrompt({ s, t, stage: 'review', visit: 1, outcomes: ['approve', 'changes'], handoffFiles: [], nudge: false, head: 'abc123' });
  assert.match(p, /already passed on commit abc123/);
  assert.match(p, /Do not rerun them without a specific reason/);
  assert.match(p, /- test: true/);
  const impl = agentPrompt({ s, t, stage: 'implement', visit: 2, outcomes: ['done'], handoffFiles: [], nudge: false });
  assert.doesNotMatch(impl, /already passed/);
  // Survives a resume (state.json round trip), and old state without the field is treated as absent.
  const back = JSON.parse(JSON.stringify(s)) as RunState;
  assert.match(agentPrompt({ s: back, t: back.tickets['1']!, stage: 'review', visit: 1, outcomes: ['approve'], handoffFiles: [], nudge: false, head: 'abc123' }), /commit abc123/);
  delete back.tickets['1']!.gatesPassed;
  assert.doesNotMatch(agentPrompt({ s: back, t: back.tickets['1']!, stage: 'review', visit: 1, outcomes: ['approve'], handoffFiles: [], nudge: false, head: 'abc123' }), /already passed/);
  // Changes requested: back to implement, the note is gone.
  report(s, '1', 'a2', 'changes');
  assert.equal(t.gatesPassed, null);
});

test('conflict resolution and a failed gate run clear the passed gates', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'verify', 0, 'agent');
  m.onGatesFinished(s, '1', { status: 'pass', commit: 'c1' }, 0);
  assert.equal(t.gatesPassed?.commit, 'c1');
  m.goTo(s, t, 'verify', 0, 'agent');
  m.onGatesFinished(s, '1', { status: 'fail', failure: { gate: 'test', reason: 'exit_code', log: '/l' } }, 0);
  assert.equal(t.gatesPassed, null);
  m.goTo(s, t, 'verify', 0, 'agent', undefined, 0, true);
  m.onGatesFinished(s, '1', { status: 'pass', commit: 'c2' }, 0);
  m.goTo(s, t, 'merge', 0, 'agent');
  m.onMergeFinished(s, '1', { status: 'conflict', files: ['a'] }, 0);
  assert.equal(t.gatesPassed, null);
});

test('agent prompt includes mission, failure, outcomes and nudge', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  t.lastFailure = '/log/x';
  t.guidance = 'Use the helper.';
  const p = agentPrompt({ s, t, stage: 'implement', visit: 2, outcomes: ['done', 'escalate'], handoffFiles: ['/h/plan.md'], nudge: true });
  assert.match(p, /Implement 1 in \/repo-worktrees\/r1\/1\./);
  assert.match(p, /Read this first.*\/log\/x/);
  assert.match(p, /Use the helper/);
  assert.match(p, /- \/h\/plan\.md/);
  assert.match(p, /Allowed outcomes for the report tool: done, escalate/);
  assert.match(p, /previous attempt/);
  const r = agentPrompt({ s, t, stage: null, visit: 1, outcomes: ['done', 'escalate'], handoffFiles: [], nudge: false });
  assert.match(r, /merge conflicts with main/);
});

test('agents are told the report summary is the note, not a handoff folder to write', () => {
  assert.doesNotMatch(AGENT_SYSTEM_PROMPT, /write .*handoff/i);
  assert.match(AGENT_SYSTEM_PROMPT, /report summary is saved as the note for later stages/);
  assert.doesNotMatch(AGENT_SYSTEM_PROMPT, /one-paragraph/);
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  const p = agentPrompt({ s, t, stage: 'implement', visit: 1, outcomes: ['done'], handoffFiles: ['/h/plan-1.md'], nudge: false });
  assert.doesNotMatch(p, /Handoff folder/);
  assert.match(p, /Notes from earlier stages:\n- \/h\/plan-1\.md/);
});

test('several failed gates count as one attempt and name every gate', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'verify', 0, 'agent');
  m.schedule(s, 0);
  m.onGatesFinished(s, '1', { status: 'fail', failure: { gate: 'test', reason: 'exit_code', log: '/log/all', failed: ['test', 'lint'] } }, 0);
  assert.equal(t.stage, 'implement');
  assert.equal(t.lastFailure, '/log/all');
  assert.equal(t.visits.verify, 1);
  assert.ok(t.history.some((h) => /test, lint/.test(h.detail ?? '')));
});

test('implement prompt lists the gates; none means no section', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  const args = { s, t, stage: 'implement', visit: 1, outcomes: ['done'], handoffFiles: [], nudge: false };
  assert.deepEqual(beadGates(s.config), [{ name: 'test', run: 'true' }]);
  assert.match(agentPrompt(args), /- test: true/);
  assert.doesNotMatch(agentPrompt({ ...args, stage: 'review' }), /- test: true/);
  s.config.gates = {};
  s.config.merge.requiredGates = [];
  (s.config.stages.verify as { gates: string[] }).gates = [];
  assert.doesNotMatch(agentPrompt(args), /Gates this bead/);
});

test('the passed-gates note shows only when the worktree HEAD is the gate commit', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  t.gatesPassed = { gates: ['test'], commit: 'abc123' };
  const args = { s, t, stage: 'review', visit: 1, outcomes: ['approve'], handoffFiles: [], nudge: false };
  assert.match(agentPrompt({ ...args, head: 'abc123' }), /already passed on commit abc123/);
  assert.doesNotMatch(agentPrompt({ ...args, head: 'def456' }), /already passed/);
  assert.doesNotMatch(agentPrompt({ ...args, head: null }), /already passed/);
  assert.doesNotMatch(agentPrompt(args), /already passed/);
});

test('a multi-line gate command is an indented block in both lists', () => {
  assert.deepEqual(gateLines('lint', 'npm run lint\n'), ['- lint: npm run lint']);
  assert.deepEqual(gateLines('build', 'cd app\nif x; then\n  make\nfi\n\n'), ['- build:', '    cd app', '    if x; then', '      make', '    fi']);
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  s.config.gates.test!.run = 'cd app\nnpm test\n';
  const block = '- test:\n    cd app\n    npm test';
  assert.ok(agentPrompt({ s, t, stage: 'implement', visit: 1, outcomes: ['done'], handoffFiles: [], nudge: false }).includes(block));
  t.gatesPassed = { gates: ['test', 'gone'], commit: 'abc123' };
  const p = agentPrompt({ s, t, stage: 'review', visit: 1, outcomes: ['approve'], handoffFiles: [], nudge: false, head: 'abc123' });
  assert.ok(p.includes(`${block}\n- gone`));
});

/** The same workflow with pull requests on: review is replaced. */
function prRun(deps: Record<string, string[]> = { '1': [] }): RunState {
  const s = run(deps);
  s.config = validateConfig(parse(`${YAML}pull_requests: { enabled: true }\n`), TEST_BASE).config!;
  assert.equal(s.config.pullRequests.replaces, 'review');
  return s;
}
const URL = 'https://github.com/owner/app/pull/7';
const F1 = { id: 'f1', action: 'ask-user', severity: 'high', file: 'a.ts', line: 3, description: 'Deletes rows.\nKeep them?' };
const F12 = { id: 'f12', action: 'ask-user', severity: 'low', description: 'Rename x' };
const A1 = { id: 'a1', action: 'auto-fix', severity: 'low', description: 'Typo' };
const at = (f: typeof A1, round = 1) => ({ ...f, step: 'review', round, runId: 'nm-1' });
const READY = { status: 'ready' as const, number: 7, url: URL, head: 'h' };
const gateOf = (...findings: (typeof A1)[]): m.PrResult => ({ status: 'gate', step: 'review', round: 1, findings, noMistakesRun: 'nm-1', url: null });
const finishPr = (s: RunState, r: m.PrResult) => m.onPrFinished(s, '1', s.tickets['1']!.visits.pull_request!, r, 1);
function atGate(...findings: (typeof A1)[]) {
  const s = prRun();
  m.goTo(s, s.tickets['1']!, 'review', 0, 'gates');
  m.schedule(s, 0);
  finishPr(s, gateOf(...findings));
  assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1:pull_request']);
  return { s, t: s.tickets['1']! };
}
function say(s: RunState, agentId: string, outcome: string, summary: string) {
  m.onAgentSpawned(s, '1', agentId);
  assert.equal(m.recordReport(s, agentId, { outcome, summary, file: `/h/${agentId}.md` }), null);
  m.onAgentFinished(s, agentId, 1);
}

test('pull requests: the replaced stage and merge go through pull_request, with no agent when nothing is found', () => {
  for (const target of ['review', 'merge', 'pull_request']) {
    const s = prRun();
    const t = s.tickets['1']!;
    m.goTo(s, t, target, 0, 'gates');
    assert.deepEqual(m.schedule(s, 0), [{ kind: 'pr', iid: '1', visit: 1 }]);
    finishPr(s, READY);
    assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:1']);
    assert.deepEqual([t.pr!.number, t.pr!.url, t.pr!.ready], [7, URL, true]);
    m.goTo(s, t, 'implement', 0, 'agent');
    assert.equal(t.pr!.ready, false);
  }
});

test('pull requests off, or a saved run without the setting: routing is unchanged', () => {
  for (const saved of [false, true]) {
    const s = run({ '1': [] });
    if (saved) delete (s.config as any).pullRequests;
    m.goTo(s, s.tickets['1']!, 'review', 0, 'gates');
    assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1:review']);
    m.goTo(s, s.tickets['1']!, 'merge', 0, 'gates');
    assert.deepEqual(kinds(m.schedule(s, 0)).slice(0, 1), ['merge:1']);
    assert.equal(s.tickets['1']!.pr, undefined);
    m.escalate(s, s.tickets['1']!, 'x', 0, 'agent');
    assert.match(m.resolve(s, '1', { kind: 'goto', stage: 'pull_request' }, 0, 'main').message, /Stages: implement, verify, review, merge\./);
  }
});

test('a gate starts one agent; answered goes back to waiting and records the agent\'s decisions', () => {
  const { s, t } = atGate(F1, A1);
  assert.deepEqual(m.allowedOutcomes(s.config, t), ['answered', 'ask_person', 'escalate']);
  assert.deepEqual(t.pr!.askUser, ['f1']);
  say(s, 'p1', 'answered', 'a1: fixed\nf1: fixed, the bead says keep rows');
  assert.deepEqual(m.schedule(s, 0), [{ kind: 'pr', iid: '1', visit: 2 }]);
  assert.deepEqual(t.pr!.decisions.map((d) => [d.id, d.by, d.note]), [['f1', 'agent', 'f1: fixed, the bead says keep rows']]);
  m.onPrFinished(s, '1', 1, READY, 1);
  assert.equal(t.step?.kind, 'pr', 'a result for an older visit changes nothing');
  finishPr(s, { status: 'stopped' });
  assert.equal(t.step?.kind, 'pr');
  // The agent left f1 unfixed: the person has to decide.
  finishPr(s, { ...READY, unfixed: [at(F1)] });
  assert.equal(t.status, 'escalated');
  assert.equal(t.escalation!.stage, 'pull_request');
  assert.deepEqual(t.escalation!.needsPerson, [at(F1)]);
  assert.match(t.escalation!.reason, /Retry accepts them/);
  assert.ok(t.escalation!.reason.includes(URL));
});

test('ask_person: the main conversation must ask first; the answer is guidance and counts as the person\'s', () => {
  const { s, t } = atGate(F1, F12, A1);
  say(s, 'p1', 'ask_person', 'f12 needs a name.');
  assert.deepEqual(t.escalation!.needsPerson!.map((f) => f.id), ['f12'], 'f1 is not named by f12');
  for (const d of [{ kind: 'retry' }, { kind: 'goto', stage: 'merge' }, { kind: 'block' }, { kind: 'drop' }] as const) {
    const r = m.resolve(s, '1', d, 2, 'main');
    assert.equal(r.ok, false);
    assert.match(r.message, /needs the person's decision on f12/);
    assert.equal(t.status, 'escalated');
  }
  assert.ok(m.resolve(s, '1', { kind: 'ask_user' }, 2, 'main').ok);
  assert.ok(m.resolve(s, '1', { kind: 'retry', guidance: 'Leave the name.' }, 3, 'main').ok);
  assert.deepEqual(m.schedule(s, 3), [{ kind: 'pr', iid: '1', visit: 2 }]);
  finishPr(s, gateOf(F1, F12, A1));
  const p = agentPrompt({ s, t, stage: 'pull_request', visit: 2, outcomes: ['answered'], handoffFiles: [], nudge: false });
  assert.match(p, /Guidance for this attempt:\nLeave the name\./);
  assert.match(p, /already decided:\n- f12 \(review step, round 1\): Leave the name\./);
  assert.match(p, /- f1 \(review step, ask-user, high, a\.ts:3\):\n    Deletes rows\.\n    Keep them\?/);
  assert.match(p, /bead\.md/);
  m.schedule(s, 3);
  say(s, 'p2', 'answered', 'f1: fixed\nf12: left');
  assert.deepEqual(t.pr!.decisions.map((d) => [d.id, d.by]), [['f12', 'person'], ['f1', 'agent']]);
  // Raised again in a later round with the same text: still the person's decision.
  finishPr(s, { ...READY, unfixed: [at(F12), at(F12, 2)] });
  assert.equal(t.status, 'merging');
});

test('a /inflow command needs no ask_user; a bead sent to another stage leaves the findings open', () => {
  const a = atGate(F1);
  say(a.s, 'p1', 'ask_person', 'Please decide.');
  assert.deepEqual(a.t.escalation!.needsPerson!.map((f) => f.id), ['f1'], 'none named: all of them');
  assert.ok(m.resolve(a.s, '1', { kind: 'goto', stage: 'implement', guidance: 'Keep rows' }, 2, 'command').ok);
  assert.deepEqual(a.t.pr!.decisions, []);
  const b = atGate();
  say(b.s, 'p1', 'ask_person', 'A test fails.');
  assert.deepEqual(b.t.escalation!.needsPerson!.map((f) => [f.id, f.runId]), [['review', 'nm-1']]);
  assert.ok(m.resolve(b.s, '1', { kind: 'retry' }, 2, 'command').ok);
  assert.deepEqual(b.t.pr!.decisions.map((d) => [d.by, d.runId]), [['person', 'nm-1']]);
});

test('failed and timed_out escalate with the reason and the link; other beads go on', () => {
  for (const [r, why] of [
    [{ status: 'failed', reason: 'no-mistakes ended as failed', url: URL }, /no-mistakes ended as failed\. Pull request: https/],
    [{ status: 'timed_out', waitingFor: 'CI to pass', url: URL }, /timed out waiting for CI to pass\. Pull request: https/],
  ] as [m.PrResult, RegExp][]) {
    const s = prRun({ '1': [], '2': [] });
    m.goTo(s, s.tickets['1']!, 'review', 0, 'gates');
    m.schedule(s, 0);
    finishPr(s, r);
    const t = s.tickets['1']!;
    assert.match(t.escalation!.reason, why);
    assert.equal(t.escalation!.needsPerson, undefined);
    assert.equal(s.tickets['2']!.status, 'active');
    assert.ok(m.resolve(s, '1', { kind: 'retry' }, 1, 'main').ok);
    assert.equal(t.step?.kind, 'pr');
  }
});

test('a recheck or pr_changed keeps the turn, never resolve_conflicts; the fourth escalates; a person or a code stage resets the count', () => {
  const s = prRun({ '1': [], '2': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'merge', 0, 'gates');
  m.goTo(s, s.tickets['2']!, 'merge', 0, 'gates');
  const thrice = (first: number) => {
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(m.schedule(s, 0), [{ kind: 'pr', iid: '1', visit: first + i }]);
      if (i === 1) finishPr(s, { status: 'recheck', reason: 'main moved', url: URL });
      else {
        finishPr(s, READY);
        assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:1']);
        m.onMergeFinished(s, '1', { status: 'pr_changed', reason: 'main moved' }, 0);
      }
      assert.deepEqual([t.pr!.rechecks, t.pr!.ready, queue(s)], [i + 1, false, ['1', '2']]);
    }
  };
  thrice(1);
  m.schedule(s, 0);
  finishPr(s, READY);
  m.schedule(s, 0);
  m.onMergeFinished(s, '1', { status: 'pr_changed', reason: 'main moved' }, 0);
  assert.deepEqual([t.status, t.escalation!.stage, queue(s)], ['escalated', 'pull_request', ['2']]);
  assert.match(t.escalation!.reason, /after 3 rechecks: main moved\. Pull request: https/);
  assert.equal(t.visits.resolve_conflicts, undefined);
  m.drop(s, '2', { reason: 'x' }, 0, 'command');
  m.schedule(s, 0);
  assert.ok(m.resolve(s, '1', { kind: 'retry' }, 1, 'main').ok);
  assert.equal(t.pr!.rechecks, 0);
  m.schedule(s, 0);
  finishPr(s, { status: 'recheck', reason: 'x', url: URL });
  assert.equal(t.pr!.rechecks, 1);
  m.goTo(s, t, 'implement', 0, 'merge');
  assert.equal(t.pr!.rechecks, 0);
});

test('the 11th entry to pull_request escalates; a person may go on', () => {
  const s = prRun();
  const t = s.tickets['1']!;
  m.goTo(s, t, 'merge', 0, 'gates');
  for (let i = 1; i <= 10; i++) {
    m.schedule(s, 0);
    finishPr(s, gateOf(A1));
    m.schedule(s, 0);
    say(s, `p${i}`, 'answered', 'a1: fixed');
  }
  assert.match(t.escalation!.reason, /after 10 entries/);
  assert.deepEqual(queue(s), []);
  assert.ok(m.resolve(s, '1', { kind: 'retry' }, 1, 'main').ok);
  assert.equal(t.step?.kind, 'pr');
});

const queue = (s: RunState) => (s.prQueue ?? []).map((q) => q.iid);

test('beads take turns: only the first is driven and merged; those waiting take no slot, the first keeps its until the merge is pushed', () => {
  const s = prRun({ '1': [], '2': [], '3': [], '4': [], '5': [] });
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:1', 'start:2']);
  m.goTo(s, s.tickets['1']!, 'review', 0, 'gates');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['pr:1'], 'the bead whose turn it is takes a slot');
  m.goTo(s, s.tickets['2']!, 'review', 0, 'gates');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:3'], 'a bead that waits for its turn does not');
  m.goTo(s, s.tickets['3']!, 'review', 0, 'gates');
  assert.deepEqual(m.waitsBehind(s, s.tickets['3']!), ['1', '2']);
  assert.deepEqual(m.waitsBehind(s, s.tickets['1']!), []);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['start:4']);
  // Findings and the merge keep the turn and the slot.
  finishPr(s, gateOf(A1));
  assert.deepEqual(kinds(m.schedule(s, 0)), ['agent:1:pull_request']);
  say(s, 'p1', 'answered', 'a1: fixed');
  assert.deepEqual(kinds(m.schedule(s, 0)), ['pr:1']);
  finishPr(s, READY);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:1']);
  assert.deepEqual(queue(s), ['1', '2', '3']);
  m.onMergeFinished(s, '1', { status: 'merged', commit: 'c' }, 0);
  assert.deepEqual(kinds(m.schedule(s, 0)).sort(), ['finish:1', 'pr:2'], 'the next bead takes over the slot');
});

test('a bead gives up its turn when it escalates, is stopped, dropped or goes to another stage; an answered one goes next, in the order answered', () => {
  const s = prRun({ '1': [], '2': [], '3': [], '4': [], '5': [] });
  for (const iid of s.order) m.goTo(s, s.tickets[iid]!, 'review', 0, 'gates');
  m.schedule(s, 0);
  finishPr(s, { status: 'failed', reason: 'x', url: null });
  assert.deepEqual(queue(s), ['2', '3', '4', '5']);
  m.stopByPerson(s, '5', 0, 'command');
  assert.deepEqual(queue(s), ['2', '3', '4']);
  m.resolve(s, '5', { kind: 'retry' }, 0, 'command');
  m.resolve(s, '1', { kind: 'retry' }, 0, 'command');
  assert.deepEqual(queue(s), ['2', '5', '1', '3', '4']);
  m.goTo(s, s.tickets['2']!, 'implement', 0, 'merge');
  m.drop(s, '3', { reason: 'x' }, 0, 'command');
  assert.deepEqual(queue(s), ['5', '1', '4']);
  assert.ok(kinds(m.schedule(s, 0)).includes('pr:5'));
  m.goTo(s, s.tickets['2']!, 'review', 0, 'gates');
  m.goTo(s, s.tickets['5']!, 'blocked', 0, 'command');
  assert.deepEqual(queue(s), ['1', '4', '2']);
});

test('a ready bead whose merge failed waits for its turn when it is retried', () => {
  const s = prRun({ '1': [], '2': [] });
  for (const iid of s.order) m.goTo(s, s.tickets[iid]!, 'review', 0, 'gates');
  m.schedule(s, 0);
  finishPr(s, READY);
  m.schedule(s, 0);
  m.onStepError(s, '1', 'push refused', 0);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['pr:2']);
  m.resolve(s, '1', { kind: 'retry' }, 0, 'command');
  assert.deepEqual([s.tickets['1']!.status, m.waitsBehind(s, s.tickets['1']!)], ['merging', ['2']]);
  assert.deepEqual(m.schedule(s, 0), []);
  m.onPrFinished(s, '2', 1, READY, 0);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['merge:2']);
  m.onMergeFinished(s, '2', { status: 'merged', commit: 'c' }, 0);
  assert.deepEqual(kinds(m.schedule(s, 0)).sort(), ['finish:2', 'merge:1']);
});

test('resume keeps the queue, the counts and the approvals; a run saved without a queue gets one, merging beads first', () => {
  let s = prRun({ '1': [], '2': [], '3': [], '4': [] });
  for (const iid of ['2', '1', '3']) m.goTo(s, s.tickets[iid]!, 'review', 0, 'gates');
  s.tickets['1']!.pr!.rechecks = 2;
  m.schedule(s, 0);
  s = JSON.parse(JSON.stringify(s));
  m.prepareResume(s, 1);
  assert.deepEqual([queue(s), s.tickets['1']!.pr!.rechecks], [['2', '1', '3'], 2]);
  assert.ok(kinds(m.schedule(s, 1)).includes('pr:2'));
  delete s.prQueue;
  s.tickets['3']!.pr!.ready = true;
  m.goTo(s, s.tickets['3']!, 'merge', 0, 'scheduler');
  delete s.prQueue;
  m.escalate(s, s.tickets['2']!, 'x', 0, 'agent');
  m.prepareResume(s, 1);
  assert.deepEqual(queue(s), ['3', '1']);
  assert.ok(kinds(m.schedule(s, 1)).includes('merge:3'));
});

test('a run saved without a queue gets all of it when a bead is answered before the resume', () => {
  const s = prRun({ '1': [], '2': [], '3': [] });
  for (const iid of s.order) m.goTo(s, s.tickets[iid]!, 'review', 0, 'gates');
  m.escalate(s, s.tickets['3']!, 'x', 0, 'agent');
  delete s.prQueue;
  s.status = 'paused';
  assert.ok(m.resolve(s, '3', { kind: 'retry' }, 1, 'command').ok);
  m.prepareResume(s, 1);
  assert.deepEqual(queue(s), ['1', '3', '2']);
  for (const iid of ['1', '3', '2']) {
    assert.ok(kinds(m.schedule(s, 1)).includes(`pr:${iid}`), iid);
    m.onPrFinished(s, iid, s.tickets[iid]!.visits.pull_request!, READY, 1);
    assert.deepEqual(kinds(m.schedule(s, 1)), [`merge:${iid}`]);
    m.onMergeFinished(s, iid, { status: 'merged', commit: 'c' }, 1);
  }
  assert.deepEqual(queue(s), []);
});

test('with pull requests a gate failure at merge goes to on_gate_fail; resume relaunches the wait', () => {
  const s = prRun();
  const t = s.tickets['1']!;
  m.goTo(s, t, 'merge', 0, 'gates');
  m.schedule(s, 0);
  m.prepareResume(s, 1);
  assert.deepEqual(m.schedule(s, 0), [{ kind: 'pr', iid: '1', visit: 1 }]);
  finishPr(s, READY);
  m.onMergeFinished(s, '1', { status: 'gate_failed', failure: { gate: 'test', reason: 'exit_code', log: '/g' } }, 0);
  assert.equal(t.stage, 'implement');
  assert.equal(t.pr!.ready, false);
});

test('escalation and halted texts give the findings word for word and say to ask the person', () => {
  const { s, t } = atGate(F1);
  say(s, 'p1', 'ask_person', 'f1: keep or delete?');
  for (const text of [escalationText(s, t), haltedText(s)]) {
    assert.ok(text.includes('    Deletes rows.\n    Keep them?'), text);
    assert.match(text, /resolve tool with ask_user, then ask the person/);
  }
  assert.doesNotMatch(escalationText(s, t), /Decide with the resolve tool/);
});

test('cancelRun ends the run, stops its agents and lists the started beads to discard', () => {
  const s = run({ '1': [], '2': [], '3': ['1'] });
  m.schedule(s, 0); // 1 and 2 start (max_parallel 2); 3 waits on 1
  m.onStarted(s, '1', { status: 'started' }, 1);
  m.onStarted(s, '2', { status: 'started' }, 1);
  m.schedule(s, 2);
  m.onAgentSpawned(s, '1', 'a1');
  // 2 is in a gate run: no agent.
  s.tickets['2']!.step = { kind: 'gates', stage: 'verify', visit: 1, launched: true, startedAt: 2 };
  s.tickets['2']!.ticket = 'group/app#2';
  s.tickets['2']!.pr = { number: 7, url: 'u', ready: false, askUser: [], gate: null, decisions: [] };

  const out = m.cancelRun(s, 10, 'command');
  assert.equal(out.ok, true);
  assert.equal(s.status, 'cancelled');
  assert.equal(s.completedAt, 10);
  assert.deepEqual(out.agents, ['a1']);
  assert.deepEqual(out.discard, [{ iid: '1', pr: false }, { iid: '2', pr: true }]);
  assert.deepEqual(out.starting, []);
  assert.deepEqual(out.unlabel, ['group/app#2']);
  for (const iid of ['1', '2', '3']) {
    assert.equal(s.tickets[iid]!.status, 'cancelled');
    assert.equal(s.tickets[iid]!.step, null);
    assert.equal(s.tickets[iid]!.history.at(-1)!.event, 'cancelled');
  }
  assert.deepEqual(s.stopQueue, []);
  // Nothing is scheduled again, and late results change nothing.
  assert.deepEqual(m.schedule(s, 11), []);
  m.onGatesFinished(s, '2', { status: 'pass', commit: 'c' }, 12);
  m.onStepError(s, '1', 'boom', 12);
  assert.equal(s.tickets['1']!.status, 'cancelled');
  assert.equal(s.tickets['2']!.status, 'cancelled');
  assert.equal(m.onAgentSpawned(s, '1', 'late'), false);
});

test('cancelRun keeps merged and dropped beads, and refuses while a merge runs', () => {
  const s = run({ '1': [], '2': [] });
  m.schedule(s, 0);
  s.tickets['1']!.status = 'merged';
  s.tickets['1']!.step = null;
  s.tickets['2']!.step = { kind: 'merge', launched: true };
  s.tickets['2']!.status = 'merging';
  const refused = m.cancelRun(s, 5, 'command');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /2 is merging/);
  assert.equal(s.status, 'running');

  s.tickets['2']!.step = null;
  s.tickets['2']!.status = 'dropped';
  const out = m.cancelRun(s, 6, 'command');
  assert.equal(out.ok, true);
  assert.deepEqual(out.discard, []);
  assert.equal(s.tickets['1']!.status, 'merged');
  assert.equal(s.tickets['2']!.status, 'dropped');
  assert.equal(m.cancelRun(s, 7, 'command').ok, false); // Already over.
});

test('cancelRun leaves a bead still being set up to its start; a paused run has nothing in flight', () => {
  const s = run({ '1': [] });
  m.schedule(s, 0); // 1 is starting, launched
  let out = m.cancelRun(s, 1, 'command');
  assert.deepEqual(out.starting, ['1']);
  assert.deepEqual(out.discard, []);

  const p = run({ '1': [] });
  m.schedule(p, 0);
  p.status = 'paused';
  out = m.cancelRun(p, 1, 'command');
  assert.deepEqual(out.starting, []);
  assert.deepEqual(out.discard, [{ iid: '1', pr: false }]);
});

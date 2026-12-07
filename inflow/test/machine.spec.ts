import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import * as m from '../hooks/core/machine.ts';
import { AGENT_SYSTEM_PROMPT, agentPrompt, beadGates, gateLines } from '../hooks/core/prompt.ts';
import { newTicket, type RunState } from '../hooks/core/state.ts';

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
  const config = validateConfig(parse(YAML)).config!;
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

test('an agent that never reports is retried once, then escalated', () => {
  const s = run({ '1': [] });
  const t = s.tickets['1']!;
  m.goTo(s, t, 'implement', 0, 'scheduler');
  m.schedule(s, 0);
  m.onAgentSpawned(s, '1', 'a1');
  m.onAgentFinished(s, 'a1', 0);
  const again = m.schedule(s, 0);
  assert.deepEqual(again, [{ kind: 'agent', iid: '1', stage: 'implement', visit: 1, nudge: true, model: 'sonnet' }]);
  assert.equal(t.visits.implement, 1, 'a retry is not a visit');
  m.onAgentSpawned(s, '1', 'a2');
  m.onAgentFinished(s, 'a2', 0);
  assert.equal(t.status, 'escalated');
  m.onAgentFinished(s, 'a1', 0);
  assert.equal(t.status, 'escalated', 'a late completion from an abandoned agent changes nothing');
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
  m.prepareResume(s);
  assert.deepEqual(kinds(m.schedule(s, 0)), ['gates:1:verify']);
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
  assert.match(p, /Implement 1 in \/repo\/.claude\/worktrees\/r1\/1\./);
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

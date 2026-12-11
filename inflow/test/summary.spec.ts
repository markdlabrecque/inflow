import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../cli/src/config.ts';
import * as m from '../hooks/core/machine.ts';
import { isHalted } from '../hooks/core/machine.ts';
import { completeText, escalationText, haltedText } from '../hooks/core/summary.ts';
import { newTicket, type RunState } from '../hooks/core/state.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

const YAML = `version: 1
defaults: { max_parallel: 3 }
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
    tickets: Object.fromEntries(Object.entries(deps).map(([id, d]) => [id, newTicket({ iid: id, ref: id, title: `T ${id}`, url: '', dependsOn: d })])),
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: 0,
    completedAt: null,
  };
}

test('isHalted: stuck beads with the rest waiting on them is halted', () => {
  const s = run({ a: [], b: ['a'] });
  s.tickets.a!.status = 'escalated';
  s.tickets.a!.stage = 'implement';
  s.tickets.a!.escalation = { reason: 'no idea', stage: 'implement', at: 1 };
  assert.equal(isHalted(s), true);
  s.tickets.a!.status = 'blocked';
  assert.equal(isHalted(s), true);
});

test('isHalted: an active, merging or dropping bead, a bead that can start, a paused or complete run is not halted', () => {
  const stuck = () => {
    const s = run({ a: [], b: ['a'], c: [] });
    s.tickets.a!.status = 'escalated';
    s.tickets.c!.status = 'merged';
    return s;
  };
  assert.equal(isHalted(stuck()), true);

  let s = stuck();
  s.tickets.c!.status = 'active';
  assert.equal(isHalted(s), false);

  s = stuck();
  s.tickets.c!.status = 'merging';
  assert.equal(isHalted(s), false);

  s = stuck();
  s.tickets.c!.status = 'dropped';
  s.tickets.c!.step = { kind: 'dropping', launched: true, started: false };
  assert.equal(isHalted(s), false);

  s = stuck();
  s.tickets.c!.status = 'waiting';
  assert.equal(isHalted(s), false);

  s = stuck();
  s.status = 'paused';
  assert.equal(isHalted(s), false);

  s = run({ a: [] });
  s.tickets.a!.status = 'merged';
  s.status = 'complete';
  assert.equal(isHalted(s), false);
  s.status = 'running';
  assert.equal(isHalted(s), false, 'nothing left to do is complete, not halted');
});

test('escalationText names the bead, stage, reason and handoff notes, and says to call run_status', () => {
  const s = run({ a: [] });
  const t = s.tickets.a!;
  t.status = 'escalated';
  t.escalation = { reason: 'no idea', stage: 'implement', at: 1 };
  const text = escalationText(s, t);
  assert.match(text.split('\n')[0]!, /^Workflow run r1: bead a \(T a\) escalated at implement\.$/);
  assert.match(text, /Reason: no idea/);
  assert.match(text, /Handoff notes: \/repo\/\.claude\/inflow-runs\/r1\/a\/handoff/);
  assert.match(text, /run_status/);
});

test('haltedText lists merged, dropped, stuck and waiting beads and asks Claude to post', () => {
  const s = run({ a: [], b: [], c: ['a'], d: [], e: ['d'] });
  s.tickets.a!.status = 'escalated';
  s.tickets.a!.escalation = { reason: 'no idea', stage: 'implement', at: 1 };
  s.tickets.b!.status = 'merged';
  s.tickets.b!.mergeCommit = 'abcdef123456789';
  s.tickets.b!.warnings.push('cleanup failed');
  // Built through the machine: blocking clears the bead's stage, so the summary reads it from history.
  s.tickets.d!.stage = 'review';
  m.escalate(s, s.tickets.d!, 'unsure', 1, 'agent');
  assert.ok(m.resolve(s, 'd', { kind: 'block', reason: 'needs a person' }, 2, 'main').ok);
  assert.equal(s.tickets.d!.status, 'blocked');
  assert.equal(s.tickets.d!.stage, null);
  const text = haltedText(s);
  assert.equal(text.split('\n')[0], 'Workflow run r1 has halted: nothing is running and nothing else can start.');
  assert.match(text, /- merged b T b as abcdef1234/);
  assert.match(text, /- stuck a T a: escalated at implement\. Reason: no idea\. Handoff notes: .*\/a\/handoff/);
  assert.match(text, /- stuck d T d: blocked at review\. Reason: needs a person\./);
  assert.match(text, /- waiting c T c: waiting on a/);
  assert.match(text, /b: cleanup failed/);
  assert.match(text, /call run_status/);
  assert.match(text, /retry with guidance, go to a stage, block it, or drop it/);
  assert.match(text, /Post a short summary/);
  assert.match(text, /resolve tool/);
});

test('haltedText names the stage of a bead a stage outcome routed to blocked', () => {
  const s = run({ a: [] });
  m.goTo(s, s.tickets.a!, 'review', 1, 'scheduler');
  m.goTo(s, s.tickets.a!, 'blocked', 2, 'agent', 'cannot proceed');
  assert.equal(s.tickets.a!.stage, null);
  assert.match(haltedText(s), /- stuck a T a: blocked at review\. Reason: cannot proceed\./);
});

test('completeText lists merged, dropped and warnings, the plan note, and asks Claude to post', () => {
  const s = run({ a: [], b: [] });
  s.tickets.a!.status = 'merged';
  s.tickets.a!.mergeCommit = 'abcdef123456789';
  s.tickets.a!.warnings.push('label failed');
  s.tickets.b!.status = 'dropped';
  const text = completeText(s, 'Plan p is closed: every bead merged.');
  assert.match(text, /^Workflow run r1 is complete\. main has been updated locally and nothing was pushed\./);
  assert.match(text, /- merged a T a as abcdef1234/);
  assert.match(text, /- dropped b T b; its branch .*\/b was kept/);
  assert.match(text, /a: label failed/);
  assert.match(text, /Plan p is closed/);
  assert.match(text, /Dropped beads stay open/);
  assert.match(text, /Post a short summary/);
});

test('completeText and haltedText list a worktree that is still kept, with its path and reason', () => {
  const s = run({ a: [] });
  s.tickets.a!.status = 'merged';
  s.tickets.a!.mergeCommit = 'abcdef123456789';
  s.tickets.a!.keptWorktree = { path: '/repo/.claude/worktrees/r1/a', reason: 'kept: ?? scratch.txt', keepBranch: false };
  assert.match(completeText(s, ''), /Warnings:\n- a: worktree kept at \/repo\/\.claude\/worktrees\/r1\/a: kept: \?\? scratch\.txt/);
  assert.match(haltedText(s), /a: worktree kept at \/repo\/\.claude\/worktrees\/r1\/a/);
  s.tickets.a!.keptWorktree = null;
  assert.doesNotMatch(completeText(s, ''), /worktree kept/);
});

test('completeText with pull requests on names the pushed branch and the final pull request or the closed tickets', () => {
  const s = run({ a: [] });
  s.tickets.a!.status = 'merged';
  s.tickets.a!.mergeCommit = 'abcdef123456789';
  const url = 'https://github.com/o/r/pull/20';
  const opened = completeText(s, '', { status: 'pull_request', branch: 'feat', url, created: true, closes: ['o/r#1', 'o/r#2'] });
  assert.match(opened, /^Workflow run r1 is complete\. feat has been pushed to origin\./);
  assert.doesNotMatch(opened, /nothing was pushed/);
  assert.match(opened, new RegExp(`Final pull request: ${url} \\(opened\\)`));
  assert.match(opened, /It closes: o\/r#1, o\/r#2\./);
  assert.match(completeText(s, '', { status: 'pull_request', branch: 'feat', url, created: false, closes: [] }), /section was added to the one already open[\s\S]*It closes no ticket/);
  const closed = completeText(s, '', { status: 'closed', branch: 'main', closed: ['o/r#1'], alreadyClosed: ['o/r#2'] });
  assert.match(closed, /main has been pushed to origin\. No pull request was opened/);
  assert.match(closed, /Closed tickets: o\/r#1/);
  assert.match(closed, /Already closed, left alone: o\/r#2/);
  assert.match(completeText(s, '', { status: 'nothing' }), /No bead merged, so no pull request was opened and no ticket was closed\./);
});

test('completeText says what was not done and where the text is when the final step failed', () => {
  const s = run({ a: [] });
  s.tickets.a!.status = 'merged';
  const failed = completeText(s, '', { status: 'failed', branch: 'feat', notDone: 'the final pull request was not opened: HTTP 502', file: '/repo/.claude/inflow-runs/r1/final-pr.md', closed: ['o/r#1'] });
  assert.match(failed, /Not done after three tries: the final pull request was not opened: HTTP 502/);
  assert.match(failed, /The title and text to use are in \/repo\/\.claude\/inflow-runs\/r1\/final-pr\.md/);
  assert.match(failed, /Closed before the failure: o\/r#1/);
  assert.match(failed, /main has been updated locally, and origin does not have all of it yet\./);
  assert.doesNotMatch(failed, /nothing was pushed/);
  const pushed = completeText(s, '', { status: 'failed', branch: 'feat', notDone: 'x', file: '/f', closed: [], pushed: true, retried: true });
  assert.match(pushed, /main has been pushed to origin\./);
  const unchecked = completeText(s, '', { status: 'failed', branch: 'main', notDone: 'x', file: '/f', closed: [], pushed: null, retried: true });
  assert.match(unchecked, /main was pushed to origin after each merge; origin could not be checked now\./);
  assert.doesNotMatch(unchecked, /does not have all|nothing was pushed/);
  const unrun = completeText(s, '', { status: 'failed', branch: null, notDone: 'could not run', file: null });
  assert.match(unrun, /no text was saved/);
  assert.match(unrun, /main has been pushed to origin\./);
  assert.doesNotMatch(unrun, /nothing was pushed|after three tries/);
  assert.match(completeText(s, '', { status: 'failed', branch: 'feat', notDone: 'gh is missing', file: '/f', closed: [], pushed: true, retried: false }), /Not done: gh is missing/);
});

test('completeText without the setting still says nothing was pushed', () => {
  const s = run({ a: [] });
  assert.match(completeText(s, ''), /has been updated locally and nothing was pushed\./);
  assert.match(completeText(s, '', null), /nothing was pushed/);
});

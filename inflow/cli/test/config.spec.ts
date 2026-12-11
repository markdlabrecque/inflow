import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateConfig } from '../src/config.ts';
import { INFLOW_YAML } from './helpers.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

const PRD_EXAMPLE = `
version: 1
defaults: { model: sonnet, effort: medium, max_parallel: 3, stage_timeout: 30m, max_visits: 5 }
tracker:
  provider: auto
  labels: { in_progress: "inflow::in-progress", done: "inflow::done" }
worktree: { root: .claude/worktrees, setup: "./scripts/wt-setup.sh", teardown: "./scripts/wt-teardown.sh" }
branch_prefix: inflow
gates:
  test: "npm test"
  lint: "npm run lint"
  types: { run: "npx tsc --noEmit", timeout: 10m }
start: plan
stages:
  plan:
    mission: |
      Read {{bead_file}}. Write an implementation plan into your report summary.
    model: opus
    effort: high
    tools: [Read, Grep, Glob, Write]
    next: implement
  implement:
    mission: |
      Implement the plan from the notes of earlier stages. Commit on {{branch}}.
      If {{last_failure}} is set, fix what it describes first.
    tools: [Read, Grep, Glob, Edit, Write, Bash]
    next: verify
  verify:
    gates: [test, lint, types]
    outcomes: { pass: review, fail: implement }
    max_visits: 3
    on_exhausted: escalate
  review:
    mission: Review the diff on {{branch}} against {{bead_file}} and the plan.
    model: opus
    effort: high
    tools: [Read, Grep, Glob, Bash]
    outcomes: { approve: merge, changes: implement }
merge:
  required_gates: [test, lint, types]
  on_gate_fail: implement
  message: "Merge {{bead.id}}: {{bead.title}}"
resolve_conflicts: { model: sonnet, effort: high }
`;

const validate = (yaml: string) => validateConfig(parse(yaml), TEST_BASE);
const paths = (yaml: string) => validate(yaml).errors.map((e) => `${e.path}: ${e.message}`);
/** Apply a change to the test workflow and return the error paths. */
const withChange = (from: string, to: string) => {
  assert.ok(INFLOW_YAML.includes(from), `fixture does not contain ${from}`);
  return paths(INFLOW_YAML.replace(from, to));
};

test('the PRD example is valid and normalized', () => {
  const r = validate(PRD_EXAMPLE);
  assert.deepEqual(r.errors, []);
  const c = r.config!;
  assert.equal(c.gates.types!.timeoutMs, 10 * 60_000);
  assert.equal(c.gates.test!.timeoutMs, 30 * 60_000);
  const implement = c.stages.implement!;
  assert.equal(implement.kind, 'agent');
  if (implement.kind === 'agent') {
    assert.equal(implement.model, 'sonnet');
    assert.equal(implement.effort, 'medium');
    assert.equal(implement.next, 'verify');
    assert.equal(implement.onExhausted, 'escalate');
  }
  assert.equal(c.stages.verify!.maxVisits, 3);
  assert.deepEqual(c.merge.requiredGates, ['test', 'lint', 'types']);
  assert.equal(c.resolveConflicts.effort, 'high');
});

test('defaults fill in what the file leaves out', () => {
  const c = validate(INFLOW_YAML).config!;
  assert.equal(c.defaults.maxParallel, 2);
  assert.equal(c.defaults.maxVisits, 5);
  assert.equal(c.tracker.provider, 'auto');
  assert.equal(c.branchPrefix, 'inflow');
  assert.equal(c.worktree.root, '/repo-worktrees');
  assert.deepEqual(c.merge.requiredGates, ['test', 'lint']);
  assert.equal(c.merge.message, 'Merge {{bead.id}}: {{bead.title}}');
  const review = c.stages.review!;
  assert.ok(review.kind === 'agent' && review.tools === null);
});

test('reserved stage names are refused', () => {
  assert.ok(withChange('  review:\n', '  merge:\n').some((e) => e.startsWith('stages.merge: "merge" is reserved')));
});

test('escalate cannot be declared as an outcome', () => {
  assert.ok(withChange('approve: merge,', 'escalate: merge, approve: merge,').some((e) => e.includes('escalate is built in')));
});

test('unknown routing targets are refused', () => {
  assert.ok(withChange('next: verify', 'next: verifyy').some((e) => e.startsWith('stages.implement.next: unknown target')));
  assert.ok(withChange('changes: implement', 'changes: nowhere').some((e) => e.startsWith('stages.review.outcomes.changes')));
});

test('a stage needs exactly one of next and outcomes', () => {
  assert.ok(withChange('    next: verify\n', '    next: verify\n    outcomes: { a: verify }\n').includes('stages.implement: needs exactly one of next or outcomes'));
  assert.ok(withChange('    next: verify\n', '').includes('stages.implement: needs exactly one of next or outcomes'));
});

test('gate stages need exactly pass and fail', () => {
  assert.ok(withChange('{ pass: review, fail: implement }', '{ pass: review }').some((e) => e.includes('exactly the outcomes pass and fail')));
});

test('unknown gates are refused in stages and merge', () => {
  assert.ok(withChange('gates: [test, lint]', 'gates: [test, typo]').includes('stages.verify.gates: unknown gate "typo"'));
  assert.ok(withChange('  on_gate_fail: implement', '  on_gate_fail: implement\n  required_gates: [nope]').includes('merge.required_gates: unknown gate "nope"'));
});

test('every stage must be able to reach merge', () => {
  const errors = withChange('approve: merge', 'approve: implement');
  for (const s of ['implement', 'verify', 'review']) assert.ok(errors.includes(`stages.${s}: no route from this stage leads to merge`), s);
});

test('a stage nothing routes to is a warning, not an error', () => {
  const r = validate(INFLOW_YAML.replace('merge:\n  on_gate_fail', '  extra:\n    mission: hi\n    next: merge\nmerge:\n  on_gate_fail'));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, [{ path: 'stages.extra', message: 'no route reaches this stage' }]);
});

test('model, effort and duration values are checked', () => {
  assert.ok(withChange('model: opus', 'model: gpt-5').some((e) => e.startsWith('stages.review.model')));
  assert.ok(withChange('model: opus', 'model: claude-opus-5-5').length === 0);
  assert.ok(withChange('effort: high', 'effort: extreme').some((e) => e.startsWith('stages.review.effort')));
  assert.ok(withChange('max_parallel: 2', 'max_parallel: 2\n  stage_timeout: 30 minutes').some((e) => e.startsWith('defaults.stage_timeout')));
  assert.ok(withChange('max_visits: 3', 'max_visits: 0').some((e) => e.startsWith('stages.verify.max_visits')));
});

test('tracker is optional, its labels default, and they must differ', () => {
  assert.ok(withChange('done: "inflow::done"', 'done: "inflow::in-progress"').includes('tracker.labels: in_progress and done must be different labels'));
  const start = INFLOW_YAML.indexOf('tracker:');
  const end = INFLOW_YAML.indexOf('gates:');
  const r = validate(INFLOW_YAML.slice(0, start) + INFLOW_YAML.slice(end));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.config!.tracker.labels, { inProgress: 'inflow::in-progress', done: 'inflow::done' });
});

test('stages.implement.model is recorded as set only when the file sets it', () => {
  const c = validate(INFLOW_YAML).config!;
  assert.ok(c.stages.implement!.kind === 'agent' && c.stages.implement!.modelSet === false);
  assert.ok(c.stages.review!.kind === 'agent' && c.stages.review!.modelSet === true);
  const inherit = validate(INFLOW_YAML.replace('    next: verify', '    model: inherit\n    next: verify')).config!;
  assert.ok(inherit.stages.implement!.kind === 'agent' && inherit.stages.implement!.modelSet === true);
});

test('a config with no implement stage warns that bead models are not used', () => {
  const r = validate(INFLOW_YAML.replace(/implement/g, 'build'));
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => w.path === 'stages' && /no agent stage named "implement"/.test(w.message)));
});

test('unknown template variables and keys are refused', () => {
  assert.ok(withChange('Review {{branch}}.', 'Review {{brnch}}.').includes('stages.review.mission: unknown template variable {{brnch}}'));
  assert.ok(withChange('    model: opus\n', '    modle: opus\n').includes('stages.review.modle: unknown key'));
});

test('on_gate_fail is required when gates guard the merge', () => {
  assert.ok(withChange('merge:\n  on_gate_fail: implement\n', '').includes('merge.on_gate_fail: is required when any gate must pass before merging'));
});

test('worktree root: ~ is the home folder, relative paths start at the repository, absolute paths are kept', () => {
  const root = (r: string) => validate(INFLOW_YAML.replace('start: implement', `worktree: { root: "${r}" }\nstart: implement`)).config!.worktree.root;
  assert.equal(root('~'), '/home/me');
  assert.equal(root('~/worktrees/app/'), '/home/me/worktrees/app');
  assert.equal(root('/srv/wt'), '/srv/wt');
  assert.equal(root('../outside'), '/outside');
  assert.equal(root('.claude/worktrees'), '/repo/.claude/worktrees');
});

test('worktree root refuses another user\'s home and the repository itself', () => {
  for (const r of ['~bob/wt', '.', '/repo/']) {
    assert.ok(withChange('start: implement', `worktree: { root: "${r}" }\nstart: implement`).some((e) => e.startsWith('worktree.root')), r);
  }
});

test('pull_requests defaults: off, 30m, replaces review when it is an agent stage', () => {
  const c = validate(INFLOW_YAML).config!;
  assert.deepEqual(c.pullRequests, { enabled: false, replaces: 'review', ciTimeoutMs: 30 * 60_000 });
  const none = validate(INFLOW_YAML.replace(/review/g, 'check')).config!;
  assert.equal(none.pullRequests.replaces, null);
});

test('pull_requests accepts enabled, replaces and ci_timeout', () => {
  const c = validate(`${INFLOW_YAML}pull_requests: { enabled: true, replaces: review, ci_timeout: 45m }\n`).config!;
  assert.deepEqual(c.pullRequests, { enabled: true, replaces: 'review', ciTimeoutMs: 45 * 60_000 });
});

test('pull_requests.replaces must be an agent stage other than start or implement', () => {
  const errs = (replaces: string) => paths(`${INFLOW_YAML}pull_requests: { replaces: ${replaces} }\n`).filter((e) => e.startsWith('pull_requests'));
  assert.equal(errs('review').length, 0);
  assert.equal(errs('verify').length, 1);
  assert.equal(errs('nowhere').length, 1);
  assert.equal(errs('implement').length, 1);
  assert.equal(errs('merge').length, 1);
  assert.equal(paths(`${INFLOW_YAML.replace('start: implement', 'start: review')}pull_requests: { replaces: review }\n`).filter((e) => e.startsWith('pull_requests')).length, 1);
  assert.ok(paths(`${INFLOW_YAML}pull_requests: { enabled: maybe }\n`).some((e) => e.startsWith('pull_requests.enabled')));
  assert.ok(paths(`${INFLOW_YAML}pull_requests: { nope: 1 }\n`).includes('pull_requests.nope: unknown key'));
});

test('a stage named pull_request is refused only while pull_requests is enabled', () => {
  const withStage = (on: boolean) =>
    paths(`${INFLOW_YAML.replace('  review:\n', '  pull_request:\n    mission: x\n    outcomes: { ok: merge }\n  review:\n')}pull_requests: { enabled: ${on} }\n`);
  assert.deepEqual(withStage(false), []);
  assert.ok(withStage(true).some((e) => e.startsWith('stages.pull_request')));
});

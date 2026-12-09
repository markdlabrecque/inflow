import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { adoptPushed } from '../src/pr/adopt.ts';
import { driveBead, judge, renderIntent, type DriveOptions } from '../src/pr/drive.ts';
import { readChecks } from '../src/pr/github.ts';
import { gateStep, isActive, overriddenSteps, parseStatus, uncheckedRepair, type Finding, type NoMistakesRun, type Round } from '../src/pr/no-mistakes.ts';
import { commitFile, runInflow, sh } from './helpers.ts';
import { BEAD, BRANCH, pr, PR_URL, RUN, setup, statusText } from './pr-helpers.ts';

type Setup = Awaited<ReturnType<typeof setup>>;
const drive = (s: Setup, more: Partial<DriveOptions> = {}) => driveBead({ ...s.args, integrationBranch: 'main', pollMs: 5, settleMs: 0, maxMs: 20_000, ...more });
const runs = (s: Setup) => s.calls().filter((c) => c.startsWith('axi run '));
const CI_RUNNING = { ci: 'running' };
const running = [{ name: 'test', status: 'IN_PROGRESS', conclusion: '' }];

test('parseStatus reads the branch run and ignores another branch', () => {
  const other = 'other_branch_run:\n  id: "other"\n  status: running\n  steps[1]{step,status,findings,duration_ms}:\n    review,failed,0,1\n';
  const { run, recoverCustody } = parseStatus(statusText({ head: 'abc1234', awaiting: 'parked 12s', steps: { review: 'awaiting_approval', test: 'pending' } }, other));
  assert.equal(run!.id, 'nm-1');
  assert.equal(run!.status, 'running');
  assert.equal(run!.head, 'abc1234');
  assert.equal(run!.prUrl, PR_URL);
  assert.equal(run!.awaiting, 'parked 12s');
  assert.equal(run!.outcome, null);
  assert.equal(run!.steps.length, 9);
  assert.equal(gateStep(run!), 'review');
  assert.equal(recoverCustody, false);
  assert.equal(parseStatus(statusText(null, other)).run, null);
  const ended = parseStatus(statusText({ status: 'cancelled', outcome: 'cancelled', extra: 'next: recover_custody' }));
  assert.equal(ended.run!.outcome, 'cancelled');
  assert.equal(isActive(ended.run!), false);
  assert.equal(ended.recoverCustody, true);
  for (const status of ['handed_off', 'checks_passed', 'ci_monitor_interrupted']) assert.equal(isActive(parseStatus(statusText({ status })).run!), false, status);
});

test('readChecks: pending, failing, and a cancelled run replaced by a later one', () => {
  const run = (conclusion: string, startedAt: string, status = 'COMPLETED') => ({ name: 'test', workflowName: 'CI', status, conclusion, startedAt });
  const states = (rollup: object[]) => readChecks(rollup).map((c) => c.state);
  assert.deepEqual(states([run('CANCELLED', '1'), run('SUCCESS', '2')]), ['pass']);
  assert.deepEqual(states([run('CANCELLED', '1')]), ['fail']);
  assert.deepEqual(states([run('FAILURE', '1'), run('SUCCESS', '2')]), ['fail', 'pass']);
  assert.deepEqual(states([run('', '1', 'QUEUED'), run('SKIPPED', '1')]), ['pending', 'pass']);
  assert.deepEqual(states([{ context: 'a', state: 'PENDING' }, { context: 'b', state: 'ERROR' }, { context: 'c', state: 'SUCCESS' }]), ['pending', 'fail', 'pass']);
});

test('the intent names the ticket without a closing keyword, and asks for a picture only when marked', () => {
  const b = { id: BEAD, title: 'Fix #3 again', scope: 'Closes owner/app#4, resolves: https://github.com/owner/app/issues/5. Fix the 2 bugs.', acceptance: '- ok', ticketUrl: 'https://github.com/owner/app/issues/12' };
  const text = renderIntent(b, 'dev');
  assert.match(text, /^# see #3 again/);
  assert.match(text, /see owner\/app#4, see https:\S+5\. Fix the 2 bugs/);
  assert.match(text, /^Ticket: https:\/\/github.com\/owner\/app\/issues\/12$/m);
  assert.match(text, /goes into dev/);
  assert.doesNotMatch(text, /screenshot|video/);
  assert.match(renderIntent({ ...b, meta: { visual: 'video' } }, 'dev'), /include a video/);
});

test('a clean pass is ready, through the CLI', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, outcome: 'checks-passed' }), prs: [pr(s.head)] }] });
  const r = runInflow(['pr', 'drive', '--run-id', RUN, '--bead', BEAD, '--integration-branch', 'main', '--ci-timeout-ms', '60000'], { cwd: s.repo });
  assert.deepEqual(r.json, { ok: true, status: 'ready', number: 7, url: PR_URL, head: s.head });
  assert.deepEqual(runs(s), [`axi run --base-branch main --intent-file ${join(s.dir, 'intent.md')} --wait 10s`]);
  assert.ok(!s.calls().some((c) => /--yes|--skip|--closes/.test(c)));
  assert.match(readFileSync(join(s.dir, 'intent.md'), 'utf8'), /include a screenshot/);
  assert.match(s.calls('gh')[0]!, new RegExp(`--repo github.com/owner/app --head ${BRANCH} --base main --state all`));
  const rec = s.record();
  assert.deepEqual([rec.number, rec.url, rec.runId, rec.submittedHead, rec.readyHead, rec.knownHeads], [7, PR_URL, 'nm-1', s.head, s.head, [s.head]]);
  const bad = runInflow(['pr', 'drive', '--run-id', RUN, '--bead', BEAD, '--integration-branch', 'main', '--ci-timeout-ms', '0'], { cwd: s.repo });
  assert.equal(bad.json.error.kind, 'bad_argument');
});

test('a gate gives the step and the last round of findings, and a second call rejoins', async () => {
  const s = await setup();
  const finding = { id: 'f2', action: 'ask-user', severity: 'high', file: 'a', line: 1, description: 'd' };
  s.script({
    after: [{ status: statusText({ head: s.head, pr: '', awaiting: 'parked 1s', steps: { review: 'awaiting_approval', test: 'pending', pr: 'pending', ci: 'pending' } }), prs: [] }],
    rounds: { rounds: [{ round: 2, findings: [finding] }, { round: 1, findings: [] }] },
  });
  const want = { status: 'gate', step: 'review', round: 2, findings: [finding], noMistakesRun: 'nm-1', head: s.head, url: null };
  assert.deepEqual(await drive(s), want);
  assert.deepEqual(await drive(s), want);
  assert.equal(runs(s).length, 1);
});

test('rejoins a run started by a call that died, and one whose pr.json is gone', async () => {
  for (const lost of [false, true]) {
    const s = await setup();
    const fixed = s.push();
    s.script({ before: { status: statusText({ head: fixed, outcome: 'checks-passed' }), prs: [pr(fixed)] } });
    if (!lost) s.writeRecord({ submittedHead: s.head, runId: null });
    const r = await drive(s);
    assert.deepEqual(r, { status: 'ready', number: 7, url: PR_URL, head: fixed });
    assert.equal(runs(s).length, 0);
  }
});

test('a new commit is never skipped: a run and pull request on an older head lead to a new run', async () => {
  for (const status of ['running', 'completed']) {
    const s = await setup();
    const old = s.head;
    sh(s.worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
    const next = commitFile(s.worktree, 'page.txt', 'two\n');
    s.writeRecord({ submittedHead: old, runId: 'nm-1', knownHeads: [old] });
    s.script({
      before: { status: statusText({ status, head: old, outcome: 'checks-passed' }), prs: [pr(old)] },
      after: [{ status: statusText({ id: 'nm-2', head: next, outcome: 'checks-passed' }), prs: [pr(next)] }],
    });
    assert.equal((await drive(s) as any).head, next);
    assert.equal(runs(s).length, 1);
  }
});

test('a worktree that diverged from the pushed commits is refused before a run starts', async () => {
  const s = await setup();
  const fixed = s.push();
  s.writeRecord({ runId: 'nm-1', knownHeads: [s.head] });
  commitFile(s.worktree, 'mine.txt', 'x');
  s.script({ before: { status: statusText({ head: fixed }), prs: [pr(fixed)] } });
  await assert.rejects(drive(s), (e: any) => e.kind === 'unseen_work');
  assert.equal(runs(s).length, 0);
});

test('after --end-run recovered unpushed commits, drive starts a run on them and on a new commit', async () => {
  for (const more of [false, true]) {
    const s = await setup();
    const { rebased } = s.unpushedRun();
    adoptPushed({ ...s.args, endRun: true, pollMs: 1 });
    const head = more ? commitFile(s.worktree, 'next.txt', 'x') : rebased;
    const ended = { status: statusText({ id: 'nm-2', status: 'cancelled', head: rebased, outcome: 'cancelled' }), prs: [pr(s.head)] };
    rmSync(join(process.env.PATH!.split(':')[0]!, 'live'));
    s.script({ before: ended, after: [{ status: statusText({ id: 'nm-3', head, outcome: 'checks-passed' }), prs: [pr(head)] }] });
    assert.deepEqual(await drive(s), { status: 'ready', number: 7, url: PR_URL, head });
    assert.equal(runs(s).length, 1);
    assert.equal(s.record().submittedHead, head);
    assert.equal(sh(s.worktree, 'rev-parse', 'HEAD'), head);
  }
});

test('uncommitted changes stop a start', async () => {
  const s = await setup();
  writeFileSync(join(s.worktree, 'page.txt'), 'edited');
  await assert.rejects(drive(s), (e: any) => e.kind === 'uncommitted_changes');
  assert.equal(runs(s).length, 0);
});

test('a conflict that clears: waits for the push of a run still working, even long after CI passed', async () => {
  const s = await setup();
  const rebased = s.push({ rebase: true });
  s.writeRecord({ runId: 'nm-1', knownHeads: [s.head], ciHead: s.head, ciSince: 1, ciPassedHead: s.head });
  const conflict = { status: statusText({ head: s.head, steps: CI_RUNNING }), prs: [pr(s.head, { mergeable: 'CONFLICTING' })] };
  s.script({ before: conflict, after: [conflict, conflict, { status: statusText({ head: rebased, outcome: 'checks-passed' }), prs: [pr(rebased)] }] });
  writeFileSync(join(s.bin, 'live'), '');
  sh(s.repo, 'fetch', '-q', 'origin');
  sh(s.bare, 'update-ref', 'refs/heads/main', sh(s.repo, 'rev-parse', `${rebased}~2`));
  assert.equal((await drive(s) as any).head, rebased);
  assert.equal(runs(s).length, 0);
  assert.ok(s.record().knownHeads.includes(rebased));
});

/** Change a stand-in script. */
function edit(s: Setup, name: 'gh' | 'no-mistakes', from: string, to: string) {
  const file = join(s.bin, name);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes(from));
  writeFileSync(file, text.replace(from, () => to));
}
const watching = (head: string, more = {}) => ({ status: statusText({ head, steps: CI_RUNNING, ...more }), prs: [pr(head)] });
const handedOff = (head: string, more = {}) => ({ status: statusText({ head, outcome: 'handed-off', ...more }), prs: [pr(head)] });
const handoffs = (s: Setup) => s.calls().filter((c) => c === 'axi handoff').length;

test('a green pull request shows no outcome: it is handed off, after a refusal again, and then ready', async () => {
  const s = await setup();
  s.script({ after: [watching(s.head)], refuseHandoffs: 1, handoff: handedOff(s.head) });
  assert.deepEqual(await drive(s), { status: 'ready', number: 7, url: PR_URL, head: s.head });
  assert.equal(handoffs(s), 2);
  // A second call finds the ended run and starts nothing.
  assert.equal((await drive(s)).status, 'ready');
  assert.deepEqual([handoffs(s), runs(s).length], [2, 1]);
});

test('a refused handoff counts towards ci_timeout although CI passed; one that works does not time out', async () => {
  const s = await setup();
  s.script({ after: [watching(s.head)], refuseHandoffs: 1000 });
  const r = await drive(s, { ciTimeoutMs: 40 });
  assert.equal(s.record().ciPassedHead, s.head);
  assert.ok(r.status === 'timed_out' && /hand off the pull request \(it said: CI checks are not green\)/.test(r.waitingFor), JSON.stringify(r));
  writeFileSync(join(s.bin, 'refuse-handoff'), '');
  s.script({ after: [watching(s.head)], handoff: handedOff(s.head) });
  assert.equal((await drive(s, { ciTimeoutMs: 1 })).status, 'ready');
});

test('a handed-off commit without the latest main is a recheck, and the next call starts a new run', async () => {
  const s = await setup();
  const rebased = s.push({ rebase: true });
  const moved = sh(s.bare, 'rev-parse', `${rebased}~2`);
  s.script({
    after: [watching(s.head)],
    handoff: { ...handedOff(s.head), prs: [pr(s.head, { mergeable: 'CONFLICTING' })] },
    next: { after: [watching(rebased, { id: 'nm-2' })], handoff: handedOff(rebased, { id: 'nm-2' }) },
  });
  sh(s.bare, 'update-ref', '-d', `refs/heads/${BRANCH}`);
  sh(s.bare, 'update-ref', 'refs/heads/main', moved);
  const r = await drive(s);
  assert.ok(r.status === 'recheck' && /main moved/.test(r.reason), JSON.stringify(r));
  assert.equal(s.record().readyHead, null);
  // The new run rebases and pushes.
  edit(s, 'no-mistakes', `rm -f "${s.bin}/handed"`, `git -C "${s.bare}" update-ref refs/heads/${BRANCH} ${rebased}; rm -f "${s.bin}/handed"`);
  assert.deepEqual([(await drive(s) as any).head, runs(s).length], [rebased, 2]);
});

test('a commit pushed to the pull request after the run ended is a recheck, before GitHub shows it', async () => {
  const s = await setup();
  const late = s.push();
  s.writeRecord({ knownHeads: [s.head] });
  sh(s.bare, 'update-ref', `refs/heads/${BRANCH}`, s.head);
  s.script({ after: [watching(s.head)], handoff: handedOff(s.head) });
  edit(s, 'no-mistakes', `touch "${s.bin}/handed"`, `git -C "${s.bare}" update-ref refs/heads/${BRANCH} ${late}; touch "${s.bin}/handed"`);
  const r = await drive(s);
  assert.ok(r.status === 'recheck' && /branch is at/.test(r.reason), JSON.stringify(r));
});

test('a CI repair with one ci round and no test after it is a recheck; the new run on the same commit is not', async () => {
  const s = await setup();
  const round = (created_at: number, ids: string[] = []) => ({ rounds: [{ round: 1, created_at, findings: ids.map((id) => ({ id, action: 'auto-fix', severity: 'high', description: 'CI failed' })), selected_finding_ids: ids }] });
  writeFileSync(join(s.bin, 'rounds-test'), JSON.stringify(round(1796766403)));
  writeFileSync(join(s.bin, 'rounds-ci'), JSON.stringify(round(1796766481, ['ci-1'])));
  // "axi run" starts a full run although neither branch moved, and its rounds replace the old ones.
  s.script({ after: [watching(s.head)], handoff: handedOff(s.head), next: { after: [watching(s.head, { id: 'nm-2' })], handoff: handedOff(s.head, { id: 'nm-2' }) } });
  const r = await drive(s);
  assert.ok(r.status === 'recheck' && /repaired CI/.test(r.reason), JSON.stringify(r));
  assert.deepEqual([(await drive(s) as any).head, runs(s).length], [s.head, 2]);
});

test('uncheckedRepair: compares times, and counts as unchecked without them', () => {
  const ci = (created_at?: number, ids = ['c']) => [{ round: 1, findings: [], selected_finding_ids: ids, created_at }];
  const t = [{ round: 1, findings: [], created_at: 1796766403 }];
  assert.equal(uncheckedRepair(ci(1796766481), t), true);
  assert.equal(uncheckedRepair(ci(1796766403), t), true, 'the same second says nothing');
  assert.equal(uncheckedRepair(ci(1796766300), t), false);
  assert.equal(uncheckedRepair(ci(1796766481, []), t), false);
  assert.equal(uncheckedRepair(ci(), t), true);
  assert.equal(uncheckedRepair(ci(1796766300), []), true);
});

test('overriddenSteps: the reasons, an approved lint failure with a blank action, and one entry per step', () => {
  const f = (id: string, action: Finding['action'] = '') => ({ id, action, severity: 'high', description: `${id} failed` });
  const declined = (...findings: Finding[]) => [{ round: 2, findings, selected_finding_ids: [], selection_source: 'user_declined' }];
  const run = (more = {}) => parseStatus(statusText({ head: 'a'.repeat(40), outcome: 'handed-off', ...more })).run!;
  const steps = (r: NoMistakesRun, rounds: Record<string, Round[]>) => overriddenSteps(r, (x) => rounds[x] ?? []).map((o) => [o.step, o.round, o.reason]);
  assert.deepEqual(steps(run(), { lint: declined(f('lint-1')), review: declined(f('r', 'ask-user')), document: declined(f('d', 'no-op')) }), [['lint', 2, null]]);
  assert.deepEqual(steps(run(), { test: [...declined(f('t')), { round: 3, findings: [] }] }), [], 'only the last round counts');
  assert.deepEqual(steps(run(), { ci: [{ round: 1, findings: [f('c')], selected_finding_ids: ['c'] }] }), []);
  const both = parseStatus(statusText({ head: 'a'.repeat(40), outcome: 'passed-with-override', extra: 'ci_override_reason: "CI is down"' }).replace('  steps[', '  test_override_reason: "flaky, known"\n  steps[')).run!;
  assert.deepEqual(steps(both, { test: declined(f('t')) }), [['test', 2, 'flaky, known'], ['ci', 0, 'CI is down']]);
  assert.deepEqual(steps(run({ outcome: 'passed-with-override' }), {}), [['override', 0, null]], 'nothing shows what was overridden');
  assert.deepEqual(steps(run(), {}), []);
});

test('ready lists a failed step that was let through, also when the run was handed off', async () => {
  const s = await setup();
  writeFileSync(join(s.bin, 'rounds-lint'), JSON.stringify({ rounds: [{ round: 1, findings: [{ id: 'lint-1', action: 'ask-user', severity: 'high', description: 'lint failed' }], selected_finding_ids: [], selection_source: 'user_declined' }] }));
  s.script({ after: [watching(s.head)], handoff: handedOff(s.head) });
  assert.deepEqual(await drive(s), { status: 'ready', number: 7, url: PR_URL, head: s.head, overrides: [{ step: 'lint', round: 1, runId: 'nm-1', head: s.head, reason: null, description: 'lint failed' }] });
});

test('an approved ci step with a failing check fails; once the check passes, the same run is ready', async () => {
  const s = await setup();
  const status = statusText({ head: s.head, outcome: 'passed-with-override', extra: 'ci_override_reason: "known"' });
  const red = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }];
  s.script({ after: [{ status, prs: [pr(s.head, { statusCheckRollup: red })] }] });
  const r = await drive(s);
  assert.ok(r.status === 'failed' && /checks failed: test\. Approving .* does not replace them/.test(r.reason), JSON.stringify(r));
  writeFileSync(join(s.bin, 'prs-1'), JSON.stringify([pr(s.head)]));
  const again = await drive(s);
  assert.ok(again.status === 'ready' && again.overrides?.[0]?.step === 'ci', JSON.stringify(again));
  assert.equal(runs(s).length, 1);
});

test('CI that never starts times out, and so does a rejoin', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, steps: CI_RUNNING }), prs: [pr(s.head, { statusCheckRollup: [] })] }] });
  const r = await drive(s, { ciTimeoutMs: 40 });
  assert.ok(r.status === 'timed_out' && /requires an open PR/.test(r.waitingFor), JSON.stringify(r));
  const again = Date.now();
  assert.equal((await drive(s, { ciTimeoutMs: 40, pollMs: 10_000 })).status, 'timed_out');
  assert.ok(Date.now() - again < 5000);
  assert.equal(runs(s).length, 1);
});

test('the CI limit starts over for a new head and does not count an earlier run', async () => {
  const s = await setup();
  sh(s.worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  s.writeRecord({ runId: 'nm-1', knownHeads: [s.head], ciHead: s.head, ciSince: 1 });
  const next = s.push();
  sh(s.bare, 'update-ref', `refs/heads/${BRANCH}`, s.head);
  s.script({
    before: { status: statusText({ status: 'failed', head: s.head, outcome: 'failed' }), prs: [pr(s.head)] },
    after: [
      { status: statusText({ id: 'nm-2', head: s.head, steps: { review: 'running', test: 'pending', pr: 'pending', ci: 'pending' } }), prs: [pr(s.head)] },
      { status: statusText({ id: 'nm-2', head: s.head, steps: { review: 'running', test: 'pending', pr: 'pending', ci: 'pending' } }), prs: [pr(s.head)] },
      { status: statusText({ id: 'nm-2', head: s.head, steps: CI_RUNNING }), prs: [pr(s.head)] },
      { status: statusText({ id: 'nm-2', head: next, steps: CI_RUNNING }), prs: [pr(next, { statusCheckRollup: running })] },
      { status: statusText({ id: 'nm-2', head: next, outcome: 'checks-passed' }), prs: [pr(next)] },
    ],
  });
  // The run pushes its fix.
  edit(s, 'no-mistakes', `rm -f "${s.bin}/handed"`, `git -C "${s.bare}" update-ref refs/heads/${BRANCH} ${next}; rm -f "${s.bin}/handed"`);
  assert.equal((await drive(s, { ciTimeoutMs: 10_000 })).status, 'ready');
});

test('a check that runs again after CI passed gets the whole limit, and then times out', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, outcome: 'checks-passed' }), prs: [pr(s.head)] }] });
  assert.equal((await drive(s)).status, 'ready');
  s.writeRecord({ ...s.record(), ciHead: s.head, ciSince: 1 });
  writeFileSync(join(s.bin, 'prs-1'), JSON.stringify([pr(s.head, { statusCheckRollup: running })]));
  const began = Date.now();
  const r = await drive(s, { ciTimeoutMs: 300 });
  assert.ok(r.status === 'timed_out' && /checks to finish/.test(r.waitingFor), JSON.stringify(r));
  assert.ok(Date.now() - began >= 300);
  assert.equal(runs(s).length, 1);
});

test('the whole call has a limit', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, pr: '', steps: { review: 'running', test: 'pending', pr: 'pending', ci: 'pending' } }), prs: [] }] });
  assert.deepEqual(await drive(s, { maxMs: 60 }), { status: 'timed_out', waitingFor: 'no-mistakes to finish its review step', url: null });
});

test('skips, failure and cancellation give failed', async () => {
  for (const [outcome, reason] of [['passed-with-skips', /skipped/], ['failed', /ended as failed/], ['cancelled', /ended as cancelled/]] as const) {
    const s = await setup();
    s.script({ after: [{ status: statusText({ status: outcome === 'passed-with-skips' ? 'running' : outcome, head: s.head, outcome }), prs: [pr(s.head)] }] });
    const r = await drive(s);
    assert.equal(r.status, 'failed');
    assert.match((r as any).reason, reason);
  }
});

test('a pull request closed or merged by someone else gives failed, and no new run', async () => {
  for (const state of ['CLOSED', 'MERGED']) {
    const s = await setup();
    s.script({ after: [{ status: statusText({ head: s.head, steps: CI_RUNNING }), prs: [pr(s.head, { state })] }] });
    for (let i = 0; i < 2; i++) assert.match((await drive(s) as any).reason, new RegExp(`#7 was ${state.toLowerCase()} by someone else`));
    assert.equal(runs(s).length, 1);
  }
});

test('no-mistakes refusing to start gives failed with what it said, and the commit stays unseen', async () => {
  const s = await setup();
  s.script({ refuse: 'daemon is down' });
  assert.match((await drive(s) as any).reason, /did not start: daemon is down/);
  assert.deepEqual(s.record().knownHeads, []);
});

test('judge: every condition for ready', () => {
  const sha = 'a'.repeat(40);
  const run = (f = {}) => parseStatus(statusText({ head: sha, outcome: 'checks-passed', ...f })).run!;
  const open = { number: 7, url: PR_URL, state: 'open' as const, headSha: sha, mergeable: 'yes' as const, checks: [{ name: 'test', state: 'pass' as const }] };
  const kind = (r = {}, p: object | null = {}) => judge(run(r), p && { ...open, ...p }).kind;
  for (const outcome of ['passed', 'checks-passed', 'handed-off', 'passed-with-override']) assert.equal(kind({ outcome }), 'ready', outcome);
  assert.equal(kind({ status: 'handed_off', outcome: undefined }), 'ready');
  assert.equal(kind({ status: 'ci_monitor_interrupted', outcome: undefined }), 'failed');
  assert.equal(kind({ outcome: 'handed-off' }, { checks: [] }), 'settling');
  assert.equal(kind({}, { checks: [] }), 'ready');
  for (const mergeable of ['unknown', 'conflict']) assert.equal(kind({}, { mergeable }), 'settling');
  assert.equal(kind({}, { headSha: 'b'.repeat(40) }), 'wait');
  assert.equal(kind({}, null), 'wait');
  assert.equal(kind({}, { checks: [{ name: 'x', state: 'pending' }] }), 'ci');
  assert.equal(kind({}, { checks: [{ name: 'x', state: 'fail' }] }), 'failed');
  assert.equal(kind({ outcome: 'passed-with-override', extra: 'ci_override_reason: "known"' }, { checks: [{ name: 'x', state: 'fail' }] }), 'failed', 'approving never replaces CI');
  const approvedCi = { outcome: 'passed-with-override', extra: 'ci_override_reason: "known"' };
  assert.equal(kind(approvedCi, { checks: [] }), 'failed', 'nor do missing checks');
  assert.equal(kind(approvedCi), 'ready');
  for (const step of ['review', 'test', 'pr']) assert.equal(kind({ steps: { [step]: 'skipped' } }), 'failed');
  // A run still watching is never ready, whatever it shows.
  const watched = { outcome: undefined, steps: CI_RUNNING };
  assert.equal(kind(watched), 'green');
  assert.equal(kind(watched, { checks: [] }), 'green');
  assert.equal(kind({ status: 'running' }), 'green');
  assert.equal(kind({ outcome: undefined, steps: { test: 'running', ci: 'pending' } }), 'wait');
  for (const p of [null, { mergeable: 'conflict' }, { headSha: 'b'.repeat(40) }, { checks: [{ name: 'x', state: 'pending' }] }, { checks: [{ name: 'x', state: 'fail' }] }]) assert.equal(kind(watched, p), 'wait');
});

test('a few failed looks at GitHub do not end the wait', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, outcome: 'checks-passed' }), prs: [pr(s.head)] }] });
  const bin = process.env.PATH!.split(':')[0]!;
  const gh = join(bin, 'gh');
  // Fail the second and third calls.
  writeFileSync(gh, readFileSync(gh, 'utf8').replace('[ "$1 $2"', `case $(grep -c . "${bin}/gh.log") in 2|3) echo "no route" >&2; exit 1 ;; esac\n[ "$1 $2"`));
  assert.equal((await drive(s)).status, 'ready');
  assert.ok(s.calls('gh').length >= 4);
});

test('needs the fetched bead', async () => {
  const s = await setup();
  rmSync(join(s.dir, 'bead.json'));
  await assert.rejects(drive(s), (e: any) => e.kind === 'bead_not_fetched');
  assert.ok(!existsSync(join(s.dir, 'intent.md')));
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { adoptPushed } from '../src/pr/adopt.ts';
import { driveBead, judge, renderIntent, type DriveOptions } from '../src/pr/drive.ts';
import { readChecks } from '../src/pr/github.ts';
import { gateStep, isActive, parseStatus } from '../src/pr/no-mistakes.ts';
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
  const want = { status: 'gate', step: 'review', round: 2, findings: [finding], noMistakesRun: 'nm-1', url: null };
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

test('a conflict that clears: waits for the push, even long after CI passed', async () => {
  const s = await setup();
  const rebased = 'b'.repeat(40);
  s.writeRecord({ runId: 'nm-1', knownHeads: [s.head], ciHead: s.head, ciSince: 1, ciPassedHead: s.head });
  const conflict = { status: statusText({ head: s.head, outcome: 'checks-passed' }), prs: [pr(s.head, { mergeable: 'CONFLICTING' })] };
  const fixing = { status: statusText({ head: s.head, steps: CI_RUNNING }), prs: conflict.prs };
  s.script({ before: conflict, after: [conflict, fixing, { status: statusText({ head: rebased, outcome: 'checks-passed' }), prs: [pr(rebased)] }] });
  writeFileSync(join(process.env.PATH!.split(':')[0]!, 'live'), '');
  assert.equal((await drive(s) as any).head, rebased);
  assert.equal(runs(s).length, 0);
  assert.ok(s.record().knownHeads.includes(rebased));
});

test('a conflict after the run ended: adopts the pushed commits and starts a new run', async () => {
  const s = await setup();
  s.writeRecord({ runId: 'nm-1', knownHeads: [s.head] });
  const pushed = s.push({ rebase: true });
  s.script({
    before: { status: statusText({ status: 'completed', head: pushed, outcome: 'checks-passed' }), prs: [pr(pushed, { mergeable: 'CONFLICTING' })] },
    after: [{ status: statusText({ id: 'nm-2', head: pushed, outcome: 'checks-passed' }), prs: [pr(pushed)] }],
  });
  assert.equal((await drive(s)).status, 'ready');
  assert.equal(runs(s).length, 1);
  assert.equal(sh(s.worktree, 'rev-parse', 'HEAD'), pushed);
});

test('CI that never starts times out, and so does a rejoin', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, steps: CI_RUNNING }), prs: [pr(s.head, { statusCheckRollup: [] })] }] });
  assert.deepEqual(await drive(s, { ciTimeoutMs: 40 }), { status: 'timed_out', waitingFor: 'CI to pass', url: PR_URL });
  const again = Date.now();
  assert.equal((await drive(s, { ciTimeoutMs: 40, pollMs: 10_000 })).status, 'timed_out');
  assert.ok(Date.now() - again < 5000);
  assert.equal(runs(s).length, 1);
});

test('the CI limit starts over for a new head and does not count an earlier run', async () => {
  const s = await setup();
  sh(s.worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  s.writeRecord({ runId: 'nm-1', knownHeads: [s.head], ciHead: s.head, ciSince: 1 });
  const next = 'c'.repeat(40);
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
  assert.equal((await drive(s, { ciTimeoutMs: 10_000 })).status, 'ready');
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

test('an override fails unless a person decided it in the same run', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, outcome: 'passed-with-override' }), prs: [pr(s.head)] }] });
  assert.match((await drive(s) as any).reason, /override that no person decided/);
  for (const [decision, status] of [[{ by: 'agent', runId: 'nm-1' }, 'failed'], [{ by: 'person', runId: 'nm-0' }, 'failed'], [{ by: 'person', runId: 'nm-1' }, 'ready']] as const) {
    s.writeRecord({ ...s.record(), decisions: [decision] });
    assert.equal((await drive(s)).status, status);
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
  const rec = { decisions: [] } as any;
  const kind = (r = {}, p: object | null = {}) => judge(run(r), p && { ...open, ...p }, rec).kind;
  assert.equal(kind(), 'ready');
  assert.equal(kind({ outcome: 'handed-off', status: 'completed' }), 'ready');
  assert.equal(kind({ outcome: 'handed-off' }, { checks: [] }), 'settling');
  assert.equal(kind({}, { checks: [] }), 'ready');
  assert.equal(kind({}, { mergeable: 'unknown' }), 'settling');
  assert.equal(kind({}, { mergeable: 'conflict' }), 'wait');
  assert.equal(kind({ status: 'completed' }, { mergeable: 'conflict' }), 'stale_conflict');
  assert.equal(kind({}, { headSha: 'b'.repeat(40) }), 'wait');
  assert.equal(kind({}, null), 'wait');
  assert.equal(kind({}, { checks: [{ name: 'x', state: 'pending' }] }), 'ci');
  assert.equal(kind({}, { checks: [{ name: 'x', state: 'fail' }] }), 'wait');
  assert.equal(kind({ status: 'completed' }, { checks: [{ name: 'x', state: 'fail' }] }), 'failed');
  for (const step of ['review', 'test', 'pr']) {
    assert.equal(kind({ steps: { [step]: 'skipped' } }), 'failed');
    assert.equal(kind({ steps: { [step]: 'running' } }), 'wait');
  }
  assert.equal(kind({ outcome: undefined }), 'wait');
});

test('a few failed looks at GitHub do not end the wait', async () => {
  const s = await setup();
  s.script({ after: [{ status: statusText({ head: s.head, outcome: 'checks-passed' }), prs: [pr(s.head)] }] });
  const bin = process.env.PATH!.split(':')[0]!;
  const gh = join(bin, 'gh');
  // Fail the second and third calls.
  writeFileSync(gh, readFileSync(gh, 'utf8').replace('[ "$1 $2"', `case $(grep -c . "${bin}/gh.log") in 2|3) echo "no route" >&2; exit 1 ;; esac\n[ "$1 $2"`));
  assert.equal((await drive(s)).status, 'ready');
  assert.equal(s.calls('gh').length, 4);
});

test('needs the fetched bead', async () => {
  const s = await setup();
  rmSync(join(s.dir, 'bead.json'));
  await assert.rejects(drive(s), (e: any) => e.kind === 'bead_not_fetched');
  assert.ok(!existsSync(join(s.dir, 'intent.md')));
});

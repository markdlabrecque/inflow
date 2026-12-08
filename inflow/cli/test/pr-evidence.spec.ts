import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addMerge, checkMedia, MARKER, mediaIn, renderEvidence } from '../src/pr/evidence.ts';
import { runInflow, sh } from './helpers.ts';
import { BEAD, PR_URL, RUN, setup, statusText } from './pr-helpers.ts';

type Setup = Awaited<ReturnType<typeof setup>>;
const SHA = '1'.repeat(40);

test('mediaIn: images, videos, and nothing inside code', () => {
  assert.deepEqual(mediaIn('![shot](https://x/a.png)'), { image: true, video: false });
  assert.deepEqual(mediaIn('<img width="3" src="https://x/a.png">'), { image: true, video: false });
  assert.equal(mediaIn('https://github.com/user-attachments/assets/1a2b-3c').video, true);
  assert.equal(mediaIn('See\n  https://github.com/user-attachments/assets/1a2b-3c  \nok').video, true);
  assert.equal(mediaIn('look at https://github.com/user-attachments/assets/1a2b-3c now').video, false);
  assert.equal(mediaIn('<video src="a"></video>').video, true);
  for (const f of ['mp4', 'mov', 'webm']) assert.equal(mediaIn(`[demo](https://x/a.${f}?raw=1)`).video, true, f);
  assert.equal(mediaIn('![demo](https://x/a.gif)').video, true);
  assert.equal(mediaIn('https://x/a.pdf').video, false);
  assert.deepEqual(mediaIn('```md\n![x](https://x/a.png)\nhttps://x/a.mp4\n```\nand `![y](https://y/b.png)`'), { image: false, video: false });
  assert.equal(mediaIn('~~~\n<img src="a">\n~~~\n![z](https://x/z.png)').image, true);
  for (const hidden of ['para\n\n    ![x](https://x/a.png)', '``![x](https://x/a.png)``', '<pre><code>![x](https://x/a.png)</code></pre>', '<!-- ![screenshot](https://x/a.png) -->', '<!--\n![x](https://x/a.png)\n-->']) {
    assert.deepEqual(mediaIn(hidden), { image: false, video: false }, hidden);
  }
  assert.equal(mediaIn('- item\n\n    ![x](https://x/a.png)').image, true);
  assert.deepEqual(mediaIn(''), { image: false, video: false });
});

test('checkMedia: the description or a comment by someone other than inflow; a video bead needs a video', () => {
  const img = '![a](https://x/a.png)';
  const mine = { body: `${MARKER}\n${img}` };
  assert.equal(checkMedia(img, [], 'screenshot'), true);
  assert.equal(checkMedia('', [{ body: img }], 'screenshot'), true);
  assert.equal(checkMedia('', [mine], 'screenshot'), false);
  assert.equal(checkMedia('', [{ body: '[v](https://x/a.mp4)' }], 'screenshot'), true);
  assert.equal(checkMedia(img, [], 'video'), false);
  assert.equal(checkMedia('', [{ body: 'https://x/a.webm' }], 'video'), true);
  assert.equal(checkMedia('', [], 'screenshot'), false);
});

test('renderEvidence says None where there is nothing, and adds the merge after it', () => {
  const text = renderEvidence({ gates: [], steps: [{ step: 'review', rounds: [] }, { step: 'test', rounds: [] }], decisions: [] });
  assert.match(renderEvidence({ gates: [], steps: [{ step: 'test', rounds: null, problem: 'gone' }], decisions: [] }), /- test: could not be read \(gone\)[\s\S]*test: its findings could not be read \(gone\)/);
  assert.ok(text.startsWith(MARKER));
  assert.match(text, /### Gates\n- None/);
  assert.match(text, /### Findings that needed a decision\n- None/);
  assert.match(text, /### Approved exceptions\n- None/);
  assert.doesNotMatch(text, /After the merge/);
  const after = renderEvidence({ gates: [], steps: [], decisions: [], merge: { mergeCommit: SHA, mergeGates: [] } });
  assert.match(after, new RegExp(`Merge commit: \`${SHA}\``));
  assert.match(after, /combined code: None/);
});

const round = { round: 1, findings: [{ id: 'f1', action: 'ask-user', severity: 'high', file: 'a.ts', line: 3, description: 'Deletes old rows. Keep them?' }, { id: 'f2', action: 'auto-fix', severity: 'low', description: 'Typo' }] };

const prepare = (s: Setup, extra: { visual?: string; outcome?: string } = {}) => {
  s.writeRecord({ ...s.record(), number: 7, url: PR_URL, runId: 'nm-1' });
  const bead = JSON.parse(readFileSync(join(s.dir, 'bead.json'), 'utf8'));
  bead.meta = extra.visual ? { visual: extra.visual } : {};
  writeFileSync(join(s.dir, 'bead.json'), JSON.stringify(bead));
  s.script({ before: { status: statusText({ outcome: extra.outcome ?? 'checks-passed' }), prs: [] } });
  writeFileSync(join(s.bin, 'rounds-review'), JSON.stringify({ rounds: [round] }));
  const gate = (g: string, tree: string, passed = true) => ({ gate: g, tree, passed, at: '2026-12-08T00:00:00Z', log: '', exitCode: passed ? 0 : 1 });
  writeFileSync(join(s.dir, 'gates.json'), JSON.stringify([gate('test', 'a'.repeat(40), false), gate('test', 'b'.repeat(40)), gate('lint', 'b'.repeat(40))]));
};
const evidence = (s: Setup, ...more: string[]) => runInflow(['pr', 'evidence', '--run-id', RUN, '--bead', BEAD, ...more], { cwd: s.repo });
const comments = (s: Setup): { id: number; body: string }[] => JSON.parse(readFileSync(join(s.bin, 'comments.json'), 'utf8'));

test('the comment holds the gates, the findings and who decided them, and a retry updates it', async () => {
  const s = await setup();
  prepare(s);
  writeFileSync(join(s.repo, '.claude', 'inflow-runs', RUN, 'state.json'), JSON.stringify({ integration: { branch: 'main' }, tickets: { [BEAD]: { pr: { decisions: [{ id: 'f1', step: 'review', round: 1, runId: 'nm-1', file: 'a.ts', description: 'Deletes old rows. Keep them?', by: 'person', note: 'Keep the rows.' }] } } } }));
  const r = evidence(s);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual([r.json.status, r.json.created], ['ok', true]);
  assert.equal(comments(s).length, 1);
  const body = comments(s)[0]!.body;
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /- test: passed \(tree bbbbbbbbbbbb/);
  assert.match(body, /- lint: passed/);
  assert.match(body, /- review: 1 round, 2 findings \(1 auto-fix, 1 ask-user, 0 no-op\)/);
  assert.match(body, /- test: no rounds\n\n/); // Other steps without findings are not named.
  assert.match(body, /review round 1: `a.ts:3`: Deletes old rows. Keep them\? \(high\): decided by the person: Keep the rows\./);
  assert.match(body, /### Approved exceptions\n- review round 1: `a.ts:3`: Deletes old rows\. Keep them\?: left unfixed, the person decided: Keep the rows\./);
  assert.doesNotMatch(body, /After the merge/);
  // Another person's comment is left alone, and a retry updates the same comment.
  writeFileSync(join(s.bin, 'comments.json'), JSON.stringify([{ id: 5, body: 'looks good' }, ...comments(s)]));
  const again = evidence(s);
  assert.deepEqual([again.json.status, again.json.created, again.json.commentId], ['ok', false, 100]);
  assert.equal(comments(s).length, 2);
  assert.equal(comments(s)[0]!.body, 'looks good');
});

test('after the merge the same comment has the merge commit and the gates that passed on it', async () => {
  const s = await setup();
  prepare(s);
  evidence(s);
  const commit = sh(s.repo, 'rev-parse', 'HEAD');
  const tree = sh(s.repo, 'rev-parse', 'HEAD^{tree}');
  const records = JSON.parse(readFileSync(join(s.dir, 'gates.json'), 'utf8'));
  records.push({ gate: 'test', tree, passed: true, at: 'x', log: '', exitCode: 0 }, { gate: 'lint', tree, passed: false, at: 'x', log: '', exitCode: 1 });
  writeFileSync(join(s.dir, 'gates.json'), JSON.stringify(records));
  const r = evidence(s, '--merge-commit', commit);
  assert.deepEqual([r.json.status, r.json.created], ['ok', false]);
  assert.equal(comments(s).length, 1);
  assert.match(comments(s)[0]!.body, new RegExp(`Merge commit: \`${commit}\``));
  assert.match(comments(s)[0]!.body, /combined code: test\n/);
});

const ask = (id: string, description: string) => ({ id, action: 'ask-user' as const, severity: 'high', description });
const person = (step: string, round: number, id: string, description: string, note: string, runId = 'nm-1') => ({ by: 'person' as const, runId, step, round, id, description, note });

test('an ask-user finding left unfixed is an exception, with the person who decided it', () => {
  const steps = [{ step: 'test', rounds: [{ round: 1, findings: [ask('test-1', 'Slow test')] }] }];
  const text = renderEvidence({ gates: [], steps, decisions: [person('test', 1, 'test-1', 'Slow test', 'Fine for now')], nmRun: 'nm-1', outcome: 'passed-with-override' });
  assert.match(text, /### Approved exceptions\n- test round 1: Slow test: left unfixed, the person decided: Fine for now\n$/);
});

test('with passed-with-override, the person\'s decisions in the run are the exceptions; a decision to fix is not', () => {
  const steps = [{ step: 'test', rounds: [{ round: 1, findings: [ask('test-1', 'Flaky'), ask('test-2', 'Wrong total')], selected_finding_ids: ['test-2'] }] }];
  const decisions = [person('test', 1, 'test-1', 'Flaky', 'Approve it'), person('test', 1, 'test-2', 'Wrong total', 'fix it'), person('test', 1, 'test-1', 'Flaky', 'old run', 'nm-0')];
  const text = renderEvidence({ gates: [], steps, decisions, nmRun: 'nm-1', outcome: 'passed-with-override' });
  assert.match(section(text), /test round 1: Flaky: left unfixed, the person decided: Approve it/);
  assert.doesNotMatch(section(text), /Wrong total|old run/);
  const gone = renderEvidence({ gates: [], steps: [{ step: 'test', rounds: [] }], decisions: [person('test', 1, 'test-9', 'Slow', 'ok')], nmRun: 'nm-1', outcome: 'passed-with-override' });
  assert.match(gone, /test round 1: Slow: approved by the person\. Reason: ok/);
  const none = renderEvidence({ gates: [], steps: [{ step: 'test', rounds: [] }], decisions, nmRun: 'nm-1', outcome: 'checks-passed' });
  assert.match(none, /### Approved exceptions\n- None/);
  const override = renderEvidence({ gates: [], steps: [], decisions: [{ ...person('override', 0, 'override', 'The test step was approved', 'Flaky on CI') }], nmRun: 'nm-1', outcome: 'passed-with-override' });
  assert.match(override, /- The test step was approved: approved by the person\. Reason: Flaky on CI/);
});

test('a decision from an earlier no-mistakes run is not shown as the decision on this run\'s finding', () => {
  const steps = [{ step: 'review', rounds: [{ round: 1, findings: [ask('review-1', 'drops the users table')] }] }];
  const decisions = [person('review', 1, 'review-1', 'Rename the flag?', 'Keep the name.', 'nm-1')];
  const text = renderEvidence({ gates: [], steps, decisions, nmRun: 'nm-2', outcome: null });
  assert.match(text, /review round 1: drops the users table \(high\): no decision recorded/);
  assert.match(text, /review round 1 \(earlier no-mistakes run nm-1\): Rename the flag\?: decided by the person: Keep the name\./);
  assert.doesNotMatch(text, /drops the users table[^\n]*Keep the name/);
});

const section = (text: string) => text.split('### Approved exceptions\n')[1]!;

test('a finding raised again shows the person\'s latest decision, not the agent\'s or an older one', () => {
  const rounds = [1, 2, 3, 4].map((n) => ({ round: n, findings: [ask(`review-${n}`, 'Drop rows?')], ...(n < 4 ? { selected_finding_ids: [`review-${n}`] } : {}) }));
  const agent = { ...person('review', 1, 'review-1', 'Drop rows?', 'fix, keep the rows'), by: 'agent' as const };
  const decisions = [agent, person('review', 2, 'review-2', 'Drop rows?', 'Not sure yet'), person('review', 3, 'review-3', 'Drop rows?', 'Leave it, dropping is intended')];
  const text = renderEvidence({ gates: [], steps: [{ step: 'review', rounds }], decisions, nmRun: 'nm-1', outcome: 'checks-passed' });
  assert.match(text, /review round 4: Drop rows\? \(high\): decided by the person: Leave it/);
  assert.equal(section(text), '- review round 4: Drop rows?: left unfixed, the person decided: Leave it, dropping is intended\n');
});

test('a person\'s "Fix it" is no exception whatever the finding\'s action; approving it in a later round is', () => {
  const auto = (id: string, description: string) => ({ id, action: 'auto-fix' as const, severity: 'high', description });
  const base = { gates: [], nmRun: 'nm-1', outcome: 'passed-with-override' };
  const first = { round: 1, findings: [auto('test-1', 'Total is wrong')], selected_finding_ids: ['test-1'] };
  const fix = person('test', 1, 'test-1', 'Total is wrong', 'Fix it');
  // Round 2 uses the same id for another finding.
  const other = renderEvidence({ ...base, steps: [{ step: 'test', rounds: [first, { round: 2, findings: [auto('test-1', 'Flaky')] }] }], decisions: [fix, person('test', 2, 'test-1', 'Flaky', 'Approve')] });
  assert.equal(section(other), '- test round 2: Flaky: approved by the person. Reason: Approve\n');
  const again = [first, { round: 2, findings: [auto('test-1', 'Total is wrong')] }];
  const later = renderEvidence({ ...base, steps: [{ step: 'test', rounds: again }], decisions: [fix, person('test', 2, 'test-1', 'Total is wrong', 'Approve after all')] });
  assert.equal(section(later), '- test round 2: Total is wrong: approved by the person. Reason: Approve after all\n');
  // An override never reads as None.
  assert.match(section(renderEvidence({ ...base, steps: [{ step: 'test', rounds: again }], decisions: [fix] })), /^- no-mistakes passed with an override, but no recorded decision/);
});

test('addMerge keeps the text and replaces an earlier merge section', () => {
  const before = renderEvidence({ gates: [], steps: [], decisions: [] });
  const once = addMerge(before, { mergeCommit: 'abc', mergeGates: [] });
  assert.ok(once.startsWith(before.trimEnd()));
  const twice = addMerge(once, { mergeCommit: SHA, mergeGates: ['test'] });
  assert.equal(twice, `${before}\n### After the merge\n- Merge commit: \`${SHA}\`\n- Gates that passed on the combined code: test\n`);
});

test('approved exceptions stay after the merge when no-mistakes can no longer be read', async () => {
  const s = await setup();
  prepare(s, { outcome: 'passed-with-override' });
  s.writeRecord({ ...s.record(), decisions: [person('test', 1, 'test', 'The test step stopped', 'Approve, flaky')] });
  assert.equal(evidence(s).code, 0);
  const before = comments(s)[0]!.body;
  assert.match(before, /The test step stopped: approved by the person\. Reason: Approve, flaky/);
  writeFileSync(join(s.bin, 'before'), statusText(null));
  writeFileSync(join(s.bin, 'rounds-review'), 'not json');
  assert.equal(evidence(s, '--merge-commit', SHA).code, 0);
  assert.ok(comments(s)[0]!.body.startsWith(before.trimEnd()));
  assert.match(comments(s)[0]!.body, /After the merge/);
  // With no earlier comment, what is unknown is not called None.
  writeFileSync(join(s.bin, 'comments.json'), '[]');
  assert.equal(evidence(s, '--merge-commit', SHA).code, 0);
  assert.match(section(comments(s)[0]!.body), /^- review: could not be read \(no-mistakes reports no run/);
  assert.match(comments(s)[0]!.body, /The test step stopped: decided by the person: Approve, flaky/);
});

test('before the merge, a run that can not be read, is missing or is another one fails the command', async () => {
  const s = await setup();
  prepare(s);
  for (const [status, why] of [[statusText(null), /reports no run/], [statusText({ id: 'nm-9' }), /reports run nm-9, not nm-1/]] as const) {
    writeFileSync(join(s.bin, 'before'), status);
    const r = evidence(s);
    assert.equal(r.code, 1);
    assert.match(r.json.error.message, why);
  }
  rmSync(join(s.bin, 'before'));
  assert.match(evidence(s).json.error.message, /axi status failed/);
  assert.equal(existsSync(join(s.bin, 'comments.json')), false);
});

test('an exception in a step other than review and test is listed', async () => {
  const s = await setup();
  prepare(s);
  writeFileSync(join(s.bin, 'rounds-document'), JSON.stringify({ rounds: [{ round: 1, findings: [ask('document-1', 'README is out of date')] }] }));
  s.writeRecord({ ...s.record(), decisions: [person('document', 1, 'document-1', 'README is out of date', 'Later')] });
  assert.equal(evidence(s).code, 0);
  const body = comments(s)[0]!.body;
  assert.match(body, /- document: 1 round, 1 finding /);
  assert.doesNotMatch(body, /- lint: (no|\d+) round/);
  assert.match(section(body), /- document round 1: README is out of date: left unfixed, the person decided: Later/);
});

test('"@" in a finding does not mention anyone', () => {
  const text = renderEvidence({ gates: [], steps: [{ step: 'review', rounds: [{ round: 1, findings: [ask('r', 'Add @types/node')] }] }], decisions: [] });
  assert.doesNotMatch(text, /@types/);
});

test('rounds that can not be read before the merge fail the command', async () => {
  const s = await setup();
  prepare(s);
  writeFileSync(join(s.bin, 'rounds-review'), 'not json');
  const r = evidence(s);
  assert.equal(r.code, 1);
  assert.match(r.json.error.message, /could not be read/);
});

for (const visual of ['screenshot', 'video']) {
  test(`a ${visual} bead without one is media_missing, then passes once it is added`, async () => {
    const s = await setup();
    prepare(s, { visual });
    const r = evidence(s);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual([r.json.status, r.json.needed], ['media_missing', visual]);
    assert.match(r.json.message, new RegExp(`has no ${visual}.*description.*someone other than inflow.*retry\\.$`));
    assert.equal(existsSync(join(s.bin, 'comments.json')), false);
    // An image only satisfies a screenshot; the evidence comment itself never counts.
    writeFileSync(join(s.bin, 'description.txt'), '![shot](https://x/a.png)');
    assert.equal(evidence(s).json.status, visual === 'screenshot' ? 'ok' : 'media_missing');
    writeFileSync(join(s.bin, 'comments.json'), JSON.stringify([{ id: 9, body: 'demo\nhttps://github.com/user-attachments/assets/abc-123\n' }]));
    assert.equal(evidence(s).json.status, 'ok');
  });
}

test('a pull request after the merge is not checked for a picture', async () => {
  const s = await setup();
  prepare(s, { visual: 'screenshot' });
  assert.equal(evidence(s, '--merge-commit', sh(s.repo, 'rev-parse', 'HEAD')).json.status, 'ok');
});

test('a comment that cannot be written fails the command', async () => {
  const s = await setup();
  prepare(s);
  writeFileSync(join(s.bin, 'api-fails'), '');
  const r = evidence(s);
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.match(r.json.error.message, /HTTP 500/);
});


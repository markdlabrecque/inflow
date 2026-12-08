import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkMedia, MARKER, mediaIn, renderEvidence } from '../src/pr/evidence.ts';
import { runInflow, sh } from './helpers.ts';
import { BEAD, PR_URL, RUN, setup } from './pr-helpers.ts';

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
  const text = renderEvidence({ gates: [], steps: [{ step: 'review', rounds: [] }, { step: 'test', rounds: null, problem: 'gone' }], decisions: [] });
  assert.ok(text.startsWith(MARKER));
  assert.match(text, /### Gates\n- None/);
  assert.match(text, /### Findings that needed a decision\n- None/);
  assert.match(text, /### Approved exceptions\n- None/);
  assert.match(text, /- test: could not be read \(gone\)/);
  assert.doesNotMatch(text, /After the merge/);
  const after = renderEvidence({ gates: [], steps: [], decisions: [], mergeCommit: SHA, mergeGates: [] });
  assert.match(after, new RegExp(`Merge commit: \`${SHA}\``));
  assert.match(after, /combined code: None/);
});

const round = { round: 1, findings: [{ id: 'f1', action: 'ask-user', severity: 'high', file: 'a.ts', line: 3, description: 'Deletes old rows. Keep them?' }, { id: 'f2', action: 'auto-fix', severity: 'low', description: 'Typo' }] };

const prepare = (s: Setup, extra: { visual?: string; rounds?: object } = {}) => {
  s.writeRecord({ ...s.record(), number: 7, url: PR_URL });
  const bead = JSON.parse(readFileSync(join(s.dir, 'bead.json'), 'utf8'));
  bead.meta = extra.visual ? { visual: extra.visual } : {};
  writeFileSync(join(s.dir, 'bead.json'), JSON.stringify(bead));
  s.script({ rounds: extra.rounds ?? { rounds: [round] } });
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
  assert.match(body, /- test: no rounds|- test: 1 round/);
  assert.match(body, /review round 1: `a.ts:3`: Deletes old rows. Keep them\? \(high\): decided by the person: Keep the rows\./);
  assert.match(body, /### Approved exceptions\n- None/);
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

test('an approved exception is listed with its reason', async () => {
  const s = await setup();
  prepare(s);
  writeFileSync(join(s.repo, '.claude', 'inflow-runs', RUN, 'state.json'), JSON.stringify({ integration: { branch: 'main' }, tickets: { [BEAD]: { pr: { decisions: [{ id: 'override', step: 'override', round: 0, runId: 'nm-1', description: 'The test step was approved', by: 'person', note: 'Flaky on CI' }] } } } }));
  evidence(s);
  assert.match(comments(s)[0]!.body, /- The test step was approved: approved by the person\. Reason: Flaky on CI/);
});

for (const visual of ['screenshot', 'video']) {
  test(`a ${visual} bead without one is media_missing, then passes once it is added`, async () => {
    const s = await setup();
    prepare(s, { visual });
    const r = evidence(s);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual([r.json.status, r.json.needed], ['media_missing', visual]);
    assert.match(r.json.message, new RegExp(`has no ${visual}.*description.*someone other than inflow.*retry`));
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


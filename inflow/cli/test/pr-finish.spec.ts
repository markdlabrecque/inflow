import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { requireConfig } from '../src/config.ts';
import { finishedTickets, finishRun, renderSection, withSection } from '../src/pr/finish.ts';
import { makeRepoWithOrigin, runInflow, sh, tmp } from './helpers.ts';

const RUN = 'r1';

// A stand-in gh that keeps pull requests, issues and issue comments in files. Writes can be made to fail a number of times.
const GH = (d: string) => `#!${process.execPath}
const fs = require('fs');
const d = ${JSON.stringify(d)};
const args = process.argv.slice(2);
const read = (f, dflt) => (fs.existsSync(d + '/' + f) ? JSON.parse(fs.readFileSync(d + '/' + f, 'utf8')) : dflt);
const write = (f, v) => fs.writeFileSync(d + '/' + f, JSON.stringify(v));
let method = 'GET';
const rest = args.slice(1).filter((a) => a !== '--hostname');
if (args[0] === 'auth') process.exit(0);
if (args[0] === 'pr' && args[1] === 'list') { console.log(JSON.stringify(read('prs.json', []))); process.exit(0); }
if (args[0] !== 'api') { console.error('gh stand-in refuses ' + args.join(' ')); process.exit(1); }
rest.shift(); // the host name
if (rest[0] === '-X') { method = rest[1]; rest.splice(0, 2); }
const path = rest.shift();
const fields = {};
for (let i = 0; i < rest.length; i += 2) { const [k, ...v] = rest[i + 1].split('='); fields[k] = v.join('='); }
fs.appendFileSync(d + '/log', method + ' ' + path + '\\n');
if (method !== 'GET') {
  const left = Number(fs.existsSync(d + '/fails') ? fs.readFileSync(d + '/fails', 'utf8') : 0);
  if (left > 0) { fs.writeFileSync(d + '/fails', String(left - 1)); console.error('HTTP 502'); process.exit(1); }
}
const prs = read('prs.json', []);
const lose = method === 'POST' && /\\/pulls$/.test(path) && fs.existsSync(d + '/lose-answer');
const issues = read('issues.json', {});
const comments = read('comments.json', {});
let m;
if (method === 'GET' && (m = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(path))) console.log(JSON.stringify({ body: prs.find((p) => p.number === Number(m[1])).body }));
else if (method === 'POST' && /^repos\\/[^/]+\\/[^/]+\\/pulls$/.test(path)) {
  const n = 20 + prs.length;
  if (prs.length && fs.existsSync(d + '/lose-answer')) { console.error('HTTP 422 already exists'); process.exit(1); }
  const p = { number: n, url: 'https://github.com/owner/app/pull/' + n, html_url: 'https://github.com/owner/app/pull/' + n, state: 'OPEN', headRefOid: 'x', mergeable: 'MERGEABLE', isCrossRepository: false, statusCheckRollup: [], body: fields.body, title: fields.title, head: fields.head, base: fields.base };
  prs.push(p); write('prs.json', prs);
  if (lose) { console.error('HTTP 502'); process.exit(1); }
  console.log(JSON.stringify(p));
} else if (method === 'PATCH' && (m = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(path))) { prs.find((p) => p.number === Number(m[1])).body = fields.body; write('prs.json', prs); console.log('{}'); }
else if (method === 'GET' && (m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)\\/comments/.exec(path))) console.log(/page=1$/.test(path) ? JSON.stringify(comments[m[1] + '#' + m[2]] || []) : '[]');
else if (method === 'POST' && (m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)\\/comments$/.exec(path))) { const k = m[1] + '#' + m[2]; (comments[k] = comments[k] || []).push({ id: 1, body: fields.body }); write('comments.json', comments); console.log('{"id":1}'); }
else if (method === 'GET' && (m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)$/.exec(path))) console.log(JSON.stringify({ state: issues[m[1] + '#' + m[2]] || 'open' }));
else if (method === 'PATCH' && (m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)$/.exec(path))) { issues[m[1] + '#' + m[2]] = fields.state; write('issues.json', issues); console.log('{}'); }
else { console.error('gh stand-in refuses ' + method + ' ' + path); process.exit(1); }
`;

type Bead = { status?: string; ticket?: string | null; pr?: string | null; reason?: string };

function setup(opts: { branch?: string; beads: Record<string, Bead>; elsewhere?: string[]; epic?: boolean }) {
  const { repo, bare } = makeRepoWithOrigin();
  sh(repo, 'push', '-q', 'origin', 'main');
  const branch = opts.branch ?? 'int';
  if (branch !== 'main') {
    sh(repo, 'branch', branch);
    sh(repo, 'push', '-q', 'origin', branch);
  }
  const d = tmp('inflow-finish-gh-');
  writeFileSync(join(d, 'gh'), GH(d), { mode: 0o755 });
  process.env.PATH = `${d}:${process.env.PATH}`;
  const tickets = Object.fromEntries(
    Object.entries(opts.beads).map(([id, b]) => [
      id,
      { iid: id, title: `Title ${id}`, status: b.status ?? 'merged', ticket: b.ticket ?? null, pr: b.pr ? { url: b.pr } : null, dropped: b.reason ? { reason: b.reason } : null },
    ]),
  );
  const keys = [...new Set(Object.values(opts.beads).map((b) => b.ticket).filter(Boolean))] as string[];
  const dir = join(repo, '.claude', 'inflow-runs', RUN);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      runId: RUN,
      integration: { branch },
      epic: opts.epic === false ? null : { id: 'e1', title: 'The plan' },
      pullRequests: { project: 'owner/app', defaultBranch: 'main' },
      trackerTickets: keys.map((key) => ({ key, beads: Object.keys(opts.beads).filter((id) => opts.beads[id]!.ticket === key), openElsewhere: opts.elsewhere?.includes(key) ?? false })),
      order: Object.keys(opts.beads),
      tickets,
    }),
  );
  const run = () => finishRun({ repo, cfg: requireConfig(repo), runId: RUN });
  const data = (f: string, dflt: any) => (existsSync(join(d, f)) ? JSON.parse(readFileSync(join(d, f), 'utf8')) : dflt);
  return {
    repo,
    bare,
    d,
    run,
    prs: () => data('prs.json', []) as any[],
    issues: () => data('issues.json', {}) as Record<string, string>,
    comments: () => data('comments.json', {}) as Record<string, { body: string }[]>,
    log: () => (existsSync(join(d, 'log')) ? readFileSync(join(d, 'log'), 'utf8').trim().split('\n') : []),
    loseAnswer: () => writeFileSync(join(d, 'lose-answer'), ''),
    fail: (n: number) => writeFileSync(join(d, 'fails'), String(n)),
    file: join(dir, 'final-pr.md'),
  };
}

const URL1 = 'https://github.com/owner/app/pull/1';
const URL2 = 'https://github.com/owner/app/pull/2';

test('finishedTickets: every bead of the ticket merged and none open elsewhere', () => {
  const t = (ticket: string, status: string) => ({ iid: 'x', title: 'X', ticket, status });
  const s = { tickets: { a: t('o/r#1', 'merged'), b: t('o/r#1', 'merged'), c: t('o/r#2', 'merged'), d: t('o/r#2', 'dropped'), e: t('o/r#3', 'merged') }, trackerTickets: [{ key: 'o/r#3', beads: ['e'], openElsewhere: true }] };
  assert.deepEqual(finishedTickets(s), ['o/r#1']);
});

test('withSection adds the section once and replaces only itself', () => {
  const a = renderSection(RUN, 'P', [{ id: 'x', title: 'X', url: URL1 }], [], ['o/r#1']);
  const b = renderSection(RUN, 'P', [{ id: 'x', title: 'X', url: URL1 }], [], []);
  const once = withSection('Hand written.\n\nMore.', RUN, a);
  assert.ok(once.startsWith('Hand written.\n\nMore.\n\n<!-- inflow-run:r1 -->'));
  assert.equal(withSection(once, RUN, a), once);
  const replaced = withSection(`Top\n${a}\nBottom edited`, RUN, b);
  assert.equal(replaced, `Top\n${b}\nBottom edited`);
  assert.ok(withSection(once, 'r2', renderSection('r2', 'P', [], [], [])).includes('<!-- inflow-run:r1 -->'));
});

test('a new pull request links the merged beads, lists dropped ones, and closes only finished tickets', () => {
  const s = setup({
    beads: {
      'app-1': { ticket: 'owner/app#12', pr: URL1 },
      'app-2': { ticket: 'owner/app#13', pr: URL2 },
      'app-3': { ticket: 'owner/app#13', status: 'dropped', reason: 'not\nneeded' },
      'app-4': { ticket: 'owner/app#14' },
      'app-5': { ticket: null },
    },
    elsewhere: ['owner/app#14'],
  });
  const r = s.run();
  assert.equal(r.status, 'pull_request');
  assert.deepEqual(s.prs().map((p) => [p.title, p.head, p.base]), [['The plan', 'int', 'main']]);
  const body: string = s.prs()[0].body;
  assert.match(body, /^<!-- inflow-run:r1 -->/);
  assert.match(body, new RegExp(`- app-1 Title app-1: ${URL1}`));
  assert.match(body, new RegExp(`- app-2 Title app-2: ${URL2}`));
  assert.match(body, /- app-4 Title app-4: no pull request/);
  assert.match(body, /### Dropped beads\n- app-3 Title app-3: not needed/);
  assert.deepEqual(body.match(/^Closes .*$/gm), ['Closes owner/app#12']);
  assert.ok(existsSync(s.file));
  assert.match(readFileSync(s.file, 'utf8'), /^The plan\n\n<!-- inflow-run:r1 -->/);
  assert.deepEqual(s.issues(), {}, 'no ticket is closed by hand when there is a pull request');
});

test('an open pull request gets this run\'s section and nothing else changes', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  writeFileSync(join(s.d, 'prs.json'), JSON.stringify([{ number: 5, url: 'https://github.com/owner/app/pull/5', state: 'OPEN', headRefOid: 'x', mergeable: 'MERGEABLE', isCrossRepository: false, statusCheckRollup: [], body: 'Written by hand.' }]));
  const r = s.run();
  assert.deepEqual([r.status, (r as any).created, (r as any).number], ['pull_request', false, 5]);
  assert.equal(s.prs().length, 1);
  const body: string = s.prs()[0].body;
  assert.ok(body.startsWith('Written by hand.\n\n<!-- inflow-run:r1 -->'));
  assert.match(body, /Closes owner\/app#12/);
  assert.ok(!s.log().some((l) => l === 'POST repos/owner/app/pulls'));
});

test('running it twice changes nothing more', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  s.run();
  const before = JSON.stringify(s.prs());
  const writes = s.log().filter((l) => !l.startsWith('GET')).length;
  const again = s.run();
  assert.deepEqual([again.status, (again as any).created, (again as any).changed], ['pull_request', false, false]);
  assert.equal(JSON.stringify(s.prs()), before);
  assert.equal(s.log().filter((l) => !l.startsWith('GET')).length, writes);
});

test('a merged earlier pull request does not count as open: a new one is made', () => {
  const s = setup({ beads: { 'app-1': { pr: URL1 } } });
  writeFileSync(join(s.d, 'prs.json'), JSON.stringify([{ number: 3, url: 'https://github.com/owner/app/pull/3', state: 'MERGED', headRefOid: 'x', mergeable: 'UNKNOWN', isCrossRepository: false, statusCheckRollup: [], body: '' }]));
  const r = s.run();
  assert.equal((r as any).created, true);
  assert.equal(s.prs().length, 2);
});

test('on the default branch no pull request is opened: each finished ticket gets one comment and is closed', () => {
  const s = setup({
    branch: 'main',
    beads: {
      'app-1': { ticket: 'owner/app#12', pr: URL1 },
      'app-2': { ticket: 'owner/app#13', pr: URL2 },
      'app-3': { ticket: 'owner/app#13', status: 'dropped' },
      'app-4': { ticket: 'owner/app#14', pr: URL2 },
      'app-5': { ticket: 'owner/app#15', pr: URL2 },
    },
    elsewhere: ['owner/app#14'],
  });
  writeFileSync(join(s.d, 'issues.json'), JSON.stringify({ 'owner/app#15': 'closed' }));
  const r = s.run() as any;
  assert.deepEqual([r.status, r.closed, r.alreadyClosed], ['closed', ['owner/app#12'], ['owner/app#15']]);
  assert.deepEqual(s.prs(), []);
  assert.equal(s.issues()['owner/app#12'], 'closed');
  assert.equal(s.issues()['owner/app#13'], undefined);
  assert.equal(s.comments()['owner/app#12']!.length, 1);
  assert.match(s.comments()['owner/app#12']![0]!.body, new RegExp(URL1));
  assert.equal(s.comments()['owner/app#15'], undefined);
  assert.ok(!s.log().some((l) => l.includes('/pulls')));
  // Again: the closed ticket is skipped, no second comment.
  const again = s.run() as any;
  assert.deepEqual([again.closed, again.alreadyClosed], [[], ['owner/app#12', 'owner/app#15']]);
  assert.equal(s.comments()['owner/app#12']!.length, 1);
});

test('with no merged bead nothing is opened or closed', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', status: 'dropped' } } });
  assert.deepEqual(s.run(), { status: 'nothing' });
  assert.deepEqual(s.log(), []);
  assert.equal(existsSync(s.file), false);
});

test('a failure is tried three times; a success on the third try is a success', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  s.fail(2);
  const r = s.run();
  assert.equal(r.status, 'pull_request');
  assert.equal(s.log().filter((l) => l === 'POST repos/owner/app/pulls').length, 3);
  assert.equal(s.prs().length, 1);
});

test('after three failures it says what was not done and leaves the title and text in a file', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  s.fail(3);
  const r = s.run() as any;
  assert.equal(r.status, 'failed');
  assert.match(r.notDone, /final pull request from int to main was not opened/);
  assert.match(r.notDone, /HTTP 502/);
  assert.equal(r.file, s.file);
  assert.match(readFileSync(r.file, 'utf8'), /^The plan\n\n<!-- inflow-run:r1 -->[\s\S]*Closes owner\/app#12/);
  assert.equal(s.prs().length, 0);
});

test('on the default branch a ticket that fails is reported and the others are still closed', () => {
  const s = setup({ branch: 'main', beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 }, 'app-2': { ticket: 'owner/app#13', pr: URL2 } } });
  // The first ticket's comment fails three times; the second works.
  s.fail(3);
  const r = s.run() as any;
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.closed, ['owner/app#13']);
  assert.match(r.notDone, /owner\/app#12/);
  assert.match(readFileSync(r.file, 'utf8'), /## owner\/app#12/);
});

test('the command prints the result and tells it by the exit code only when it could not run', () => {
  const s = setup({ beads: { 'app-1': { pr: URL1 } } });
  const r = runInflow(['pr', 'finish', '--run-id', RUN], { cwd: s.repo });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual([r.json.ok, r.json.status, r.json.url], [true, 'pull_request', 'https://github.com/owner/app/pull/20']);
  assert.equal(runInflow(['pr', 'finish', '--run-id', 'nope'], { cwd: s.repo }).code, 1);
});

test('a create whose answer was lost is found again and used', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  s.loseAnswer();
  const r = s.run() as any;
  assert.equal(r.status, 'pull_request');
  assert.equal(r.created, false);
  assert.equal(s.prs().length, 1);
});

test('titles and reasons cannot close other tickets or notify people', () => {
  const s = setup({
    beads: {
      'app-1': { ticket: 'owner/app#13', pr: URL1 },
      'app-2': { ticket: 'owner/app#13', status: 'dropped', reason: 'see owner/app#14 and https://github.com/owner/app/issues/15 cc @bob' },
    },
  });
  const state = JSON.parse(readFileSync(join(s.repo, '.claude/inflow-runs/r1/state.json'), 'utf8'));
  state.tickets['app-1'].title = 'Fix #13, closes GH-13, fixes gh-14: thing @alice';
  writeFileSync(join(s.repo, '.claude/inflow-runs/r1/state.json'), JSON.stringify(state));
  s.run();
  const body = s.prs()[0].body as string;
  assert.doesNotMatch(body, /#13|#14|gh-\d|@bob|@alice|https:\/\/github.com\/owner\/app\/issues/i);
  assert.doesNotMatch(body, /Closes/);
  const done = setup({ beads: { 'app-1': { ticket: 'owner/app#13', pr: URL1 } } });
  done.run();
  assert.match(done.prs()[0].body, /\nCloses owner\/app#13\n/);
});

test('the description is appended to without trimming what is there', () => {
  const sec = renderSection(RUN, 'P', [], [], []);
  assert.equal(withSection('Text  \n', RUN, sec), `Text  \n\n${sec}\n`);
});

test('with gh missing the result is failed, with the file, the branch pushed, and nothing retried', () => {
  const s = setup({ beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  const path = process.env.PATH;
  // A PATH with git, and what the stand-in ssh needs to reach origin, but no gh.
  const bin = tmp('inflow-finish-bin-');
  for (const c of ['git', 'git-upload-pack', 'sh', 'sed']) symlinkSync(execFileSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).trim(), join(bin, c));
  process.env.PATH = bin;
  try {
    const r = s.run() as any;
    assert.deepEqual([r.status, r.retried, r.pushed, r.file], ['failed', false, true, s.file]);
    assert.match(r.notDone, /gh/);
    assert.match(readFileSync(s.file, 'utf8'), /Closes owner\/app#12/);
  } finally {
    process.env.PATH = path;
  }
});

for (const branch of ['int', 'main']) {
  test(`with origin unreachable it does not claim origin lacks commits (${branch})`, () => {
    const s = setup({ branch, beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
    renameSync(s.bare, `${s.bare}-gone`);
    const r = s.run() as any;
    assert.deepEqual([r.status, r.pushed, r.retried], ['failed', null, true]);
    if (branch === 'main') assert.match(r.notDone, /^main could not be checked against or pushed to origin, so no ticket was closed/);
    assert.deepEqual([s.prs(), s.issues()], [[], {}]);
  });
}

test('a push origin refuses is reported as origin lacking commits', () => {
  const s = setup({ beads: { 'app-1': { pr: URL1 } } });
  sh(s.repo, 'checkout', '-q', 'int');
  sh(s.repo, 'commit', '-q', '--allow-empty', '-m', 'more');
  writeFileSync(join(s.bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const r = s.run() as any;
  assert.deepEqual([r.status, r.pushed], ['failed', false]);
});

test('on the default branch the file has the comments even when the step could not start', () => {
  const s = setup({ branch: 'main', beads: { 'app-1': { ticket: 'owner/app#12', pr: URL1 } } });
  sh(s.repo, 'remote', 'remove', 'origin');
  const r = s.run() as any;
  assert.equal(r.status, 'failed');
  assert.match(r.notDone, /could not start/);
  assert.match(readFileSync(r.file, 'utf8'), new RegExp(`## owner/app#12[\\s\\S]*${URL1}`));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBlockedBy, parseRef, parseRemote } from '../src/tracker/refs.ts';

test('remote URLs in every common format', () => {
  const cases: [string, string, string][] = [
    ['git@git.example.org:group/repo.git', 'git.example.org', 'group/repo'],
    ['git@gitlab.com:group/sub/repo.git', 'gitlab.com', 'group/sub/repo'],
    ['git@github.com:owner/repo', 'github.com', 'owner/repo'],
    ['ssh://git@gitlab.example.com:2222/group/repo.git', 'gitlab.example.com', 'group/repo'],
    ['https://gitlab.example.com/group/sub/repo.git', 'gitlab.example.com', 'group/sub/repo'],
    ['https://github.com/owner/repo', 'github.com', 'owner/repo'],
    ['https://user:token@gitlab.example.com/group/repo.git/', 'gitlab.example.com', 'group/repo'],
  ];
  for (const [url, host, project] of cases) assert.deepEqual(parseRemote(url), { host, project }, url);
});

test('remote URLs without a group/repo path are refused', () => {
  assert.throws(() => parseRemote('/local/path/repo'), /bad_remote|can't/);
  assert.throws(() => parseRemote('https://example.com/onlyrepo'), /group\/repo/);
});

test('ticket references', () => {
  const o = 'group/app';
  assert.deepEqual(parseRef('12', o), { project: o, iid: 12 });
  assert.deepEqual(parseRef('#12,', o), { project: o, iid: 12 });
  assert.deepEqual(parseRef('other/lib#7', o), { project: 'other/lib', iid: 7 });
  assert.deepEqual(parseRef('https://gitlab.example.com/group/sub/app/-/issues/44', o), { project: 'group/sub/app', iid: 44 });
  assert.deepEqual(parseRef('https://gitlab.example.com/group/app/-/work_items/45', o), { project: 'group/app', iid: 45 });
  assert.deepEqual(parseRef('https://github.com/owner/repo/issues/3', o), { project: 'owner/repo', iid: 3 });
  assert.equal(parseRef('and', o), null);
  assert.equal(parseRef('https://github.com/owner/repo/pull/3', o), null);
});

test('Blocked by lines', () => {
  const desc = [
    'Some prose that was kind of blocked by #99.',
    'Blocked by: #12, #15 other/lib#3',
    '  blocked BY: https://gitlab.example.com/group/app/-/issues/20',
    'Blocked by: #21 and #22',
    '> Blocked by: #50',
  ].join('\n');
  const r = parseBlockedBy(desc, 'group/app');
  assert.deepEqual(
    r.refs.map((x) => `${x.project}#${x.iid}`),
    ['group/app#12', 'group/app#15', 'other/lib#3', 'group/app#20', 'group/app#21', 'group/app#22'],
  );
  assert.deepEqual(r.invalid, ['and']);
});

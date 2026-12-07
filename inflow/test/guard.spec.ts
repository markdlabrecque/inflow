import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBash, checkEdit, gitCalls, normalize, shellWrites, type GuardContext } from '../hooks/core/guard.ts';

const agent: GuardContext = { kind: 'agent', worktree: '/repo/.claude/worktrees/r1/1', integrationRoot: '/repo', cwd: '/repo/.claude/worktrees/r1/1' };
const main: GuardContext = { kind: 'main', integrationRoot: '/repo', cwd: '/repo' };

test('normalize resolves relative paths and ..', () => {
  assert.equal(normalize('src/../a.js', '/w'), '/w/a.js');
  assert.equal(normalize('/w/./x/', '/'), '/w/x');
});

test('gitCalls finds git in compound commands, past env and global options', () => {
  assert.deepEqual(
    gitCalls('cd x && FOO=1 git -C . --no-pager log -1; echo $(git push origin) | git status').map((c) => c.sub),
    ['log', 'push', 'status'],
  );
});

test('agents may commit and inspect, but not move branches or push', () => {
  for (const ok of ['git status', 'git add -A && git commit -m "x"', 'git diff main', 'git checkout -- src/a.js', 'git reset HEAD~1', 'git branch -d old', 'node --test']) {
    assert.equal(checkBash(ok, agent), null, ok);
  }
  for (const bad of ['git push', 'git checkout main', 'git switch -c x', 'git merge main', 'git rebase main', 'git reset --hard', 'git worktree add ../x', 'git branch -D x', 'npm test && git pull']) {
    assert.ok(checkBash(bad, agent), bad);
  }
});

test('agents edit only inside their worktree', () => {
  assert.equal(checkEdit('src/a.js', agent), null);
  assert.equal(checkEdit('/repo/.claude/worktrees/r1/1/README.md', agent), null);
  assert.match(checkEdit('/repo/src/a.js', agent)!, /outside/);
  assert.ok(checkEdit('../2/src/a.js', agent), 'another ticket\'s worktree');
});

test('during a run the main conversation reads but does not change the integration checkout', () => {
  assert.ok(checkEdit('src/a.js', main));
  assert.equal(checkEdit('/elsewhere/notes.md', main), null);
  for (const ok of ['git status', 'git log --oneline', 'git diff', 'git show HEAD', 'git branch', 'git fetch', 'git push origin main']) assert.equal(checkBash(ok, main), null, ok);
  for (const bad of ['git commit -m x', 'git checkout -b y', 'git merge inflow/r1/1', 'git reset --hard', 'git stash', 'git branch -D inflow/r1/1']) assert.ok(checkBash(bad, main), bad);
});

test('shellWrites finds redirections, file commands and in-place edits, following cd', () => {
  assert.deepEqual(shellWrites("printf 'q' >> README.md && git diff README.md", '/repo'), ['/repo/README.md']);
  assert.deepEqual(shellWrites('echo hi>a.txt 2>&1; cat x > /dev/null', '/w'), ['/w/a.txt']);
  assert.deepEqual(shellWrites('cd src && sed -i "" s/a/b/ math.js', '/repo'), ['/repo/src/math.js']);
  assert.deepEqual(shellWrites("perl -pi -e 's/a/b/' x.js", '/r'), ['/r/x.js']);
  assert.deepEqual(shellWrites('cp README.md /tmp/x && rm -f a b && chmod 644 c', '/r'), ['/tmp/x', '/r/a', '/r/b', '/r/c']);
  assert.deepEqual(shellWrites("grep '>' README.md | tee out.txt", '/r'), ['/r/out.txt']);
  assert.deepEqual(shellWrites('cat README.md; ls -la; node --test; sed s/a/b/ x', '/r'), []);
});

test('during a run, shell writes into the integration checkout are refused', () => {
  assert.match(checkBash("printf 'q' >> README.md", main)!, /writes \/repo\/README.md/);
  assert.ok(checkBash('cd /repo && touch x', { ...main, cwd: '/' }));
  assert.ok(checkBash('cp /tmp/a src/a.js', main));
  assert.equal(checkBash('cat README.md > /tmp/copy', main), null);
  assert.equal(checkBash('npm test 2>&1 | tail', main), null);
});

test('agents never run bd or change .beads/, even in the main worktree outside the integration checkout', () => {
  for (const bad of ['bd list', 'cd x && BEADS_DIR=/m/.beads bd close b-1', '/home/u/.claude/plugins/data/inflow/bd/1.3.4/bd ready', 'env FOO=1 bd update x', 'echo x > /main/.beads/config.yaml']) {
    assert.match(checkBash(bad, agent)!, /never run bd/, bad);
  }
  assert.match(checkEdit('/main/.beads/metadata.json', agent)!, /never run bd/);
  for (const ok of ['bdiff a b', 'echo bd', 'grep -r bd src', 'cat /main/.beads/README.md']) assert.equal(checkBash(ok, agent), null, ok);
  assert.equal(checkBash('bd list', main), null, 'the main conversation may read beads');
});

test('agents may write in their worktree and outside the repo, but not elsewhere in the checkout', () => {
  assert.equal(checkBash('echo x > notes.txt && sed -i "" s/a/b/ src/a.js', agent), null);
  assert.equal(checkBash('echo x > /tmp/scratch', agent), null);
  assert.ok(checkBash('cp CHANGELOG.md /repo/CHANGELOG.md', agent));
  assert.ok(checkBash('echo x > ../2/a.js', agent));
});

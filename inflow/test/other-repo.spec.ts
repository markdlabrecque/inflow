import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isOtherRepo } from '../hooks/core/other-repo.ts';
import { makeRepo, sh, tmp } from '../cli/test/helpers.ts';

const engine = {
  process: {
    run: async (argv: string[], opts: { cwd: string }) => {
      const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', cwd: opts.cwd });
      return { exitCode: r.status, stdout: r.stdout };
    },
  },
};

test('only a clone elsewhere is another repository', async () => {
  const repo = makeRepo();
  const base = tmp();
  const other = (...folders: string[]) => isOtherRepo(engine, repo, folders);

  const clone = join(base, 'clone');
  sh(base, 'clone', '-q', repo, clone);
  assert.equal(await other(clone), true, 'a separate clone');
  assert.equal(await other(base, clone), true, 'an existing folder, then the clone');
  assert.equal(await other(join(base, 'missing'), clone), false, 'a missing folder, then the clone');
  assert.equal(await other(join(base, 'missing')), false);

  assert.equal(await other(repo), false, 'the checkout');
  assert.equal(await other(join(repo, '.git')), false, "the checkout's .git folder");
  assert.equal(await other(join(repo, '.claude')), false, 'a folder inside the checkout');

  const linked = join(base, 'linked');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
  assert.equal(await other(linked), false, 'a linked worktree beside it');

  const link = join(base, 'link');
  symlinkSync(repo, link);
  assert.equal(await other(link), false, 'a symlink to it');

  // An ignored clone inside the checkout.
  const inner = join(repo, '.claude', 'worktrees', 'inner');
  mkdirSync(join(repo, '.claude', 'worktrees'), { recursive: true });
  sh(base, 'clone', '-q', repo, inner);
  assert.equal(await other(inner), false, 'a clone inside it');

  // A submodule.
  const sub = join(base, 'sub');
  sh(base, 'clone', '-q', repo, sub);
  sh(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/sub');
  assert.equal(await other(join(repo, 'vendor', 'sub')), false, 'a submodule');
  sh(repo, 'reset', '-q', '--hard');

  assert.equal(await other(clone), true, 'the clone is still another repository');
});

test('a clone whose working tree is the checkout, or the folder above it, is refused', async () => {
  const repo = makeRepo();
  const base = tmp();
  const enclosing = join(base, 'enclosing');
  mkdirSync(enclosing);
  const checkout = join(enclosing, 'repo');
  sh(enclosing, 'clone', '-q', repo, checkout);

  for (const [name, tree] of [['a', checkout], ['b', enclosing], ['c', '/']] as const) {
    const clone = join(base, `clone-${name}`);
    sh(base, 'clone', '-q', repo, clone);
    sh(clone, 'config', 'core.worktree', tree);
    assert.equal(await isOtherRepo(engine, checkout, [clone]), false, `core.worktree ${tree}`);
  }
});

test('a folder whose .git/refs or .git/refs/heads links into the checkout is refused', async () => {
  const repo = makeRepo();
  const base = tmp();
  for (const [name, linked] of [['a', 'refs'], ['b', 'refs/heads']] as const) {
    const clone = join(base, `clone-${name}`);
    sh(base, 'clone', '-q', repo, clone);
    assert.equal(await isOtherRepo(engine, repo, [clone]), true);
    rmSync(join(clone, '.git', linked), { recursive: true });
    symlinkSync(join(repo, '.git', linked), join(clone, '.git', linked));
    assert.equal(await isOtherRepo(engine, repo, [clone]), false, linked);
  }
});

test('a failing engine is not another repository', async () => {
  const repo = makeRepo();
  const failing = { process: { run: async () => { throw new Error('no git'); } } };
  assert.equal(await isOtherRepo(failing, repo, [repo]), false);
});

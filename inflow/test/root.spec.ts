import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../hooks/core/root.ts';
import { fakeTracker, makeRepo, runInflow, sh, tmp } from '../cli/test/helpers.ts';

/** A session in `dir`, with real git. Like the engine, session.repo() answers the main checkout. */
const session = (dir: string, main: string) => ({
  session: { root: async () => dir, cwd: async () => main, repo: async () => ({ root: main }) },
  process: {
    run: async (argv: string[]) => {
      const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' });
      return { exitCode: r.status, stdout: r.stdout };
    },
  },
});

test('a session in a linked worktree runs in that worktree and branch, not the main checkout', async () => {
  const main = makeRepo();
  const linked = join(tmp(), 'linked');
  sh(main, 'worktree', 'add', '-q', '-b', 'feature', linked);
  mkdirSync(join(linked, 'web'));

  for (const dir of [linked, join(linked, 'web')]) assert.equal(await repoRoot(session(dir, main)), linked);

  const tracker = fakeTracker({ issues: { '1': { title: 'One' } } as never });
  const root = await repoRoot(session(linked, main));
  const { json } = runInflow(['preflight', '--tickets', '1', '--repo', root], { cwd: main, env: { INFLOW_FAKE_TRACKER: tracker } });
  assert.equal(json.integration.root, linked);
  assert.equal(json.integration.branch, 'feature');
});

test('a session in the main checkout runs there', async () => {
  const main = makeRepo();
  assert.equal(await repoRoot(session(main, main)), main);
});

test('when git has no answer the session folder is used, never another checkout', async () => {
  const main = makeRepo();
  const outside = tmp();
  assert.equal(await repoRoot(session(outside, main)), outside);
  const failing = { ...session(outside, main), process: { run: async () => Promise.reject(new Error('no git')) } };
  assert.equal(await repoRoot(failing), outside);
});

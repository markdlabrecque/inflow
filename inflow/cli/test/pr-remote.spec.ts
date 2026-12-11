import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pullRequestChecks, type MakePreflight } from '../src/make/preflight.ts';
import { validateConfig } from '../src/config.ts';
import { compareIntegration, syncIntegration } from '../src/pr/remote.ts';
import { makePullRequestHost } from '../src/pr/index.ts';
import { parse } from 'yaml';
import { commitFile, INFLOW_YAML, makeRepo, makeRepoWithOrigin, sh, standInGh, standInNoMistakes, tmp, withPath } from './helpers.ts';

/** Where validateConfig places worktree.root: the default is /repo-worktrees. */
const TEST_BASE = { repo: '/repo', home: '/home/me' };

/** A clone of the bare origin, to give origin commits the repo doesn't have. */
function otherClone(bare: string) {
  const dir = tmp('inflow-clone-');
  sh(dir, 'clone', '-q', bare, '.');
  return dir;
}

/** The comparison without the resolved commit. */
const cmp = (repo: string, branch: string) => {
  const { remoteCommit: _, ...rest } = compareIntegration(repo, branch);
  return rest;
};

test('compareIntegration: missing when origin lacks the branch', () => {
  const { repo } = makeRepoWithOrigin();
  assert.deepEqual(cmp(repo, 'main'), { state: 'missing', ahead: 1, behind: 0 });
});

test('compareIntegration: same, ahead, behind and diverged', () => {
  const { repo, bare } = makeRepoWithOrigin();
  sh(repo, 'push', '-q', 'origin', 'main');
  assert.deepEqual(cmp(repo, 'main'), { state: 'same', ahead: 0, behind: 0 });

  commitFile(repo, 'a.txt', 'a');
  assert.deepEqual(cmp(repo, 'main'), { state: 'ahead', ahead: 1, behind: 0 });

  sh(repo, 'reset', '-q', '--hard', 'HEAD~1');
  const clone = otherClone(bare);
  commitFile(clone, 'b.txt', 'b');
  commitFile(clone, 'c.txt', 'c');
  sh(clone, 'push', '-q', 'origin', 'main');
  assert.deepEqual(cmp(repo, 'main'), { state: 'behind', ahead: 0, behind: 2 });

  commitFile(repo, 'd.txt', 'd');
  assert.deepEqual(cmp(repo, 'main'), { state: 'diverged', ahead: 1, behind: 2 });
});

test('compareIntegration throws fetch_failed when origin is unreachable', () => {
  const repo = makeRepo();
  sh(repo, 'remote', 'add', 'origin', '/nonexistent/nowhere.git');
  assert.throws(() => compareIntegration(repo, 'main'), (e: any) => e.kind === 'fetch_failed' && /reach origin/.test(e.message));
});

test('syncIntegration pushes a missing branch and new commits, fast-forwards, and refuses divergence', () => {
  const { repo, bare } = makeRepoWithOrigin();
  assert.equal(syncIntegration(repo, 'main').state, 'missing');
  assert.equal(sh(bare, 'rev-parse', 'main'), sh(repo, 'rev-parse', 'main'));

  commitFile(repo, 'a.txt', 'a');
  assert.equal(syncIntegration(repo, 'main').state, 'ahead');
  assert.equal(sh(bare, 'rev-parse', 'main'), sh(repo, 'rev-parse', 'main'));

  const clone = otherClone(bare);
  const remoteHead = commitFile(clone, 'b.txt', 'b');
  sh(clone, 'push', '-q', 'origin', 'main');
  assert.equal(syncIntegration(repo, 'main').state, 'behind');
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), remoteHead);

  assert.equal(syncIntegration(repo, 'main').state, 'same');

  commitFile(repo, 'c.txt', 'c');
  const other = commitFile(clone, 'd.txt', 'd');
  sh(clone, 'push', '-q', 'origin', 'main');
  const local = sh(repo, 'rev-parse', 'HEAD');
  assert.throws(() => syncIntegration(repo, 'main'), (e: any) => e.kind === 'integration_diverged');
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), local);
  assert.equal(sh(bare, 'rev-parse', 'main'), other);
});

test('a tag named like the integration branch is not mistaken for it', () => {
  const { repo, bare } = makeRepoWithOrigin();
  sh(repo, 'push', '-q', 'origin', 'main');
  const clone = otherClone(bare);
  commitFile(clone, 'x.txt', 'x');
  sh(clone, 'tag', 'main');
  sh(clone, 'push', '-q', 'origin', 'refs/tags/main');
  const local = sh(repo, 'rev-parse', 'HEAD');
  assert.deepEqual(cmp(repo, 'main'), { state: 'same', ahead: 0, behind: 0 });
  sh(repo, 'tag', 'main');
  assert.equal(syncIntegration(repo, 'main').state, 'same');
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), local);
});

test('a GitHub origin written as an insteadOf shorthand is still GitHub', () => {
  const repo = makeRepo();
  sh(repo, 'config', 'url.git@github.com:.insteadOf', 'gh:');
  sh(repo, 'remote', 'add', 'origin', 'gh:owner/app.git');
  assert.equal(makePullRequestHost(repo, config('')).project, 'owner/app');
});

function config(extra: string) {
  const v = validateConfig(parse(INFLOW_YAML + extra), TEST_BASE);
  assert.deepEqual(v.errors, []);
  return v.config!;
}
const fresh = (): MakePreflight => ({ problems: [], warnings: [], pullRequests: null }) as unknown as MakePreflight;
const ENABLED = 'pull_requests: { enabled: true }\n';

test('preflight with pull requests on: a ready repository passes and reports the sync', () => {
  const { repo, bare } = makeRepoWithOrigin();
  const gh = standInGh({ defaultBranch: 'main' });
  const nm = standInNoMistakes();
  const before = sh(repo, 'rev-parse', 'HEAD');
  const r = fresh();
  withPath([gh, nm], () => pullRequestChecks(repo, config(ENABLED), 'main', r));
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.pullRequests, { project: 'owner/app', defaultBranch: 'main', finalPr: false, sync: { action: 'push_new', commits: 1 }, branchWarning: null });
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), before);
  assert.equal(sh(bare, 'for-each-ref'), '', 'the remote is untouched');
});

test('preflight with pull requests on: a branch other than the default gets a final pull request', () => {
  const { repo } = makeRepoWithOrigin();
  sh(repo, 'push', '-q', 'origin', 'main');
  sh(repo, 'checkout', '-q', '-b', 'feature');
  commitFile(repo, 'a.txt', 'a');
  const r = fresh();
  withPath([standInGh(), standInNoMistakes()], () => pullRequestChecks(repo, config(ENABLED), 'feature', r));
  assert.deepEqual(r.problems, []);
  assert.equal(r.pullRequests!.finalPr, true);
  assert.deepEqual(r.pullRequests!.sync, { action: 'push_new', commits: 2 });
});

test('preflight warns when branch protection or rules may refuse a push', () => {
  const { repo } = makeRepoWithOrigin();
  const r = fresh();
  withPath([standInGh({ branch: { protected: true }, rules: [{ type: 'pull_request' }, { type: 'deletion' }] }), standInNoMistakes()], () =>
    pullRequestChecks(repo, config(ENABLED), 'main', r),
  );
  assert.match(r.pullRequests!.branchWarning!, /protected.*pull_request/);
  assert.doesNotMatch(r.pullRequests!.branchWarning!, /deletion/);
  const r2 = fresh();
  withPath([standInGh({ branch: null, rules: null }), standInNoMistakes()], () => pullRequestChecks(repo, config(ENABLED), 'main', r2));
  assert.equal(r2.pullRequests!.branchWarning, null);
});

const problemsFor = (setup: (repo: string) => void, gh = standInGh(), nm = standInNoMistakes()) => {
  const { repo } = makeRepoWithOrigin();
  setup(repo);
  const r = fresh();
  withPath([gh, nm], () => pullRequestChecks(repo, config(ENABLED), 'main', r));
  return r.problems;
};

test('preflight refuses a missing or non-GitHub origin', () => {
  const noOrigin = fresh();
  withPath([standInGh(), standInNoMistakes()], () => pullRequestChecks(makeRepo(), config(ENABLED), 'main', noOrigin));
  assert.ok(noOrigin.problems.some((p) => /no origin/.test(p)));
  const other = problemsFor((repo) => sh(repo, 'remote', 'set-url', 'origin', 'git@gitlab.example.test:owner/app.git'));
  assert.ok(other.some((p) => /not GitHub.*GitHub only for now/.test(p)), other.join('\n'));
});

test('preflight refuses when gh is signed out or cannot push', () => {
  assert.ok(problemsFor(() => {}, standInGh({ signedIn: false })).some((p) => /not signed in/.test(p)));
  assert.ok(problemsFor(() => {}, standInGh({ canPush: false })).some((p) => /no permission to push/.test(p)));
});

test('preflight refuses when no-mistakes is missing or not initialised', () => {
  const { repo } = makeRepoWithOrigin();
  const r = fresh();
  const saved = process.env.PATH;
  process.env.PATH = standInGh();
  try {
    pullRequestChecks(repo, config(ENABLED), 'main', r);
  } finally {
    process.env.PATH = saved;
  }
  assert.ok(r.problems.some((p) => /no-mistakes is not installed/.test(p)));
  assert.ok(problemsFor(() => {}, standInGh(), standInNoMistakes({ axiExit: 1 })).some((p) => /no-mistakes init/.test(p)));
});

test('preflight refuses an unreachable origin and a diverged integration branch', () => {
  const lost = makeRepoWithOrigin();
  sh(lost.repo, 'config', 'core.sshCommand', '/bin/false');
  const unreachable = fresh();
  withPath([standInGh(), standInNoMistakes()], () => pullRequestChecks(lost.repo, config(ENABLED), 'main', unreachable));
  assert.ok(unreachable.problems.some((p) => /reach origin/.test(p)), unreachable.problems.join('\n'));
  const { repo, bare } = makeRepoWithOrigin();
  sh(repo, 'push', '-q', 'origin', 'main');
  commitFile(repo, 'a.txt', 'a');
  const clone = otherClone(bare);
  commitFile(clone, 'b.txt', 'b');
  sh(clone, 'push', '-q', 'origin', 'main');
  const r = fresh();
  const local = sh(repo, 'rev-parse', 'HEAD');
  withPath([standInGh(), standInNoMistakes()], () => pullRequestChecks(repo, config(ENABLED), 'main', r));
  assert.ok(r.problems.some((p) => /different commits/.test(p)));
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), local);
});

test('makePullRequestHost honours tracker.provider for GitHub Enterprise', () => {
  const repo = makeRepo();
  sh(repo, 'remote', 'add', 'origin', 'git@git.corp.example:team/app.git');
  assert.throws(() => makePullRequestHost(repo, config('')), (e: any) => e.kind === 'pr_host_unsupported');
  const host = makePullRequestHost(repo, config('').tracker.provider === 'auto' ? { tracker: { provider: 'github', labels: { inProgress: 'a', done: 'b' } } } : config(''));
  assert.equal(host.host, 'git.corp.example');
});

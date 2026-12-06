import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLACEHOLDER_GATE } from '../src/init.ts';
import { runInflow, sh, tmp } from './helpers.ts';

/** A repository with the given files and one commit, but no workflow file. */
function bareRepo(files: Record<string, string> = {}): string {
  const repo = tmp('inflow-init-');
  sh(repo, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries({ 'README.md': 'hi\n', ...files })) {
    mkdirSync(join(repo, name, '..'), { recursive: true });
    writeFileSync(join(repo, name), content);
  }
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'initial');
  return repo;
}

const gatesOf = (json: any) => Object.fromEntries(json.gates.map((g: any) => [g.name, g.run]));

test('init detects node scripts, writes a valid file and gitignores run data', () => {
  const repo = bareRepo({
    'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .', build: 'tsc' } }),
    'pnpm-lock.yaml': '',
  });
  const r = runInflow(['init'], { cwd: repo });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.deepEqual(gatesOf(r.json), { test: 'pnpm test', lint: 'pnpm run lint' });
  assert.deepEqual(r.json.gitignoreAdded, ['.claude/inflow-runs/', '.claude/worktrees/']);
  assert.match(readFileSync(join(repo, '.claude/inflow.yaml'), 'utf8'), /gates: \[test, lint\]/);
  // The written file passes inflow check with no gitignore warnings.
  const check = runInflow(['check'], { cwd: repo });
  assert.equal(check.code, 0, check.stdout);
  assert.deepEqual(check.json.warnings, []);
});

test('init detects PHP tooling and a DDEV project', () => {
  const repo = bareRepo({
    'composer.json': JSON.stringify({ scripts: { phpcs: 'phpcs' } }),
    'phpunit.xml.dist': '<phpunit/>',
    'phpstan.neon': '',
    '.ddev/config.yaml': 'name: my-site\ntype: wordpress\n',
  });
  const r = runInflow(['init'], { cwd: repo });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(gatesOf(r.json), { lint: 'composer phpcs', test: 'vendor/bin/phpunit', analyse: 'vendor/bin/phpstan analyse --no-progress' });
  assert.equal(r.json.ddev, true);
  assert.ok(r.json.warnings.some((w: any) => w.path === 'worktree.setup'));
  assert.match(readFileSync(join(repo, '.claude/inflow.yaml'), 'utf8'), /# setup: "ddev config --project-name=my-site-inflow-/);
});

test('init with nothing to detect writes a placeholder gate that fails', () => {
  const repo = bareRepo({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  const r = runInflow(['init'], { cwd: repo });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.placeholderGate, true);
  assert.deepEqual(r.json.gates, []);
  assert.ok(r.json.warnings.some((w: any) => w.path === 'gates.test'));
  const check = runInflow(['check'], { cwd: repo });
  assert.equal(check.json.config.gates.test.run, PLACEHOLDER_GATE);
});

test('init refuses to overwrite unless forced, and keeps an existing gitignore', () => {
  const repo = bareRepo({ '.gitignore': 'vendor/\n.claude/worktrees/' });
  assert.equal(runInflow(['init'], { cwd: repo }).code, 0);
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), 'vendor/\n.claude/worktrees/\n\n# inflow run data\n.claude/inflow-runs/\n');
  const again = runInflow(['init'], { cwd: repo });
  assert.equal(again.code, 1);
  assert.equal(again.json.error.kind, 'config_exists');
  const forced = runInflow(['init', '--force'], { cwd: repo });
  assert.equal(forced.code, 0, forced.stdout);
  assert.equal(forced.json.overwritten, true);
  assert.deepEqual(forced.json.gitignoreAdded, []);
  assert.ok(existsSync(join(repo, '.claude/inflow.yaml')));
});

test('check without a workflow file reports config_missing', () => {
  const repo = bareRepo();
  const r = runInflow(['check'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.kind, 'config_missing');
});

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

const pkgJson = (scripts: Record<string, string> = { test: 'vitest run' }, extra: object = {}) => JSON.stringify({ scripts, ...extra });

/** Run init, then check the file it wrote. */
function initChecked(repo: string) {
  const r = runInflow(['init'], { cwd: repo });
  assert.equal(r.code, 0, r.stdout);
  const check = runInflow(['check'], { cwd: repo });
  assert.equal(check.code, 0, check.stdout);
  return { r, check, yaml: readFileSync(join(repo, '.claude/inflow.yaml'), 'utf8') };
}

const gatesOf = (json: any) => Object.fromEntries(json.gates.map((g: any) => [g.name, g.run]));

test('init writes the pull_requests block commented out, so a new project has it off', () => {
  const { yaml } = initChecked(bareRepo({ 'package.json': pkgJson() }));
  assert.match(yaml, /^# pull_requests:$/m);
  assert.doesNotMatch(yaml, /^pull_requests:/m);
});

test('init detects node scripts, writes a valid file and gitignores run data', () => {
  const repo = bareRepo({
    'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .', build: 'tsc' } }),
    'pnpm-lock.yaml': '',
  });
  const r = runInflow(['init'], { cwd: repo });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.deepEqual(gatesOf(r.json), { test: 'pnpm test', lint: 'pnpm run lint' });
  assert.equal(r.json.setup, 'pnpm install --frozen-lockfile');
  assert.deepEqual(r.json.gitignoreAdded, ['.claude/inflow-runs/']);
  assert.match(readFileSync(join(repo, '.claude/inflow.yaml'), 'utf8'), /gates: \[test, lint\]/);
  // The written file passes inflow check with no gitignore warnings.
  const check = runInflow(['check'], { cwd: repo });
  assert.equal(check.code, 0, check.stdout);
  assert.deepEqual(check.json.warnings, []);
});

test('check asks for worktree.root to be gitignored only when it is inside the repository', () => {
  const repo = bareRepo({});
  assert.equal(runInflow(['init'], { cwd: repo }).code, 0);
  const file = join(repo, '.claude/inflow.yaml');
  const yaml = readFileSync(file, 'utf8');
  writeFileSync(file, yaml.replace(/^ {2}# root: .*$/m, '  root: .claude/worktrees'));
  assert.deepEqual(runInflow(['check'], { cwd: repo }).json.warnings, [{ path: join('.claude', 'worktrees'), message: 'should be gitignored' }]);
  writeFileSync(file, yaml.replace(/^ {2}# root: .*$/m, '  root: ../elsewhere'));
  assert.deepEqual(runInflow(['check'], { cwd: repo }).json.warnings, []);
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
  assert.equal(r.json.setup, null);
  assert.doesNotMatch(readFileSync(join(repo, '.claude/inflow.yaml'), 'utf8'), /^ {2}setup:/m);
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

test('root checks win: subfolders are not searched', () => {
  const repo = bareRepo({ 'package.json': pkgJson(), 'package-lock.json': '{}', 'web/package.json': pkgJson(), 'web/package-lock.json': '{}' });
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: 'npm test' });
  assert.equal(r.json.setup, 'npm ci');
});

test('one package in a subfolder keeps plain gate names and runs in its folder', () => {
  const repo = bareRepo({ 'web/package.json': pkgJson({ test: 'vitest', lint: 'eslint .' }), 'web/package-lock.json': '{}' });
  const { r, yaml } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: 'cd web && npm test', lint: 'cd web && npm run lint' });
  assert.equal(r.json.placeholderGate, false);
  assert.equal(r.json.setup, 'cd web && npm ci');
  assert.match(yaml, /^ {2}setup: "cd web && npm ci"$/m);
  assert.ok(r.json.gates.every((g: any) => g.source.startsWith('web/')));
});

test('a folder with a space is quoted and works', () => {
  const repo = bareRepo({ 'my app/package.json': pkgJson(), 'my app/pnpm-lock.yaml': '' });
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: "cd 'my app' && pnpm test" });
  assert.equal(r.json.setup, "cd 'my app' && pnpm install --frozen-lockfile");
});

test('two to five packages get folder-prefixed gate names and one install each', () => {
  const repo = bareRepo({
    'web/package.json': pkgJson(),
    'web/yarn.lock': '',
    'web/.yarnrc.yml': '',
    'api/composer.json': JSON.stringify({ scripts: { test: 'phpunit' } }),
    'api/composer.lock': '{}',
  });
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { 'api-test': 'cd api && composer test', 'web-test': 'cd web && yarn test' });
  assert.equal(r.json.setup, '(cd api && composer install --no-interaction) && (cd web && yarn install --immutable)');
});

test('a package with node and composer files gets both installs; bun and yarn classic', () => {
  const repo = bareRepo({
    'app/package.json': pkgJson(),
    'app/bun.lock': '',
    'app/composer.json': JSON.stringify({ scripts: { lint: 'phpcs' } }),
    'app/composer.lock': '{}',
    'tool/package.json': pkgJson(),
    'tool/yarn.lock': '',
  });
  const { r } = initChecked(repo);
  assert.equal(
    r.json.setup,
    '(cd app && bun install --frozen-lockfile) && (cd app && composer install --no-interaction) && (cd tool && yarn install --frozen-lockfile)',
  );
});

test('workspace packages share the root lockfile and install once from there', () => {
  const repo = bareRepo({
    'package.json': pkgJson({ build: 'tsc' }, { workspaces: ['packages/*'] }),
    'package-lock.json': '{}',
    'packages/a/package.json': pkgJson(),
    'packages/b/package.json': pkgJson(),
  });
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { 'packages-a-test': 'cd packages/a && npm test', 'packages-b-test': 'cd packages/b && npm test' });
  assert.equal(r.json.setup, 'npm ci');
});

test('root package with a lockfile gets an install without cd', () => {
  const repo = bareRepo({
    'package.json': pkgJson(),
    'pnpm-lock.yaml': '',
  });
  const { r } = initChecked(repo);
  assert.equal(r.json.setup, 'pnpm install --frozen-lockfile');
});

test('a root-lockfile install is joined with a subfolder install', () => {
  const repo = bareRepo({
    'package.json': JSON.stringify({ private: true }),
    'pnpm-lock.yaml': '',
    'packages/a/package.json': pkgJson(),
    'packages/b/package.json': pkgJson(),
    'packages/b/package-lock.json': '{}',
  });
  const { r } = initChecked(repo);
  assert.equal(r.json.setup, 'pnpm install --frozen-lockfile && (cd packages/b && npm ci)');
});

test('an ignored manifest beside a tracked file in a subfolder does not count', () => {
  const repo = bareRepo({
    'web/package.json': pkgJson(),
    'web/package-lock.json': '{}',
    'docs/README.md': 'x\n',
    '.gitignore': 'docs/package.json\n',
  });
  writeFileSync(join(repo, 'docs/package.json'), pkgJson());
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: 'cd web && npm test' });
  assert.equal(r.json.setup, 'cd web && npm ci');
});

test('an ignored root package.json does not stop the subfolder search', () => {
  const repo = bareRepo({ 'web/package.json': pkgJson(), 'web/package-lock.json': '{}', '.gitignore': '/package.json\n' });
  writeFileSync(join(repo, 'package.json'), pkgJson());
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: 'cd web && npm test' });
});

test('a folder starting with a dash is reached with ./', () => {
  const repo = bareRepo({ '-web/package.json': pkgJson(), '-web/package-lock.json': '{}' });
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: "cd ./-web && npm test" });
  assert.equal(r.json.setup, 'cd ./-web && npm ci');
});

test('gate names are slugged and de-duplicated', () => {
  const repo = bareRepo({
    'packages/API/package.json': pkgJson(),
    'packages-api/package.json': pkgJson(),
    '1st/package.json': pkgJson(),
  });
  const { r } = initChecked(repo);
  assert.deepEqual(Object.keys(gatesOf(r.json)).sort(), ['packages-api-2-test', 'packages-api-test', 'pkg-1st-test']);
});

test('skipped folders are not searched, nor are packages inside a found package', () => {
  const repo = bareRepo({
    'node_modules/x/package.json': pkgJson(),
    'vendor/y/package.json': pkgJson(),
    '.hidden/package.json': pkgJson(),
    'examples/package.json': pkgJson(),
    'Fixtures/package.json': pkgJson(),
    'test/package.json': pkgJson(),
    'tests/package.json': pkgJson(),
    'a/tests/package.json': pkgJson(),
    'web/package.json': pkgJson(),
    'web/sub/package.json': pkgJson(),
    '.gitignore': 'ignored/\n',
  });
  mkdirSync(join(repo, 'ignored'));
  writeFileSync(join(repo, 'ignored/package.json'), pkgJson());
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: 'cd web && npm test' });
});

test('packages deeper than two levels are not found', () => {
  const repo = bareRepo({ 'a/b/c/package.json': pkgJson(), 'a/b/d/package.json': pkgJson() });
  const r = runInflow(['init'], { cwd: repo });
  assert.equal(r.json.placeholderGate, true);
});

test('two levels down are found, and the search works before the first commit', () => {
  const repo = tmp('inflow-init-');
  sh(repo, 'init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'apps/web'), { recursive: true });
  writeFileSync(join(repo, 'apps/web/package.json'), pkgJson());
  writeFileSync(join(repo, 'apps/web/package-lock.json'), '{}');
  const { r } = initChecked(repo);
  assert.deepEqual(gatesOf(r.json), { test: 'cd apps/web && npm test' });
});

test('an ignored lockfile does not count, and a package with no lockfile warns', () => {
  const repo = bareRepo({ 'web/package.json': pkgJson(), '.gitignore': 'package-lock.json\n' });
  writeFileSync(join(repo, 'web/package-lock.json'), '{}');
  const { r, yaml } = initChecked(repo);
  assert.equal(r.json.setup, null);
  assert.doesNotMatch(yaml, /^ {2}setup:/m);
  assert.match(yaml, /# setup:/);
  const w = r.json.warnings.find((x: any) => x.path === 'worktree.setup');
  assert.ok(w && w.message.includes('web'), JSON.stringify(r.json.warnings));
});

test('python, cargo and go packages get no install step and no warning', () => {
  const repo = bareRepo({ 'svc/go.mod': 'module x\n', 'lib/Cargo.toml': '[package]\n', 'py/pytest.ini': '' });
  const { r } = initChecked(repo);
  assert.equal(r.json.setup, null);
  assert.equal(r.json.warnings.length, 0, JSON.stringify(r.json.warnings));
});

test('DDEV keeps the commented suggestion and writes no active setup', () => {
  const repo = bareRepo({ 'composer.json': JSON.stringify({ scripts: { test: 'phpunit' } }), 'composer.lock': '{}', '.ddev/config.yaml': 'name: my-site\n' });
  const { r, yaml } = initChecked(repo);
  assert.equal(r.json.setup, null);
  assert.doesNotMatch(yaml, /^ {2}setup:/m);
  assert.match(yaml, /# setup: "ddev config/);
});

test('more than five packages keep the placeholder gate and list the packages', () => {
  const files: Record<string, string> = {};
  for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) files[`${n}/package.json`] = pkgJson();
  const repo = bareRepo(files);
  const { r } = initChecked(repo);
  assert.equal(r.json.placeholderGate, true);
  assert.equal(r.json.setup, null);
  const w = r.json.warnings.find((x: any) => x.message.includes('a, b, c, d, e, f'));
  assert.ok(w, JSON.stringify(r.json.warnings));
});

test('five packages are still used', () => {
  const files: Record<string, string> = {};
  for (const n of ['a', 'b', 'c', 'd', 'e']) files[`${n}/go.mod`] = 'module x\n';
  const { r } = initChecked(bareRepo(files));
  assert.equal(r.json.placeholderGate, false);
  assert.equal(Object.keys(gatesOf(r.json)).length, 10);
});

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PATH, loadConfig } from './config.ts';
import { InflowError } from './errors.ts';
import { gitRaw, isIgnored } from './git.ts';

/** A gate init found, and the file that suggested it. */
export interface DetectedGate {
  name: string;
  run: string;
  source: string;
}

export interface Detection {
  gates: DetectedGate[];
  ddev: { project: string | null } | null;
  /** The worktree.setup command, or null when there is none to write. */
  setup: string | null;
  warnings: { path: string; message: string }[];
}

export interface InitResult {
  ok: boolean;
  file: string;
  overwritten: boolean;
  gates: DetectedGate[];
  placeholderGate: boolean;
  ddev: boolean;
  setup: string | null;
  gitignoreAdded: string[];
  errors: { path: string; message: string }[];
  warnings: { path: string; message: string }[];
}

const RUN_DIRS = ['.claude/inflow-runs/'];
export const PLACEHOLDER_GATE = `echo "Set a real test command in ${CONFIG_PATH}" >&2; exit 1`;
const MAX_PACKAGES = 5;
const MAX_DEPTH = 2;
const SKIP_DIRS = /^(node_modules|vendor|examples?|fixtures?|tests?)$/i;

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Every file git knows about or could add, relative to the repository root. Ignored files are left out. */
function listFiles(repo: string): Set<string> {
  const r = gitRaw(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (r.code !== 0) throw new InflowError('git_failed', `git ls-files failed: ${(r.stderr || r.stdout).trim()}`);
  return new Set(r.stdout.split('\0').filter(Boolean));
}

const skipped = (segment: string) => segment.startsWith('.') || SKIP_DIRS.test(segment);

/** Folders one or two levels down that hold listed files, shallowest first and sorted, skip list applied. */
function candidateFolders(files: Set<string>): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let depth = 1; depth <= MAX_DEPTH && depth < parts.length; depth++) {
      const dir = parts.slice(0, depth);
      if (dir.some(skipped)) break;
      out.add(dir.join('/'));
    }
  }
  return [...out].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
}

const joinRel = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`);

/** A file counts only when git lists it (so not ignored) and it exists on disk (the index can list deleted files). */
const present = (repo: string, dir: string, name: string, files: Set<string>) =>
  files.has(joinRel(dir, name)) && existsSync(join(repo, dir, name));

type Tool = 'npm' | 'pnpm' | 'yarn' | 'bun';
const LOCKFILES: [Tool, string[]][] = [
  ['pnpm', ['pnpm-lock.yaml']],
  ['yarn', ['yarn.lock']],
  ['bun', ['bun.lock', 'bun.lockb']],
  ['npm', ['package-lock.json', 'npm-shrinkwrap.json']],
];

const RUNNERS: Record<Tool, { test: string; run: (s: string) => string }> = {
  npm: { test: 'npm test', run: (s) => `npm run ${s}` },
  pnpm: { test: 'pnpm test', run: (s) => `pnpm run ${s}` },
  yarn: { test: 'yarn test', run: (s) => `yarn run ${s}` },
  bun: { test: 'bun run test', run: (s) => `bun run ${s}` },
};

const INSTALL: Record<Tool, string> = {
  npm: 'npm ci',
  pnpm: 'pnpm install --frozen-lockfile',
  yarn: 'yarn install --frozen-lockfile',
  bun: 'bun install --frozen-lockfile',
};

/** One folder's gates, with commands relative to that folder. */
function detectFolder(repo: string, rel: string, files: Set<string>): DetectedGate[] {
  const abs = rel === '' ? repo : join(repo, rel);
  const found = new Map<string, DetectedGate>();
  const add = (name: string, run: string, source: string) => {
    if (!found.has(name)) found.set(name, { name, run, source });
  };
  const has = (...names: string[]) => names.find((n) => present(repo, rel, n, files)) ?? null;

  const pkg = has('package.json') ? readJson(join(abs, 'package.json')) : null;
  const scripts: Record<string, unknown> = pkg?.scripts ?? {};
  if (pkg) {
    const n = RUNNERS[nodeLock(repo, rel, files)?.tool ?? 'npm'];
    const real = (s: string) => typeof scripts[s] === 'string' && !/no test specified/.test(scripts[s] as string);
    if (real('test')) add('test', n.test, 'package.json scripts.test');
    if (real('lint')) add('lint', n.run('lint'), 'package.json scripts.lint');
    if (real('typecheck')) add('typecheck', n.run('typecheck'), 'package.json scripts.typecheck');
  }

  const composer = has('composer.json') ? readJson(join(abs, 'composer.json')) : null;
  if (composer) {
    const cs: Record<string, unknown> = composer.scripts ?? {};
    if (cs.test) add('test', 'composer test', 'composer.json scripts.test');
    if (cs.lint) add('lint', 'composer lint', 'composer.json scripts.lint');
    else if (cs.phpcs) add('lint', 'composer phpcs', 'composer.json scripts.phpcs');
    if (cs.phpstan) add('analyse', 'composer phpstan', 'composer.json scripts.phpstan');
    else if (cs.analyse) add('analyse', 'composer analyse', 'composer.json scripts.analyse');
  }
  const phpunit = has('phpunit.xml', 'phpunit.xml.dist');
  if (phpunit) add('test', 'vendor/bin/phpunit', phpunit);
  const phpcs = has('phpcs.xml', 'phpcs.xml.dist', '.phpcs.xml', '.phpcs.xml.dist');
  if (phpcs) add('lint', 'vendor/bin/phpcs', phpcs);
  const phpstan = has('phpstan.neon', 'phpstan.neon.dist', 'phpstan.dist.neon');
  if (phpstan) add('analyse', 'vendor/bin/phpstan analyse --no-progress', phpstan);

  if (has('Cargo.toml')) {
    add('test', 'cargo test', 'Cargo.toml');
    add('lint', 'cargo clippy -- -D warnings', 'Cargo.toml');
  }
  if (has('go.mod')) {
    add('test', 'go test ./...', 'go.mod');
    add('lint', 'go vet ./...', 'go.mod');
  }
  const pyproject = has('pyproject.toml') ? readFileSync(join(abs, 'pyproject.toml'), 'utf8') : '';
  const pytest = has('pytest.ini') ?? (/\[tool\.pytest/.test(pyproject) ? 'pyproject.toml' : null);
  if (pytest) add('test', 'pytest', pytest);
  if (/\[tool\.ruff/.test(pyproject) || has('ruff.toml', '.ruff.toml')) add('lint', 'ruff check .', 'ruff config');

  const makefile = has('Makefile', 'makefile');
  if (makefile && /^test:/m.test(readFileSync(join(abs, makefile), 'utf8'))) add('test', 'make test', makefile);

  return [...found.values()];
}

/** The package manager and the folder of the nearest lockfile, from `rel` up to the repository root. */
function nodeLock(repo: string, rel: string, files: Set<string>): { tool: Tool; dir: string } | null {
  let dir = rel;
  for (;;) {
    for (const [tool, names] of LOCKFILES) {
      if (names.some((n) => present(repo, dir, n, files))) return { tool, dir };
    }
    if (dir === '') return null;
    const i = dir.lastIndexOf('/');
    dir = i < 0 ? '' : dir.slice(0, i);
  }
}

/** Quote a folder for the shell only when it needs it. */
function shq(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

const inFolder = (dir: string, cmd: string) => (dir === '' ? cmd : `cd ${shq(dir.startsWith('-') ? `./${dir}` : dir)} && ${cmd}`);

/** Install steps for one package: [folder, command], plus a warning when a manifest has no lockfile. */
function installSteps(rel: string, files: Set<string>, repo: string): { steps: [string, string][]; warnings: string[] } {
  const steps: [string, string][] = [];
  const warnings: string[] = [];
  const where = rel === '' ? 'the repository root' : rel;
  if (present(repo, rel, 'package.json', files)) {
    const lock = nodeLock(repo, rel, files);
    if (!lock) warnings.push(`${where} has a package.json but no lockfile, so no install step was written`);
    else {
      let cmd = INSTALL[lock.tool];
      if (lock.tool === 'yarn' && present(repo, lock.dir, '.yarnrc.yml', files)) cmd = 'yarn install --immutable';
      steps.push([lock.dir, cmd]);
    }
  }
  if (present(repo, rel, 'composer.json', files)) {
    if (present(repo, rel, 'composer.lock', files)) steps.push([rel, 'composer install --no-interaction']);
    else warnings.push(`${where} has a composer.json but no composer.lock, so no Composer install step was written`);
  }
  return { steps, warnings };
}

/** Join install steps into one shell command. Folders other than the root get a subshell when there are several. */
function setupCommand(steps: [string, string][]): string | null {
  if (!steps.length) return null;
  if (steps.length === 1) return inFolder(steps[0]![0], steps[0]![1]);
  return steps.map(([dir, cmd]) => (dir === '' ? cmd : `(${inFolder(dir, cmd)})`)).join(' && ');
}

const slug = (folder: string) => {
  const s = folder.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return /^[a-z]/.test(s) ? s : `pkg-${s}`.replace(/-+$/, '');
};

/** Look at the repository's build files and suggest gates and an install step. */
export function detect(repo: string): Detection {
  const files = listFiles(repo);
  const warnings: Detection['warnings'] = [];
  const packages: { dir: string; gates: DetectedGate[] }[] = [];

  const rootGates = detectFolder(repo, '', files);
  if (rootGates.length) packages.push({ dir: '', gates: rootGates });
  else {
    for (const dir of candidateFolders(files)) {
      if (packages.some((p) => dir.startsWith(`${p.dir}/`))) continue;
      const gates = detectFolder(repo, dir, files);
      if (gates.length) packages.push({ dir, gates });
    }
  }

  let ddev: Detection['ddev'] = null;
  if (existsSync(join(repo, '.ddev', 'config.yaml'))) {
    const m = readFileSync(join(repo, '.ddev', 'config.yaml'), 'utf8').match(/^name:\s*["']?([A-Za-z0-9._-]+)/m);
    ddev = { project: m?.[1] ?? null };
  }

  if (packages.length > MAX_PACKAGES) {
    warnings.push({
      path: 'gates.test',
      message: `found ${packages.length} packages (${packages.map((p) => p.dir).join(', ')}); the placeholder gate stays until you pick the ones the gates should cover`,
    });
    return { gates: [], ddev, setup: null, warnings };
  }

  const gates: DetectedGate[] = [];
  const several = packages.length > 1;
  const used = new Set<string>();
  for (const p of packages) {
    let prefix = '';
    if (several) {
      const base = slug(p.dir);
      let s = base;
      for (let i = 2; used.has(s); i++) s = `${base}-${i}`;
      used.add(s);
      prefix = `${s}-`;
    }
    for (const g of p.gates) {
      gates.push({
        name: `${prefix}${g.name}`,
        run: inFolder(p.dir, g.run),
        source: p.dir === '' ? g.source : `${p.dir}/${g.source}`,
      });
    }
  }

  let setup: string | null = null;
  if (!ddev) {
    const steps: [string, string][] = [];
    for (const p of packages) {
      const r = installSteps(p.dir, files, repo);
      for (const w of r.warnings) warnings.push({ path: 'worktree.setup', message: w });
      for (const s of r.steps) if (!steps.some((x) => x[0] === s[0] && x[1] === s[1])) steps.push(s);
    }
    setup = setupCommand(steps);
  }

  return { gates, ddev, setup, warnings };
}

const q = (s: string) => JSON.stringify(s);

/** The workflow file, with comments, for the gates found. */
export function render(d: Detection): string {
  const gates = d.gates.length ? d.gates : [{ name: 'test', run: PLACEHOLDER_GATE, source: 'placeholder' }];
  const gateLines = gates.map((g) => `  ${g.name}: ${q(g.run)}${g.source === 'placeholder' ? '   # nothing detected: replace this' : `   # from ${g.source}`}`);
  const gateList = gates.map((g) => g.name).join(', ');
  const project = d.ddev?.project ?? '<project>';
  const ddevLines = d.ddev
    ? [
        '  # This repository uses DDEV. Gates run on the host in the bead\'s worktree. If they need PHP,',
        '  # a database or other services, give each worktree its own DDEV project here. setup must not',
        '  # leave tracked files changed, or the gates refuse to run.',
        `  # setup: "ddev config --project-name=${project}-inflow-$INFLOW_RUN_ID-$INFLOW_BEAD && ddev start -y && ddev composer install"`,
        '  # teardown: "ddev delete --omit-snapshot -y"',
      ]
    : [
        d.setup ? `  setup: ${q(d.setup)}` : '  # setup: "./scripts/wt-setup.sh"',
        '  # teardown: "./scripts/wt-teardown.sh"',
      ];

  return [
    '# Written by inflow init. Review the gates before your first run, then run /inflow check.',
    'version: 1',
    '',
    'defaults:',
    '  model: sonnet',
    '  effort: medium',
    '  max_parallel: 1        # raise once a few runs have gone well',
    '  stage_timeout: 30m',
    '  max_visits: 5',
    '',
    '# Only used when a bead comes from a tracker ticket. A plan with no tickets never touches a tracker.',
    'tracker:',
    '  provider: auto         # auto | gitlab | github, from the origin remote',
    '  labels:                # these labels must exist in the tracker',
    '    in_progress: "inflow::in-progress"',
    '    done: "inflow::done"',
    '',
    'worktree:',
    '  # root: ~/worktrees/my-project   # default: <this folder>-worktrees next to it; ~ is your home folder',
    ...ddevLines,
    '',
    'branch_prefix: inflow',
    '',
    '# Shell commands run in the bead\'s worktree. Every gate must pass before a bead merges.',
    'gates:',
    ...gateLines,
    '',
    'start: implement',
    '',
    '# Planning happens in /inflow:plan; each bead already holds its scope, acceptance criteria and plan.',
    'stages:',
    '  implement:',
    '    # No model here on purpose: each bead names its own (haiku, sonnet or opus), and after two failed',
    '    # attempts the next one steps up a model. Setting model here pins every bead to it.',
    '    mission: |',
    '      Implement the bead in {{bead_file}}. Commit on {{branch}}.',
    '      If {{last_failure}} is set, fix what it describes first.',
    '    tools: [Read, Grep, Glob, Edit, Write, Bash]',
    '    max_visits: 6          # two attempts on each model, haiku to opus, before it escalates',
    '    next: verify',
    '',
    '  verify:',
    `    gates: [${gateList}]`,
    '    outcomes: { pass: review, fail: implement }',
    '    max_visits: 6',
    '',
    '  review:',
    '    mission: Review the diff on {{branch}} against {{bead_file}}.',
    '    model: opus',
    '    effort: high',
    '    tools: [Read, Grep, Glob, Bash]',
    '    max_visits: 6',
    '    outcomes: { approve: merge, changes: implement }',
    '',
    'merge:',
    '  on_gate_fail: implement',
    '',
    '# Optional: send each bead through no-mistakes and a GitHub pull request, and open one final pull request when the',
    '# run completes. Off unless enabled. Needs GitHub, gh signed in, and "no-mistakes init" run in this repository.',
    '# See "Pull requests" in the inflow README before turning it on.',
    '# pull_requests:',
    '#   enabled: true',
    '#   replaces: review         # the agent stage that no-mistakes stands in for (default: review, when there is one)',
    "#   ci_timeout: 30m          # how long to wait for CI on a pull request's current head",
    '',
  ].join('\n');
}

/** Write .claude/inflow.yaml from what the repository holds, gitignore the run folders, and validate. */
export function init(repo: string, opts: { force?: boolean } = {}): InitResult {
  const file = join(repo, CONFIG_PATH);
  const existed = existsSync(file);
  if (existed && !opts.force) {
    throw new InflowError('config_exists', `${file} already exists; pass --force to replace it`);
  }
  const d = detect(repo);
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(file, render(d));

  const gitignoreAdded: string[] = [];
  for (const dir of RUN_DIRS) if (!isIgnored(repo, join(dir, 'x'))) gitignoreAdded.push(dir);
  if (gitignoreAdded.length) {
    const gi = join(repo, '.gitignore');
    const before = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
    const sep = before === '' || before.endsWith('\n') ? '' : '\n';
    appendFileSync(gi, `${sep}${before ? '\n' : ''}# inflow run data\n${gitignoreAdded.join('\n')}\n`);
  }

  const v = loadConfig(repo);
  const warnings = [...v.warnings, ...d.warnings];
  if (!d.gates.length && !d.warnings.some((w) => w.path === 'gates.test')) warnings.push({ path: 'gates.test', message: 'no test command was found; the placeholder gate fails until you replace it' });
  if (d.ddev) warnings.push({ path: 'worktree.setup', message: 'DDEV project: decide whether gates need a per-worktree DDEV site (commented suggestion in the file)' });
  return {
    ok: v.errors.length === 0,
    file,
    overwritten: existed,
    gates: d.gates,
    placeholderGate: d.gates.length === 0,
    ddev: d.ddev !== null,
    setup: d.setup,
    gitignoreAdded,
    errors: v.errors,
    warnings,
  };
}

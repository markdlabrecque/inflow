import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PATH, loadConfig } from './config.ts';
import { InflowError } from './errors.ts';
import { isIgnored } from './git.ts';

/** A gate init found, and the file that suggested it. */
export interface DetectedGate {
  name: string;
  run: string;
  source: string;
}

export interface Detection {
  gates: DetectedGate[];
  ddev: { project: string | null } | null;
}

export interface InitResult {
  ok: boolean;
  file: string;
  overwritten: boolean;
  gates: DetectedGate[];
  placeholderGate: boolean;
  ddev: boolean;
  gitignoreAdded: string[];
  errors: { path: string; message: string }[];
  warnings: { path: string; message: string }[];
}

const RUN_DIRS = ['.claude/inflow-runs/', '.claude/worktrees/'];
export const PLACEHOLDER_GATE = `echo "Set a real test command in ${CONFIG_PATH}" >&2; exit 1`;

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const has = (repo: string, ...names: string[]) => names.find((n) => existsSync(join(repo, n))) ?? null;

function nodeRunner(repo: string): { test: string; run: (s: string) => string } {
  if (has(repo, 'pnpm-lock.yaml')) return { test: 'pnpm test', run: (s) => `pnpm run ${s}` };
  if (has(repo, 'yarn.lock')) return { test: 'yarn test', run: (s) => `yarn run ${s}` };
  if (has(repo, 'bun.lock', 'bun.lockb')) return { test: 'bun run test', run: (s) => `bun run ${s}` };
  return { test: 'npm test', run: (s) => `npm run ${s}` };
}

/** Look at the repository's build files and suggest gates. First match per gate name wins. */
export function detect(repo: string): Detection {
  const found = new Map<string, DetectedGate>();
  const add = (name: string, run: string, source: string) => {
    if (!found.has(name)) found.set(name, { name, run, source });
  };

  const pkg = readJson(join(repo, 'package.json'));
  const scripts: Record<string, unknown> = pkg?.scripts ?? {};
  if (pkg) {
    const n = nodeRunner(repo);
    const real = (s: string) => typeof scripts[s] === 'string' && !/no test specified/.test(scripts[s] as string);
    if (real('test')) add('test', n.test, 'package.json scripts.test');
    if (real('lint')) add('lint', n.run('lint'), 'package.json scripts.lint');
    if (real('typecheck')) add('typecheck', n.run('typecheck'), 'package.json scripts.typecheck');
  }

  const composer = readJson(join(repo, 'composer.json'));
  if (composer) {
    const cs: Record<string, unknown> = composer.scripts ?? {};
    if (cs.test) add('test', 'composer test', 'composer.json scripts.test');
    if (cs.lint) add('lint', 'composer lint', 'composer.json scripts.lint');
    else if (cs.phpcs) add('lint', 'composer phpcs', 'composer.json scripts.phpcs');
    if (cs.phpstan) add('analyse', 'composer phpstan', 'composer.json scripts.phpstan');
    else if (cs.analyse) add('analyse', 'composer analyse', 'composer.json scripts.analyse');
  }
  const phpunit = has(repo, 'phpunit.xml', 'phpunit.xml.dist');
  if (phpunit) add('test', 'vendor/bin/phpunit', phpunit);
  const phpcs = has(repo, 'phpcs.xml', 'phpcs.xml.dist', '.phpcs.xml', '.phpcs.xml.dist');
  if (phpcs) add('lint', 'vendor/bin/phpcs', phpcs);
  const phpstan = has(repo, 'phpstan.neon', 'phpstan.neon.dist', 'phpstan.dist.neon');
  if (phpstan) add('analyse', 'vendor/bin/phpstan analyse --no-progress', phpstan);

  if (has(repo, 'Cargo.toml')) {
    add('test', 'cargo test', 'Cargo.toml');
    add('lint', 'cargo clippy -- -D warnings', 'Cargo.toml');
  }
  if (has(repo, 'go.mod')) {
    add('test', 'go test ./...', 'go.mod');
    add('lint', 'go vet ./...', 'go.mod');
  }
  const pyproject = existsSync(join(repo, 'pyproject.toml')) ? readFileSync(join(repo, 'pyproject.toml'), 'utf8') : '';
  const pytest = has(repo, 'pytest.ini') ?? (/\[tool\.pytest/.test(pyproject) ? 'pyproject.toml' : null);
  if (pytest) add('test', 'pytest', pytest);
  if (/\[tool\.ruff/.test(pyproject) || has(repo, 'ruff.toml', '.ruff.toml')) add('lint', 'ruff check .', 'ruff config');

  const makefile = has(repo, 'Makefile', 'makefile');
  if (makefile && /^test:/m.test(readFileSync(join(repo, makefile), 'utf8'))) add('test', 'make test', makefile);

  let ddev: Detection['ddev'] = null;
  if (existsSync(join(repo, '.ddev', 'config.yaml'))) {
    const m = readFileSync(join(repo, '.ddev', 'config.yaml'), 'utf8').match(/^name:\s*["']?([A-Za-z0-9._-]+)/m);
    ddev = { project: m?.[1] ?? null };
  }

  return { gates: [...found.values()], ddev };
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
    : ['  # setup: "./scripts/wt-setup.sh"', '  # teardown: "./scripts/wt-teardown.sh"'];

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
    '  root: .claude/worktrees',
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
  const warnings = [...v.warnings];
  if (!d.gates.length) warnings.push({ path: 'gates.test', message: 'no test command was found; the placeholder gate fails until you replace it' });
  if (d.ddev) warnings.push({ path: 'worktree.setup', message: 'DDEV project: decide whether gates need a per-worktree DDEV site (commented suggestion in the file)' });
  return {
    ok: v.errors.length === 0,
    file,
    overwritten: existed,
    gates: d.gates,
    placeholderGate: d.gates.length === 0,
    ddev: d.ddev !== null,
    gitignoreAdded,
    errors: v.errors,
    warnings,
  };
}

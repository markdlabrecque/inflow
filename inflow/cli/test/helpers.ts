import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeData } from '../src/tracker/fake.ts';

// Isolate every git call in the tests from the person's own git config and hooks
// (a global post-commit hook must not log test commits).
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'init.defaultBranch',
  GIT_CONFIG_VALUE_1: 'main',
  GIT_AUTHOR_NAME: 'inflow test',
  GIT_AUTHOR_EMAIL: 'inflow@example.test',
  GIT_COMMITTER_NAME: 'inflow test',
  GIT_COMMITTER_EMAIL: 'inflow@example.test',
  INFLOW_RETRY_DELAY_MS: '0',
});

export const INFLOW_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'inflow.ts');

export function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const made: string[] = [];
process.on('exit', () => {
  if (process.env.INFLOW_KEEP_TMP === '1') return;
  // A repository's worktrees go in <repo>-worktrees next to it by default.
  for (const dir of made.flatMap((d) => [d, `${d}-worktrees`])) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Cleanup never fails a test run.
    }
  }
});

export function tmp(prefix = 'inflow-test-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export const INFLOW_YAML = `version: 1
defaults:
  max_parallel: 2
tracker:
  labels:
    in_progress: "inflow::in-progress"
    done: "inflow::done"
gates:
  test: "test ! -f FAIL"
  lint: "true"
start: implement
stages:
  implement:
    mission: Implement {{bead.id}} on {{branch}}.
    next: verify
  verify:
    gates: [test, lint]
    outcomes: { pass: review, fail: implement }
    max_visits: 3
  review:
    mission: Review {{branch}}.
    model: opus
    effort: high
    outcomes: { approve: merge, changes: implement }
merge:
  on_gate_fail: implement
`;

/** A repository on main with a workflow file, a gitignore for run data, and one commit. */
export function makeRepo(yaml = INFLOW_YAML): string {
  const repo = tmp('inflow-repo-');
  sh(repo, 'init', '-q', '-b', 'main');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'inflow.yaml'), yaml);
  writeFileSync(join(repo, '.gitignore'), '.claude/inflow-runs/\n.claude/worktrees/\n');
  writeFileSync(join(repo, 'shared.txt'), 'line 1\nline 2\nline 3\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'initial');
  return repo;
}

export function commitFile(cwd: string, file: string, content: string, message = `edit ${file}`): string {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), content);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', message);
  return sh(cwd, 'rev-parse', 'HEAD');
}

export function fakeTracker(data: Partial<FakeData> = {}): string {
  const file = join(tmp('inflow-tracker-'), 'tracker.json');
  const full: FakeData = {
    host: 'gitlab.example.test',
    project: 'group/app',
    labels: ['inflow::in-progress', 'inflow::done'],
    issues: {},
    ...data,
  };
  writeFileSync(file, JSON.stringify(full, null, 2));
  return file;
}

/** The bead.json make writes when a bead starts; merge reads its title for the merge message. */
export function writeBeadJson(repo: string, runId: string, bead: string, title = `Bead ${bead}`) {
  const dir = join(repo, '.claude', 'inflow-runs', runId, bead);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bead.json'), JSON.stringify({ id: bead, title, ticketUrl: `https://example.test/${bead}` }));
}

export function runInflow(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const r = spawnSync(process.execPath, [INFLOW_BIN, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: 'utf8',
  });
  let json: any = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    // Usage text, not JSON.
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

export type GhStandIn = {
  /** `gh auth status` succeeds. Default true. */
  signedIn?: boolean;
  /** The default branch repos/{project} reports. Default main. */
  defaultBranch?: string;
  /** permissions.push on repos/{project}. Default true. */
  canPush?: boolean;
  /** The answer for branches/{branch}; null answers 404. Default { protected: false }. */
  branch?: { protected: boolean } | null;
  /** The answer for rules/branches/{branch}; null makes the call fail. Default []. */
  rules?: { type: string }[] | null;
};

/**
 * A folder holding a stand-in `gh` for tests: it answers the read calls inflow makes from canned data,
 * logs every call to calls.log in the folder, and refuses any write. Put the folder first on PATH.
 */
export function standInGh(opts: GhStandIn = {}): string {
  const dir = tmp('inflow-gh-');
  const repo = { default_branch: opts.defaultBranch ?? 'main', permissions: { push: opts.canPush ?? true } };
  const branch = opts.branch === undefined ? { protected: false } : opts.branch;
  const rules = opts.rules === undefined ? [] : opts.rules;
  const data = join(dir, 'data');
  mkdirSync(data);
  writeFileSync(join(data, 'repo.json'), JSON.stringify(repo));
  if (branch) writeFileSync(join(data, 'branch.json'), JSON.stringify(branch));
  if (rules) writeFileSync(join(data, 'rules.json'), JSON.stringify(rules));
  const script = `#!/bin/sh
echo "$*" >> "${dir}/calls.log"
case "$1 $2" in
  "auth status") ${opts.signedIn === false ? 'echo "not logged in" >&2; exit 1' : 'exit 0'} ;;
esac
if [ "$1" = api ]; then
  for a in "$@"; do
    case "$a" in -X|--method) echo "gh stand-in refuses writes" >&2; exit 1 ;; esac
  done
  for a in "$@"; do path="$a"; done
  case "$path" in
    repos/*/rules/branches/*) f="${data}/rules.json"; [ -f "$f" ] || { echo "HTTP 500" >&2; exit 1; }; cat "$f" ;;
    repos/*/branches/*) f="${data}/branch.json"; [ -f "$f" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }; cat "$f" ;;
    repos/*/*) cat "${data}/repo.json" ;;
    *) echo "unexpected $path" >&2; exit 1 ;;
  esac
  exit 0
fi
echo "gh stand-in: unexpected $*" >&2
exit 1
`;
  writeFileSync(join(dir, 'gh'), script, { mode: 0o755 });
  return dir;
}

/**
 * A folder holding a stand-in `no-mistakes`. `axi` exits with axiExit (default 0). Every call is logged to
 * calls.log in the folder. Put the folder first on PATH.
 */
export function standInNoMistakes(opts: { axiExit?: number } = {}): string {
  const dir = tmp('inflow-nm-');
  const script = `#!/bin/sh
echo "$*" >> "${dir}/calls.log"
if [ "$1" = axi ]; then exit ${opts.axiExit ?? 0}; fi
exit 0
`;
  writeFileSync(join(dir, 'no-mistakes'), script, { mode: 0o755 });
  return dir;
}

/** Run fn with the folders put first on PATH, then restore it. */
export function withPath<T>(dirs: string[], fn: () => T): T {
  const before = process.env.PATH;
  process.env.PATH = [...dirs, before ?? ''].join(':');
  try {
    return fn();
  } finally {
    process.env.PATH = before;
  }
}

/**
 * A repository with a bare repository as its origin. The origin URL is git@github.com:owner/app.git, so inflow
 * sees a GitHub remote; core.sshCommand is a stand-in that runs the requested git command on the bare repository.
 */
export function makeRepoWithOrigin(): { repo: string; bare: string } {
  const repo = makeRepo();
  const bare = tmp('inflow-origin-');
  sh(bare, 'init', '-q', '--bare', '-b', 'main');
  const script = join(tmp('inflow-ssh-'), 'ssh');
  writeFileSync(script, `#!/bin/sh\nfor a; do cmd="$a"; done\ncmd=$(printf '%s' "$cmd" | sed "s#'owner/app.git'#'${bare}'#")\neval "$cmd"\n`, { mode: 0o755 });
  sh(repo, 'config', 'core.sshCommand', script);
  sh(repo, 'remote', 'add', 'origin', 'git@github.com:owner/app.git');
  return { repo, bare };
}

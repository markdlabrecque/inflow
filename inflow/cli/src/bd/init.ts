// Creates the repository's beads database without letting bd init touch the repository: bd init
// commits its files, edits .gitignore, installs hooks and writes agent files. inflow runs it in an
// empty temporary folder instead, moves .beads/ into the main worktree and keeps it out of git
// through .git/info/exclude, which is local and never committed.
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InflowError } from '../errors.ts';
import { exec } from '../exec.ts';
import { git } from '../git.ts';
import { bdPath, dataDirFromEnv } from './install.ts';
import { bdEnv, dbState, describeForeign, mainWorktree } from './run.ts';

const EXCLUDES = ['.beads/', '.beads.gate.lock'];

/** Add inflow's beads paths to .git/info/exclude, once. */
export function excludeBeads(root: string): string[] {
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const file = join(common, 'info', 'exclude');
  mkdirSync(join(common, 'info'), { recursive: true });
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = before.split(/\r?\n/);
  const missing = EXCLUDES.filter((p) => !lines.includes(p));
  if (missing.length) {
    const sep = before === '' || before.endsWith('\n') ? '' : '\n';
    appendFileSync(file, `${sep}# inflow: beads stay local\n${missing.join('\n')}\n`);
  }
  return missing;
}

/** A prefix for bead ids, from the repository folder name. */
export function prefixFor(root: string): string {
  const base = root.split('/').pop() ?? 'inflow';
  const p = base.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  return p || 'inflow';
}

export type InitBeadsResult = { status: 'created' | 'present'; beads: string; excludeAdded: string[] };

/** Make sure the repository has a beads database inflow may use, creating it if there is none. */
export function initBeads(repo: string, opts: { dataDir?: string } = {}): InitBeadsResult {
  const dataDir = opts.dataDir ?? dataDirFromEnv();
  const root = mainWorktree(repo);
  const state = dbState(root);
  if (state.kind === 'foreign') throw new InflowError('beads_foreign', describeForeign(state));
  if (state.kind === 'ok') return { status: 'present', beads: state.beads, excludeAdded: excludeBeads(root) };
  if (existsSync(state.beads)) {
    throw new InflowError('beads_partial', `${state.beads} exists but holds no beads database. Move it aside and try again.`);
  }
  const bin = bdPath(dataDir);
  if (!existsSync(bin)) throw new InflowError('bd_missing', 'inflow\'s copy of bd is not installed yet. Run inflow bd ensure.');
  // Exclude first, so .beads/ never shows as untracked, even for a moment.
  const excludeAdded = excludeBeads(root);
  const stage = mkdtempSync(join(tmpdir(), 'inflow-bdinit-'));
  try {
    const env = bdEnv(dataDir, join(stage, '.beads'));
    delete env.BEADS_DIR; // init creates it here
    env.BD_GITIGNORE_MANAGE = 'false';
    env.BD_HOOKS_MANAGE = 'false';
    env.BD_NO_GIT_OPS = 'true';
    const r = exec(bin, ['init', '-p', prefixFor(root), '--skip-agents', '--skip-hooks', '--non-interactive', '--quiet'], { cwd: stage, env });
    if (r.code !== 0) throw new InflowError('bd_init_failed', `bd init failed: ${(r.stderr || r.stdout).trim().slice(0, 800)}`);
    if (!existsSync(join(stage, '.beads'))) throw new InflowError('bd_init_failed', 'bd init made no .beads folder');
    try {
      renameSync(join(stage, '.beads'), state.beads);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      cpSync(join(stage, '.beads'), state.beads, { recursive: true });
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { status: 'created', beads: state.beads, excludeAdded };
}

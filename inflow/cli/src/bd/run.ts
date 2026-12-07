// Runs inflow's own copy of bd against the repository's beads database, so bd writes nothing to the
// home folder or git config: Dolt's global config goes in the plugin data folder, beads.role comes
// from GIT_CONFIG_* variables, metrics are off and nothing prompts.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { InflowError } from '../errors.ts';
import { exec, type ExecResult } from '../exec.ts';
import { git } from '../git.ts';
import { bdPath, dataDirFromEnv, quietEnv } from './install.ts';
import { BD_VERSION } from './pins.ts';

/** The main worktree of the repository holding `dir`: where the beads database lives. */
export function mainWorktree(dir: string): string {
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.endsWith('/.git')) return dirname(common);
  throw new InflowError('bare_repo', `${dir} belongs to a bare repository (${common}); inflow needs a main worktree for its beads database`);
}

export const beadsDir = (repo: string) => join(mainWorktree(repo), '.beads');

/** Environment for every bd call: the caller's own, with the additions above. */
export function bdEnv(dataDir: string, beads: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = quietEnv(dataDir, base);
  const n = Number(env.GIT_CONFIG_COUNT ?? '0') || 0;
  env.GIT_CONFIG_COUNT = String(n + 1);
  env[`GIT_CONFIG_KEY_${n}`] = 'beads.role';
  env[`GIT_CONFIG_VALUE_${n}`] = 'maintainer';
  env.BEADS_DIR = beads;
  env.BD_NO_DEP_TYPE_WARNING = '1';
  // Every inflow write is made as one actor, the one that holds the claims, so a run can release its own
  // claim (a dropped bead) without --force. bd refuses to reassign a claim another actor holds.
  env.BEADS_ACTOR = 'inflow';
  env.BD_ACTOR = 'inflow';
  delete env.BD_LAST_TOUCHED_FALLBACK;
  return env;
}

export type BdRunner = {
  /** The repository's main worktree. */
  root: string;
  beads: string;
  bin: string;
  raw(args: string[], opts?: { input?: string; cwd?: string }): ExecResult;
  /** Run and parse --json output. Throws bd_failed on a non-zero exit. */
  json<T = any>(args: string[], opts?: { input?: string }): T;
};

export function bdRunner(repo: string, opts: { dataDir?: string } = {}): BdRunner {
  const dataDir = opts.dataDir ?? dataDirFromEnv();
  const bin = bdPath(dataDir);
  if (!existsSync(bin)) throw new InflowError('bd_missing', `inflow's copy of bd ${BD_VERSION} is not installed yet. Run inflow bd ensure.`);
  const root = mainWorktree(repo);
  const beads = join(root, '.beads');
  const env = bdEnv(dataDir, beads);
  const raw = (args: string[], o: { input?: string; cwd?: string } = {}) => exec(bin, args, { cwd: o.cwd ?? root, env, input: o.input });
  return {
    root,
    beads,
    bin,
    raw,
    json(args, o = {}) {
      const r = raw([...args, '--json'], o);
      if (r.code !== 0) throw new InflowError('bd_failed', `bd ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim().slice(0, 1000)}`);
      try {
        return JSON.parse(r.stdout);
      } catch {
        throw new InflowError('bd_failed', `bd ${args.join(' ')} printed something other than JSON: ${r.stdout.slice(0, 300)}`);
      }
    },
  };
}

export type DbState =
  | { kind: 'missing'; beads: string }
  | { kind: 'ok'; beads: string; version: string }
  /** Made or last opened by another bd: inflow must not read or write it. */
  | { kind: 'foreign'; beads: string; version: string | null };

/** Whether the repository has a beads database inflow may use. Reads files only; never runs bd. */
export function dbState(repo: string): DbState {
  const beads = beadsDir(repo);
  const hasDb = existsSync(join(beads, 'embeddeddolt')) || existsSync(join(beads, 'dolt'));
  if (!existsSync(join(beads, 'metadata.json')) && !hasDb) return { kind: 'missing', beads };
  let version: string | null = null;
  try {
    version = readFileSync(join(beads, '.local_version'), 'utf8').trim() || null;
  } catch {
    // No record of which bd opened it.
  }
  let embedded = false;
  try {
    embedded = JSON.parse(readFileSync(join(beads, 'metadata.json'), 'utf8')).dolt_mode === 'embedded';
  } catch {
    // Unreadable metadata.
  }
  if (version !== BD_VERSION || !embedded) return { kind: 'foreign', beads, version };
  return { kind: 'ok', beads, version };
}

export function describeForeign(s: Extract<DbState, { kind: 'foreign' }>): string {
  return (
    `${s.beads} holds a beads database that ${s.version ? `bd ${s.version}` : 'another bd, or a server-mode setup,'} made or last opened. ` +
    `inflow runs bd ${BD_VERSION} and stops here rather than migrate or write to it. ` +
    `Back it up, then either open it with bd ${BD_VERSION} yourself, or move it aside so inflow can make a new one.`
  );
}

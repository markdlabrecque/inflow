// The `inflow bd ...` commands: install the pinned bd, report on it, and pass read-only calls through.
import { InflowError } from '../errors.ts';
import { assetFor, bdPath, bdWorks, dataDirFromEnv, ensureBd, lastError, platformKey } from './install.ts';
import { BD_VERSION } from './pins.ts';
import { bdRunner, dbState, describeForeign } from './run.ts';

/** bd subcommands that only read. The plan skill may run these through inflow; nothing else. */
const READ_ONLY: Record<string, true | string[]> = {
  list: true,
  show: true,
  ready: true,
  blocked: true,
  children: true,
  count: true,
  search: true,
  where: true,
  info: true,
  version: true,
  graph: true,
  dep: ['list', 'tree', 'cycles'],
  epic: ['status'],
};

export function checkReadOnly(args: string[]): void {
  const [cmd, sub] = args;
  const rule = cmd ? READ_ONLY[cmd] : undefined;
  const ok = rule === true || (Array.isArray(rule) && !!sub && rule.includes(sub));
  if (!ok) {
    throw new InflowError(
      'bd_write_refused',
      `inflow bd only passes read-only commands (${Object.keys(READ_ONLY).join(', ')}). Plans are written with inflow plan write; runs change beads themselves.`,
    );
  }
  if (args.includes('--claim')) throw new InflowError('bd_write_refused', '--claim writes; inflow bd only reads');
}

export async function bdEnsure(): Promise<unknown> {
  const dataDir = dataDirFromEnv();
  const r = await ensureBd({ dataDir });
  return { ok: true, ...r };
}

export function bdStatus(repo: string | null): unknown {
  const dataDir = dataDirFromEnv();
  const path = bdPath(dataDir);
  let supported = true;
  let platformMessage: string | null = null;
  try {
    assetFor();
  } catch (e) {
    supported = false;
    platformMessage = (e as Error).message;
  }
  const installed = bdWorks(path);
  const out: Record<string, unknown> = {
    ok: true,
    version: BD_VERSION,
    platform: platformKey(),
    supported,
    platformMessage,
    installed,
    path,
    lastError: installed ? null : lastError(dataDir),
  };
  if (repo) {
    const db = dbState(repo);
    out.database = db;
    if (db.kind === 'foreign') out.databaseMessage = describeForeign(db);
  }
  return out;
}

/** Run a read-only bd command against the repository's database and return its output as is. */
export function bdPassthrough(repo: string, args: string[]): { code: number; stdout: string; stderr: string } {
  checkReadOnly(args);
  const db = dbState(repo);
  if (db.kind === 'foreign') throw new InflowError('beads_foreign', describeForeign(db));
  if (db.kind === 'missing') throw new InflowError('beads_missing', 'this repository has no beads database yet; /inflow:plan creates it');
  return bdRunner(repo).raw(args);
}

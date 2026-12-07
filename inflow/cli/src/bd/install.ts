// Installs the pinned bd into the plugin's data folder: download the official release archive for this
// OS and architecture, check its SHA-256 against the pin, extract only `bd`, and move it into place.
// No shell, no system-wide install, no PATH changes. Concurrent callers download once.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { InflowError } from '../errors.ts';
import { exec } from '../exec.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
import { BD_ASSETS, BD_RELEASE_URL, BD_VERSION, type BdAsset } from './pins.ts';

export type InstallOptions = {
  dataDir: string;
  version?: string;
  /** The archive for this host; tests pass their own. */
  asset?: BdAsset;
  baseUrl?: string;
  /** How long a second caller waits for another's download. */
  lockWaitMs?: number;
  /** A lock older than this is taken to be left by a crashed caller. */
  staleLockMs?: number;
  fetchTimeoutMs?: number;
};

export type InstallResult = { status: 'present' | 'installed' | 'waited'; path: string; version: string };

export function platformKey(platform = process.platform, arch = process.arch): string {
  return `${platform}-${arch}`;
}

/** The pinned archive for this host, or a clear refusal for any other platform. */
export function assetFor(platform = process.platform, arch = process.arch): BdAsset {
  const a = BD_ASSETS[platformKey(platform, arch)];
  if (!a) {
    throw new InflowError(
      'bd_unsupported_platform',
      `inflow runs on macOS and Linux, x64 and arm64. ${platform} ${arch} is not supported, so bd can't be installed.`,
    );
  }
  return a;
}

export function dataDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const d = env.CLAUDE_PLUGIN_DATA;
  if (!d) {
    throw new InflowError('no_data_dir', 'CLAUDE_PLUGIN_DATA is not set, so inflow does not know where its copy of bd lives');
  }
  return d;
}

export const bdDir = (dataDir: string, version = BD_VERSION) => join(dataDir, 'bd', version);
export const bdPath = (dataDir: string, version = BD_VERSION) => join(bdDir(dataDir, version), 'bd');
const lockDir = (dataDir: string, version: string) => join(dataDir, 'bd', `${version}.lock`);
const errorFile = (dataDir: string, version: string) => join(dataDir, 'bd', `${version}.last-error.json`);

/**
 * The variables every bd call needs so bd writes nothing to the home folder: with metrics on, bd writes
 * ~/.config/bd/config.yaml and ~/.beads/eventsData, and Dolt writes ~/.dolt unless DOLT_ROOT_PATH moves it.
 */
export function quietEnv(dataDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    DOLT_ROOT_PATH: join(dataDir, 'dolt-root'),
    BD_NON_INTERACTIVE: '1',
    BD_DISABLE_METRICS: '1',
    DO_NOT_TRACK: '1',
  };
}

/** The data folder a bd path from bdPath belongs to. */
const dataDirOf = (path: string) => join(path, '..', '..', '..');

/** Whether the installed copy is there and answers with the pinned version. */
export function bdWorks(path: string, version = BD_VERSION): boolean {
  if (!existsSync(path)) return false;
  try {
    const r = exec(path, ['version'], { env: quietEnv(dataDirOf(path)) });
    return r.code === 0 && r.stdout.includes(`bd version ${version}`);
  } catch {
    return false;
  }
}

export function lastError(dataDir: string, version = BD_VERSION): { at: string; message: string } | null {
  try {
    return JSON.parse(readFileSync(errorFile(dataDir, version), 'utf8'));
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Take the install lock, or null when a live caller holds it. Clears a lock left by a dead or stuck caller. */
function takeLock(dir: string, staleMs: number): boolean {
  try {
    mkdirSync(dir);
    writeFileSync(join(dir, 'owner'), `${process.pid}\n`);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  let pid = 0;
  try {
    pid = Number(readFileSync(join(dir, 'owner'), 'utf8').trim());
  } catch {
    // Written a moment after the directory; treat as live unless old.
  }
  let age = 0;
  try {
    age = Date.now() - statSync(dir).mtimeMs;
  } catch {
    return takeLock(dir, staleMs); // Released between the two calls.
  }
  const dead = pid > 0 && !pidAlive(pid);
  if (dead || age > staleMs) {
    rmSync(dir, { recursive: true, force: true });
    return takeLock(dir, staleMs);
  }
  return false;
}

/** Make sure the pinned bd is installed, downloading it if it isn't. Throws with a clear message on failure. */
export async function ensureBd(opts: InstallOptions): Promise<InstallResult> {
  const version = opts.version ?? BD_VERSION;
  const asset = opts.asset ?? assetFor();
  const path = bdPath(opts.dataDir, version);
  if (bdWorks(path, version)) return { status: 'present', path, version };

  mkdirSync(join(opts.dataDir, 'bd'), { recursive: true });
  const lock = lockDir(opts.dataDir, version);
  const staleMs = opts.staleLockMs ?? 20 * 60_000;
  const waitUntil = Date.now() + (opts.lockWaitMs ?? 15 * 60_000);
  let waited = false;
  while (!takeLock(lock, staleMs)) {
    waited = true;
    if (Date.now() > waitUntil) {
      throw new InflowError('bd_install_busy', `another session is still downloading bd ${version}; try again in a minute`);
    }
    await sleep(250);
  }
  try {
    // Another caller may have finished while this one waited for the lock.
    if (bdWorks(path, version)) return { status: waited ? 'waited' : 'present', path, version };
    const baseUrl = opts.baseUrl ?? (version === BD_VERSION ? BD_RELEASE_URL : `https://github.com/gastownhall/beads/releases/download/v${version}`);
    await download(opts.dataDir, version, asset, baseUrl, opts.fetchTimeoutMs ?? 10 * 60_000);
    if (!bdWorks(path, version)) throw new InflowError('bd_install_failed', `the installed bd at ${path} does not report version ${version}`);
    rmSync(errorFile(opts.dataDir, version), { force: true });
    return { status: 'installed', path, version };
  } catch (e) {
    const message = (e as Error).message;
    try {
      writeFileSync(errorFile(opts.dataDir, version), JSON.stringify({ at: new Date().toISOString(), message }, null, 2) + '\n');
    } catch {
      // Nothing more to record.
    }
    if (e instanceof InflowError) throw e;
    throw new InflowError('bd_install_failed', `could not install bd ${version}: ${message}`);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

async function download(dataDir: string, version: string, asset: BdAsset, baseUrl: string, timeoutMs: number): Promise<void> {
  const work = join(dataDir, 'bd', `${version}.tmp-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, 'x'), { recursive: true });
  try {
    const url = `${baseUrl}/${asset.name}`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    } catch (e) {
      throw new InflowError('bd_download_failed', `could not download ${url}: ${(e as Error).cause ?? (e as Error).message}. Check the network; inflow tries again next time.`);
    }
    if (!res.ok || !res.body) throw new InflowError('bd_download_failed', `downloading ${url} answered ${res.status}`);
    const archive = join(work, asset.name);
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(
      Readable.fromWeb(res.body as never),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          hash.update(chunk);
          size += chunk.length;
          yield chunk;
        }
      },
      createWriteStream(archive),
    );
    const sha = hash.digest('hex');
    if (sha !== asset.sha256 || size !== asset.size) {
      throw new InflowError(
        'bd_checksum_mismatch',
        `${asset.name} did not match its pinned checksum (got ${sha}, ${size} bytes; expected ${asset.sha256}, ${asset.size} bytes). Nothing was installed.`,
      );
    }
    const t = exec('tar', ['-xzf', archive, '-C', join(work, 'x'), 'bd']);
    if (t.code !== 0) throw new InflowError('bd_install_failed', `could not extract bd from ${asset.name}: ${t.stderr.trim()}`);
    const extracted = join(work, 'x', 'bd');
    if (!existsSync(extracted)) throw new InflowError('bd_install_failed', `${asset.name} holds no bd binary`);
    chmodSync(extracted, 0o755);
    mkdirSync(bdDir(dataDir, version), { recursive: true });
    renameSync(extracted, bdPath(dataDir, version));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export { BD_VERSION, BD_RELEASE_URL };

// One "pr drive" per bead. A call left over from a stopped bead or an ended session could still start a no-mistakes run.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { InflowError } from '../errors.ts';
import { exec, sleepSync } from '../exec.ts';
import { beadDir } from '../paths.ts';

/** Starting a no-mistakes run can take 5 minutes, and a drive stops only after that. */
const STOP_MS = 6 * 60_000;

const pidFile = (repo: string, runId: string, bead: string) => join(beadDir(repo, runId, bead), 'drive.pid');

/** Whether the process is a "pr drive" of this bead: after a restart the number can belong to anything. */
function isDrive(pid: number, runId: string, bead: string): boolean {
  let words: string[];
  try {
    words = exec('ps', ['-ww', '-p', String(pid), '-o', 'command=']).stdout.trim().split(/\s+/);
  } catch {
    return false;
  }
  return words.some((w, i) => w === 'pr' && words[i + 1] === 'drive') && words.includes(runId) && words.includes(bead);
}

/** Stop the bead's "pr drive" in another process, if one runs, and wait until it has ended. */
export function stopDrive(repo: string, runId: string, bead: string): void {
  const file = pidFile(repo, runId, bead);
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, 'utf8'));
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !isDrive(pid, runId, bead)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return; // Already gone.
  }
  for (const until = Date.now() + STOP_MS; isDrive(pid, runId, bead); sleepSync(100)) {
    if (Date.now() > until) throw new InflowError('drive_running', `the earlier "inflow pr drive" for ${bead} (process ${pid}) did not stop`);
  }
}

/**
 * Make this process the bead's only "pr drive". On SIGTERM it prints { status: "stopped" } and exits. Node runs the
 * handler only between blocking calls, so it never leaves a "no-mistakes axi run" behind halfway.
 */
export async function asOnlyDrive<T>(repo: string, runId: string, bead: string, run: () => Promise<T>): Promise<T> {
  stopDrive(repo, runId, bead);
  const file = pidFile(repo, runId, bead);
  mkdirSync(beadDir(repo, runId, bead), { recursive: true });
  const stop = () => {
    writeSync(1, `${JSON.stringify({ ok: true, status: 'stopped' })}\n`);
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  writeFileSync(file, String(process.pid));
  try {
    return await run();
  } finally {
    process.off('SIGTERM', stop);
    rmSync(file, { force: true });
  }
}

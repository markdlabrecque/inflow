import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { InflowError } from './errors.ts';

export type ExecResult = { code: number; stdout: string; stderr: string };

/** Run a program and capture its output. Never goes through a shell. */
export function exec(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {},
): ExecResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    input: opts.input,
    timeout: opts.timeoutMs,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new InflowError('missing_command', `${cmd} is not installed or not on PATH`);
    }
    throw new InflowError('exec_failed', `${cmd}: ${r.error.message}`);
  }
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

export type ShellResult = { code: number; timedOut: boolean; durationMs: number };

/**
 * Run a shell command from the workflow file, with stdout and stderr going to a log file.
 * The command runs in its own process group so a timeout kills everything it started.
 */
export function runShell(
  command: string,
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; logPath: string },
): Promise<ShellResult> {
  const started = Date.now();
  const fd = openSync(opts.logPath, 'w');
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', fd, fd],
      detached: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), 5000);
    }, opts.timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      closeSync(fd);
    };
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      finish();
      reject(new InflowError('exec_failed', `could not run "${command}": ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      finish();
      resolve({ code: timedOut ? 124 : (code ?? 1), timedOut, durationMs: Date.now() - started });
    });
  });
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** Block the thread. Used only for retry backoff in the CLI. */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

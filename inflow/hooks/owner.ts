// Which session a run belongs to. owner.json in the run folder names the Claude Code process that started or last
// resumed the run; while that process lives, every other session leaves the run alone.
import type { EngineInterface as Engine } from 'claude-code';
import { bump } from './board-state.ts';
import { runDir } from './core/prompt.ts';
import { repoRoot } from './core/root.ts';
import type { RunState } from './core/state.ts';
import { activeRunId, loadRun, rt, statusLine } from './runtime.ts';

type Owner = { pid: number; sessionId: string | null; at: number };
/** version: what owner.json stood at when it was judged; 0 when there is none. */
type Judged = { state: 'mine' | 'other' | 'none'; pid: number | null; version: number | undefined };

/** How much later than owner.json a process may seem to have started, for clocks that were set meanwhile. */
const SLACK_MS = 60_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ownerFile = (s: RunState) => `${runDir(s)}/owner.json`;

async function ownPid($: Engine): Promise<{ pid: number; sessionId: string | null }> {
  const env = await $.process.hookEnv();
  const pid = Number(env.CLAUDE_PID);
  if (!pid) throw new Error("this session's process number is not known");
  return { pid, sessionId: env.CLAUDE_CODE_SESSION_ID ?? null };
}

/** When the process started, or null when ps can't say (no such process, or no usable ps). */
async function startedAt($: Engine, pid: number): Promise<number | null> {
  try {
    const r = await $.process.run(['ps', '-o', 'lstart=', '-p', String(pid)], { cwd: '/', env: { LC_ALL: 'C', TZ: 'UTC' }, timeoutMs: 10_000 });
    // "Tue Dec  8 16:08:13 2026"
    const d = /^\w+ (\w+) +(\d+) (\d+):(\d+):(\d+) (\d+)$/.exec(r.stdout.trim());
    if (r.exitCode !== 0 || !d) return null;
    return Date.UTC(Number(d[6]), MONTHS.indexOf(d[1]!), Number(d[2]), Number(d[3]), Number(d[4]), Number(d[5]));
  } catch {
    return null;
  }
}

/** Whether the process that wrote owner.json still runs. One that started later only has its number. */
async function isLive($: Engine, o: Owner): Promise<boolean> {
  const started = await startedAt($, o.pid);
  if (started !== null) return started <= o.at + SLACK_MS;
  // Dead, or no ps here (small containers): the shell's own kill still tells whether the process exists.
  try {
    return (await $.process.run(['/bin/sh', '-c', `kill -0 ${o.pid}`], { cwd: '/', timeoutMs: 10_000 })).exitCode === 0;
  } catch {
    return false;
  }
}

async function ownerState($: Engine, s: RunState): Promise<Judged> {
  const file = ownerFile(s);
  if (!(await $.fs.exists(file))) return { state: 'none', pid: null, version: 0 };
  // Before the read, so a claim made after it makes ours miss.
  const { version } = await $.fs.stat(file);
  let o: Owner | null = null;
  try {
    o = JSON.parse(await $.fs.read(file)) as Owner;
  } catch {
    // Cut short while it was written.
  }
  if (!Number.isInteger(o?.pid) || o!.pid <= 0 || !(await isLive($, o!))) return { state: 'none', pid: null, version };
  const me = await ownPid($).catch(() => null);
  return { state: me?.pid === o!.pid ? 'mine' : 'other', pid: o!.pid, version };
}

/** Make this session the run's owner. Another live owner is left in place, and so is one that claimed it first. */
export async function claim($: Engine, s: RunState): Promise<Judged> {
  const was = await ownerState($, s);
  if (was.state !== 'none') return was;
  const me = await ownPid($);
  const text = JSON.stringify({ ...me, at: await $.clock.now() } satisfies Owner) + '\n';
  // Without a version (a host that gives none) there is nothing to condition on.
  if (was.version === undefined) await $.fs.write(ownerFile(s), text);
  else if (!(await $.fs.write(ownerFile(s), text, { ifVersion: was.version })).isSet) return { ...was, state: 'other' };
  return { state: 'mine', pid: me.pid, version: undefined };
}

const watch = (s: RunState, pid: number | null) => {
  rt.state = null;
  rt.owned = false;
  rt.watched = { runId: s.runId, root: s.integration.root, branch: s.integration.branch, pid };
};

/** The reply to a command or tool when the run is live in another session, or ''. */
export function liveElsewhere(): string {
  const w = rt.watched;
  if (!w) return '';
  return `Run ${w.runId} into ${w.branch} is live in another session${w.pid ? ` (process ${w.pid})` : ''}. Use that session, or close it and run /inflow resume here. Nothing was changed.`;
}

async function lookNow($: Engine): Promise<void> {
  const s = rt.state;
  if (s && rt.owned && s.status !== 'complete') return;
  const known = rt.watched?.root ?? (s && !rt.owned ? s.integration.root : null);
  const root = known && (await activeRunId($, known)) ? known : await repoRoot($);
  const runId = await activeRunId($, root);
  // A run that finished here stays, until another one starts.
  if (s && rt.owned && (!runId || runId === s.runId)) return;
  const found = runId ? await loadRun($, root, runId) : null;
  if (!found || found.status === 'complete') {
    rt.watched = null;
    if (!rt.owned) rt.state = null;
    return;
  }
  const owner = await ownerState($, found);
  if (owner.state === 'other') return watch(found, owner.pid);
  found.status = 'paused';
  rt.watched = null;
  rt.state = found;
  rt.owned = owner.state === 'mine';
}

async function takeNow($: Engine): Promise<string> {
  await lookNow($);
  const s = rt.state;
  if (rt.watched || !s || s.status === 'complete') return liveElsewhere();
  const owner = await claim($, s);
  if (owner.state === 'other') {
    watch(s, owner.pid);
    return liveElsewhere();
  }
  if (!rt.owned) {
    // Another session may have moved the run on since this one read it.
    const found = await loadRun($, s.integration.root, s.runId);
    if (found && found.status !== 'complete') found.status = 'paused';
    rt.state = found;
    rt.owned = true;
  }
  return '';
}

// One at a time: two commands must not each load the run and replace the other's.
let chain: Promise<unknown> = Promise.resolve();
function serial<T>($: Engine, fn: () => Promise<T>): Promise<T> {
  const work = chain.then(async () => {
    const before = rt.state;
    const value = await fn();
    if (rt.state !== before) {
      // The board and the status line show what was found.
      await bump($);
      $.ui.status(rt.state && rt.state.status !== 'complete' ? statusLine(rt.state) : undefined);
    }
    return value;
  });
  chain = work.catch(() => undefined);
  return work;
}

/**
 * Find the checkout's active run, unless this session owns one. Live in another session: rt.watched. Otherwise
 * rt.state, paused and in memory only. Writes nothing.
 */
export function look($: Engine): Promise<void> {
  return serial($, () => lookNow($));
}

/** Before a command changes the run: own it, with the state from disk. Returns the refusal, or '' to go on. */
export function take($: Engine): Promise<string> {
  return serial($, () => takeNow($));
}

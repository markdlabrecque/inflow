// The engine side of a run: calling inflow, spawning agents, saving state, notices.
// Module variables here start over on a reload; state.json is the record that survives.
import type { EngineInterface as Engine, Timer } from 'claude-code';
import type { Config } from '../cli/src/config-types.ts';
import * as m from './core/machine.ts';
import { bump, closeBoard } from './board-state.ts';
import { blockReason, completeText, escalationText, haltedText, personLines, type FinishOutcome } from './core/summary.ts';
import { agentPrompt, agentTypeName, AGENT_SYSTEM_PROMPT, handoffDir, reportReminder, runDir, worktree } from './core/prompt.ts';
import type { Group } from './core/groups.ts';
import { isOver, type RunState, type Ticket, type TicketStatus } from './core/state.ts';

export type InflowOut = { code: number; out: any };

export const rt: {
  state: RunState | null;
  /** This session owns the run in `state` (owner.ts). Without it the run is only shown: nothing changes or saves it. */
  owned?: boolean;
  /** The checkout's run, when it is live in another session; `state` is then null. */
  watched?: { runId: string; root: string; branch: string; pid: number | null } | null;
  nodeBin: string | null;
  reportTool: string | null;
  agentTypes: Record<string, string>;
  timers: Record<string, Timer>;
  chain: Promise<unknown>;
  /** Steps whose work is running in this session now. A resume leaves them alone. */
  busy: Set<object>;
  /** Why the last save failed; null once a save works again. */
  saveError?: string | null;
  /** The message about a save failure, while the person has not got it yet. */
  saveNotice?: string | null;
  /** Bead writes, one at a time. */
  beadChain: Promise<unknown>;
  /** The plugin environment for CLI calls; undefined until first asked. */
  env?: Record<string, string> | null;
  /** A previewed run: the make preflight it came from, waiting for Start. */
  pending: { root: string; epic: string | null; preflight: any } | null;
  /** Kept-worktree cleanup calls, one at a time. Holds only CLI calls, never the state queue. */
  cliChain?: Promise<unknown>;
  /** An approved plan shown on the board, nothing started. */
  planned: { epic: string; title: string; branch: string | null; beads: { id: string; title: string; group: Group }[] } | null;
} = { state: null, nodeBin: null, reportTool: null, agentTypes: {}, timers: {}, chain: Promise.resolve(), busy: new Set(), beadChain: Promise.resolve(), pending: null, planned: null };

export const runsRoot = (root: string) => `${root}/.claude/inflow-runs`;
export const activeFile = (root: string) => `${runsRoot(root)}/active`;
export const stateFile = (s: RunState) => `${runDir(s)}/state.json`;

/** Find a Node binary: on PATH, or what a login shell finds. */
async function nodeBin($: Engine): Promise<string> {
  if (rt.nodeBin) return rt.nodeBin;
  try {
    const r = await $.process.run(['node', '--version'], { cwd: '/', timeoutMs: 10_000 });
    if (r.exitCode === 0) return (rt.nodeBin = 'node');
  } catch {
    // Not on PATH.
  }
  const r = await $.process.run(['/bin/zsh', '-lic', 'command -v node'], { cwd: '/', timeoutMs: 20_000 });
  const found = r.stdout.trim().split('\n').pop() ?? '';
  if (r.exitCode !== 0 || !found.startsWith('/')) throw new Error('inflow: cannot find node (22.18 or later) on PATH');
  return (rt.nodeBin = found);
}

/**
 * The variables a plugin's own processes get, CLAUDE_PLUGIN_DATA among them: the CLI keeps its pinned bd
 * there. Null where the host can't say; the CLI then refuses anything that needs bd, with a message.
 */
export async function pluginEnv($: Engine): Promise<Record<string, string> | null> {
  if (rt.env !== undefined) return rt.env;
  try {
    const env = await $.process.hookEnv();
    rt.env = env.CLAUDE_PLUGIN_DATA ? { CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA } : null;
  } catch {
    rt.env = null;
  }
  return rt.env;
}

/**
 * Run a inflow command against a repository and parse its JSON. Uses spawn, which has no time cap:
 * inflow enforces the gate and hook timeouts from the workflow file itself.
 */
export async function inflow($: Engine, root: string, args: string[]): Promise<InflowOut> {
  const node = await nodeBin($);
  const env = await pluginEnv($);
  const stream = $.process.spawn({ argv: [node, `${$.plugin.root}/cli/bin/inflow.ts`, ...args, '--repo', root], cwd: root, ...(env ? { env } : {}) });
  let stdout = '';
  let stderr = '';
  for await (const chunk of stream) {
    if (chunk.stream === 'stdout') stdout += chunk.text;
    else stderr += chunk.text;
  }
  const { code } = await stream.result;
  try {
    return { code: code ?? 1, out: JSON.parse(stdout) };
  } catch {
    throw new Error(`inflow ${args.slice(0, 2).join(' ')} printed no JSON (exit ${code}): ${(stderr || stdout).slice(0, 500)}`);
  }
}

export const inflowError = (r: InflowOut) => r.out?.error?.message ?? `inflow exited with ${r.code}`;

let saving: Promise<unknown> = Promise.resolve();
/**
 * Replace state.json in one step, so a crash never leaves half a file. One save at a time: they share the temporary
 * file. $.fs.write creates the folders it needs.
 */
export function save($: Engine, s: RunState): Promise<void> {
  const work = saving.then(async () => {
    const tmp = `${stateFile(s)}.tmp`;
    await $.fs.write(tmp, JSON.stringify(s, null, 2) + '\n');
    await $.fs.rename(tmp, stateFile(s));
  });
  saving = work.catch(() => undefined);
  return work;
}

/** Save, trying 3 times with waits of 1s and 3s. Null when it worked, else the last error's message. */
export async function saveWithRetry($: Engine, s: RunState): Promise<string | null> {
  const waits = [1000, 3000];
  for (let i = 0; ; i++) {
    try {
      await save($, s);
      return (rt.saveError = null);
    } catch (e) {
      if (i >= waits.length) return (rt.saveError = (e as Error).message || String(e));
      await $.clock.sleep(waits[i]!);
    }
  }
}

/** The run the checkout's active file names. */
export async function activeRunId($: Engine, root: string): Promise<string | null> {
  if (!(await $.fs.exists(activeFile(root)))) return null;
  return (await $.fs.read(activeFile(root))).trim() || null;
}

export async function loadRun($: Engine, root: string, runId: string): Promise<RunState | null> {
  const file = `${runsRoot(root)}/${runId}/state.json`;
  if (!(await $.fs.exists(file))) return null;
  return JSON.parse(await $.fs.read(file)) as RunState;
}

/** Register one agent type per agent stage, plus resolve_conflicts, with the stage's model, effort and tools. */
export async function registerAgentTypes($: Engine, cfg: Config) {
  const report = rt.reportTool ?? 'mcp__inflow__report';
  const specs: { stage: string | null; model: string; effort: string; tools: string[] | null }[] = [
    ...Object.values(cfg.stages).flatMap((st) => (st.kind === 'agent' ? [{ stage: st.name, model: st.model, effort: st.effort, tools: st.tools }] : [])),
    ...(m.prEnabled(cfg) ? [{ stage: m.PULL_REQUEST, ...m.prAgentSettings(cfg), tools: ['Read', 'Grep', 'Glob', 'Bash'] }] : []),
    { stage: null, model: cfg.resolveConflicts.model, effort: cfg.resolveConflicts.effort, tools: null },
  ];
  for (const spec of specs) {
    const { agent } = await $.agent.register({
      name: agentTypeName(spec.stage),
      description: `Workflow stage ${spec.stage ?? 'resolve_conflicts'}. Started only by the inflow plugin.`,
      prompt: AGENT_SYSTEM_PROMPT,
      ...(spec.tools ? { tools: [...spec.tools, report] } : {}),
      ...(spec.model !== 'inherit' ? { model: spec.model } : {}),
      effort: spec.effort,
    });
    rt.agentTypes[agentTypeName(spec.stage)] = agent;
  }
}

const counts = (s: RunState) => {
  const c: Partial<Record<TicketStatus, number>> = {};
  for (const t of Object.values(s.tickets)) c[t.status] = (c[t.status] ?? 0) + 1;
  return c;
};

export function statusLine(s: RunState): string {
  const c = counts(s);
  const parts = (['active', 'merging', 'waiting', 'escalated', 'blocked', 'merged', 'dropped', 'cancelled'] as TicketStatus[])
    .filter((k) => c[k])
    .map((k) => `${c[k]} ${k}`);
  return `inflow ${s.runId}${s.status === 'running' ? '' : ` (${s.status})`}: ${parts.join(' · ')}`;
}

export function board(s: RunState): string {
  const lines = [`Run ${s.runId} into ${s.integration.branch}, ${s.status}. ${statusLine(s).split(': ')[1] ?? ''}`, ''];
  for (const iid of s.order) {
    const t = s.tickets[iid]!;
    let where = '';
    const behind = m.waitsBehind(s, t);
    if (t.status === 'waiting') where = m.waitingFor(s, t);
    else if (t.status === 'escalated') where = `${t.status} at ${t.escalation?.stage ?? 'start'}: ${t.escalation?.reason ?? ''}`;
    else if (t.status === 'merged') where = `${t.status} as ${t.mergeCommit?.slice(0, 10) ?? ''}`;
    else if (t.status === 'dropped') where = `${t.status} (${t.dropped?.reason ?? ''}; branch kept)`;
    else if (t.status === 'cancelled') where = 'cancelled with the run';
    else if (t.status === 'blocked') {
      const reason = blockReason(t);
      where = `${t.status}${reason ? ` (${reason})` : ''} until you retry, send it to a stage or drop it`;
    }
    else if (behind.length) where = `${t.status} in ${t.stage}, waiting for its turn behind ${behind.join(', ')}`;
    else if (s.status === 'paused' && t.step && !t.step.launched) where = `${t.stage ?? t.step.kind}, not started (run paused)`;
    else if (t.stage) where = `${t.status} in ${t.stage}${t.visits[t.stage] ? ` (visit ${t.visits[t.stage]})` : ''}`;
    else where = t.status;
    lines.push(`- ${t.ref} ${t.title}: ${where}`);
    for (const l of personLines(t)) lines.push(`  ${l}`);
    if (t.model) {
      const ups = t.model.stepUps.map((u) => `${u.from} to ${u.to}`).join(', ');
      lines.push(`  implement model: ${t.model.current}${ups ? ` (stepped up ${ups})` : ''}`);
    }
    for (const w of t.warnings) lines.push(`  warning: ${w}`);
    if (t.keptWorktree) lines.push(`  worktree kept at ${t.keptWorktree.path}: ${t.keptWorktree.reason}`);
  }
  return lines.join('\n');
}

async function notify($: Engine, text: string, forModel: boolean) {
  try {
    await $.session.append({ message: { type: forModel ? 'user' : 'system', content: [{ type: 'text', text }] } } as never);
  } catch {
    $.ui.toast(text.split('\n')[0]);
  }
}

/**
 * Wake the main conversation with a prompt of its own: it starts a turn once the session is idle. A
 * refusal or a failure falls back to the old model-only note, and that to a toast.
 * Callers use `void wake(...)` and never await it: the promise can last for the whole turn, that turn
 * calls the resolve tool, and resolve waits for the same rt.chain, so awaiting it inside `mutate` or
 * `finishRun` would deadlock the run.
 */
export async function wake($: Engine, text: string): Promise<void> {
  try {
    // PromptSubmitResult is { text } when the prompt entered and { drop: reason } when it did not.
    const r = await $.prompt.submit({ text });
    if (!r || r.drop !== undefined) await notify($, text, true);
  } catch {
    await notify($, text, true);
  }
}

const saveFailureText = (s: RunState, reason: string) =>
  isOver(s)
    ? `Inflow run ${s.runId} is ${s.status}, but a later change to its state could not be saved (${reason}).`
    : `Inflow run ${s.runId} is paused: its state could not be saved (${reason}). Work already running keeps going, nothing new starts. Fix the problem, then run /inflow resume.`;

/**
 * Send the waiting message about a save failure, if there is one. A refused prompt keeps the message for the
 * next turn.complete. Never awaited, like wake.
 */
export async function sendSaveNotice($: Engine): Promise<void> {
  const text = rt.saveNotice;
  if (!text) return;
  // Taken before the first await, so two callers never both send it.
  rt.saveNotice = null;
  if (rt.state?.status !== 'paused') return; // Resumed meanwhile.
  try {
    const r = await $.prompt.submit({ text });
    if (r && r.drop === undefined) return;
  } catch {
    // Refused.
  }
  rt.saveNotice ??= text;
  $.ui.toast(text);
}

/** For the reply to a command or tool: the save failure going on now, or ''. The reply is then the message. */
export function saveFailureReply(s: RunState): string {
  if (!rt.saveError) return '';
  rt.saveNotice = null;
  return saveFailureText(s, rt.saveError);
}

/**
 * Change the state through the machine, save it, then start whatever the schedule says.
 * Every change goes through this queue, so changes never interleave.
 * held: the caller is a command or tool hook, where the engine refuses a prompt. A save failure is then told by
 * the caller's reply (saveFailureReply), or else at the next turn.complete.
 */
export function mutate<T>($: Engine, fn: (s: RunState, now: number) => T | Promise<T>, opts: { held?: boolean } = {}): Promise<T | undefined> {
  const work = rt.chain.then(async () => {
    const s = rt.state;
    if (!s || !rt.owned) return undefined;
    const now = await $.clock.now();
    const before = Object.fromEntries(Object.values(s.tickets).map((t) => [t.iid, t.status]));
    const wasComplete = isOver(s);
    const wasHalted = m.isHalted(s);
    const value = await fn(s, now);
    const actions = m.schedule(s, now);
    const alreadyFailing = !!rt.saveError;
    const failed = await saveWithRetry($, s);
    if (failed) {
      // Nothing was saved, so the launched work is taken back and nothing new starts until /inflow resume.
      m.undoLaunch(s, actions);
      if (wasComplete) {
        // The run had already finished, and that was saved: a later failure never reopens it.
        await bump($);
        if (!alreadyFailing) $.ui.toast(saveFailureText(s, failed));
        return value;
      }
      s.status = 'paused';
      s.completedAt = null;
      await bump($);
      $.ui.status(statusLine(s));
      // One message until a save works again.
      if (!alreadyFailing) {
        rt.saveNotice = saveFailureText(s, failed);
        if (!opts.held) void sendSaveNotice($);
      }
      return value;
    }
    await bump($);
    $.ui.status(isOver(s) ? undefined : statusLine(s));
    // A run that halts gets one prompt with the summary, which covers any escalation of this change.
    const halted = !wasHalted && m.isHalted(s);
    if (halted) void wake($, haltedText(s));
    for (const t of Object.values(s.tickets)) {
      if (before[t.iid] === t.status) continue;
      if (t.status === 'escalated' && !halted) {
        // A paused run keeps its agents going but wakes nothing: the person gets the notice, as before.
        if (s.status === 'running') void wake($, escalationText(s, t));
        else await notify($, escalationText(s, t), true);
      }
      if (t.status === 'merged') $.ui.toast(`inflow: ${t.ref} merged into ${s.integration.branch}`);
    }
    if (s.status === 'complete' && !wasComplete) await finishRun($, s);
    for (const a of actions) void execute($, a);
    return value;
  });
  rt.chain = work.catch((e) => $.ui.toast(`inflow: ${(e as Error).message}`));
  return work;
}

async function finishRun($: Engine, s: RunState) {
  // First, before any await: a board a later preview opens must not be closed by this.
  void closeBoard($);
  try {
    await $.fs.remove(activeFile(s.integration.root));
  } catch {
    // Already gone.
  }
  // Last try before the message. This runs inside the state queue, so it saves directly instead of calling mutate.
  // It waits only for cleanup calls already running (they never need the queue), then makes its own pass.
  try {
    const pass = await cleanupPass($, s, { wait: true });
    if (applyPass(s, pass)) await save($, s);
  } catch {
    // Never holds up the run.
  }
  const finished = await beadWrite($, s.integration.root, ['make', 'finish', '--run-id', s.runId, ...(s.epic ? ['--epic', s.epic.id] : [])]);
  const epicNote = finished.code !== 0 ? `Could not finish the run in beads: ${inflowError(finished)}` : finished.out?.epicClosed ? `Plan ${s.epic?.id} is closed: every bead merged.` : '';
  // The final pull request, or the tickets closed on the default branch. Only with pull_requests on.
  let finish: FinishOutcome | null = null;
  if (s.config.pullRequests?.enabled) {
    const r = await inflow($, s.integration.root, ['pr', 'finish', '--run-id', s.runId]);
    finish = r.code === 0 && r.out?.status ? (r.out as unknown as FinishOutcome) : { status: 'failed', branch: null, notDone: `inflow pr finish could not run: ${inflowError(r)}`, file: null };
  }
  void wake($, completeText(s, epicNote, finish));
}

/** Why a cleanup failed, kept with the bead until a later try removes the worktree. */
function kept(s: RunState, iid: string, r: InflowOut, keepBranch: boolean): NonNullable<Ticket['keptWorktree']> {
  // The CLI's message names the path and the files in the way.
  return { path: worktree(s, iid), reason: inflowError(r), keepBranch };
}

type CleanupPass = { runId: string; cleared: string[]; failed: Record<string, string>; warnings: Record<string, string> };
/** wait: give GitHub and no-mistakes up to a minute per bead to show the pull request as merged. held: as for mutate. */
type CleanupOptions = { only?: string; except?: string; wait?: boolean; held?: boolean };

/**
 * Try every kept worktree again with "inflow git cleanup" (never --force). A merged bead with a pull request must be
 * completed first ("inflow pr complete"). Only CLI calls: it never touches
 * the state queue, and passes run one at a time, so a caller inside the queue can wait for it safely.
 */
function cleanupPass($: Engine, s: RunState, opts: CleanupOptions = {}): Promise<CleanupPass> {
  const run = async (): Promise<CleanupPass> => {
    const pass: CleanupPass = { runId: s.runId, cleared: [], failed: {}, warnings: {} };
    const todo = Object.values(s.tickets).filter((t) => t.keptWorktree && t.iid !== opts.except && (!opts.only || t.iid === opts.only));
    for (const t of todo) {
      if (t.pr && t.status === 'merged') {
        const done = await inflow($, s.integration.root, ['pr', 'complete', '--run-id', s.runId, '--bead', t.iid, ...(opts.wait ? [] : ['--no-wait'])]);
        if (done.code !== 0 || done.out?.status !== 'completed') {
          pass.failed[t.iid] = done.code !== 0 ? inflowError(done) : String(done.out?.reason ?? 'its pull request is not completed');
          continue;
        }
        if (done.out.branchKept) pass.warnings[t.iid] = `its branch was kept on GitHub: ${done.out.branchKept}`;
      }
      const args = ['git', 'cleanup', '--run-id', s.runId, '--bead', t.iid, '--integration-branch', s.integration.branch, ...(t.keptWorktree!.keepBranch ? ['--keep-branch'] : [])];
      const r = await inflow($, s.integration.root, args);
      if (r.code === 0) pass.cleared.push(t.iid);
      else pass.failed[t.iid] = inflowError(r);
    }
    return pass;
  };
  const p = (rt.cliChain ?? Promise.resolve()).then(run, run);
  rt.cliChain = p.catch(() => undefined);
  return p;
}

/** Record a pass on the state: clear what succeeded, store the newest reason for what did not. True when anything changed. */
function applyPass(st: RunState, pass: CleanupPass): boolean {
  if (st.runId !== pass.runId) return false;
  let changed = false;
  for (const iid of pass.cleared) {
    const t = st.tickets[iid];
    if (t?.keptWorktree) {
      t.keptWorktree = null;
      changed = true;
    }
  }
  for (const [iid, reason] of Object.entries(pass.failed)) {
    const k = st.tickets[iid]?.keptWorktree;
    if (k && k.reason !== reason) {
      k.reason = reason;
      changed = true;
    }
  }
  for (const [iid, warning] of Object.entries(pass.warnings)) {
    const t = st.tickets[iid];
    if (t && !t.warnings.includes(warning)) {
      t.warnings.push(warning);
      changed = true;
    }
  }
  return changed;
}

/**
 * Try every kept worktree again and record the result through mutate. Never fails and never holds up the run.
 * Not for callers inside the state queue (finishRun does its own pass).
 */
export async function retryKeptWorktrees($: Engine, opts: CleanupOptions = {}): Promise<void> {
  try {
    const s = rt.state;
    if (!s) return;
    const pass = await cleanupPass($, s, opts);
    if (!pass.cleared.length && !Object.keys(pass.failed).length) return;
    await mutate($, (st) => {
      applyPass(st, pass);
    }, opts);
  } catch {
    // Kept worktrees stay kept.
  }
}

/** Stop an agent the run no longer waits for. Best effort: the engine offers no stop of its own, so this asks TaskStop. */
export async function stopAgent($: Engine, agentId: string): Promise<void> {
  rt.timers[agentId]?.cancel();
  delete rt.timers[agentId];
  try {
    await $.tool.call({ tool: 'TaskStop', task_id: agentId } as never);
  } catch {
    // Already finished, or not stoppable: its completion is ignored either way.
  }
}

/** Escalate the bead if this agent's turn runs past its stage's timeout. usedMs: time it already had, before a reload. */
function startTimer($: Engine, s: RunState, iid: string, stage: string | null, agentId: string, usedMs = 0): void {
  const timeoutMs = stage === null ? s.config.resolveConflicts.timeoutMs : m.isPrStage(s.config, stage) ? m.prAgentSettings(s.config).timeoutMs : s.config.stages[stage]!.timeoutMs;
  rt.timers[agentId] = $.clock.after(usedMs ? Math.max(1000, timeoutMs - usedMs) : timeoutMs, () => {
    delete rt.timers[agentId];
    void mutate($, (st, now) => m.onTimeout(st, iid, agentId, now));
  });
}

/** Continue the run: keep the agents still running, with the rest of their time, and start a new one for each that died. */
export function continueRun($: Engine): Promise<void> {
  return mutate($, async (s, now) => {
    // Before the list: a reminder in flight wakes an agent the list still shows as ended.
    const busy = new Set(rt.busy);
    const agents = (await $.agent.list()).filter((a) => ['pending', 'running', 'waiting', 'idle'].includes(a.status));
    for (const k of m.prepareResume(s, now, busy, agents)) {
      if (!rt.timers[k.agentId]) startTimer($, s, k.iid, k.stage, k.agentId, k.startedAt === null ? 0 : now - k.startedAt);
    }
  }, { held: true });
}

/** The text of the notice that something other than the run changed beads. */
export function outsideNotice(changes: { id: string; change: string; fields?: string[] }[]): string {
  return [
    "Something other than this run changed the project's beads while it was running:",
    ...changes.map((c) => `- ${c.id}: ${c.change === 'changed' ? `changed ${(c.fields ?? []).join(', ')}` : c.change}`),
    'The run continues. Bead status follows the run: it will set the beads it works on to match the run.',
  ].join('\n');
}

/** Say once that something other than the run changed beads. The run goes on; a failed notice fails nothing. */
async function reportOutside($: Engine, r: InflowOut): Promise<void> {
  try {
    const changes = r.out?.changedOutside;
    if (!Array.isArray(changes) || !changes.length) return;
    const text = outsideNotice(changes);
    await notify($, text, true);
    $.ui.toast(`inflow: ${changes.length} bead${changes.length === 1 ? '' : 's'} changed outside the run (${changes.map((c) => c.id).join(', ')})`);
  } catch {
    // The write itself succeeded.
  }
}

/**
 * Run a bead write through one queue. Embedded Dolt takes one writer, so the orchestrator never runs two
 * bead writes at once, even when several beads finish together.
 */
export function beadWrite($: Engine, root: string, args: string[]): Promise<InflowOut> {
  const work = rt.beadChain.then(async () => {
    const r = await inflow($, root, args);
    await reportOutside($, r);
    return r;
  });
  rt.beadChain = work.catch(() => undefined);
  return work;
}

export const CANCEL_REASON = 'the run was cancelled';

/**
 * Throw away a cancelled bead's work: stop its no-mistakes run and close its pull request, force-remove its
 * worktree, delete its branch (merged or not) and put its bead back to open. Every step is tried; the
 * warnings say what was not done.
 */
export async function discardBead($: Engine, s: RunState, iid: string, pr: boolean): Promise<string[]> {
  const root = s.integration.root;
  const run = ['--run-id', s.runId, '--bead', iid];
  const warnings: string[] = [];
  const attempt = async (what: string, args: string[], write = false) => {
    try {
      const r = write ? await beadWrite($, root, args) : await inflow($, root, args);
      if (r.code !== 0) warnings.push(`${what}: ${inflowError(r)}`);
      return r;
    } catch (e) {
      warnings.push(`${what}: ${(e as Error).message}`);
      return null;
    }
  };
  if (pr) {
    const dropped = await attempt('its no-mistakes run and pull request were not stopped', ['pr', 'drop', ...run, '--reason', CANCEL_REASON]);
    if (dropped?.code === 0 && Array.isArray(dropped.out?.warnings)) warnings.push(...dropped.out.warnings.map(String));
  }
  await attempt('its worktree and branch were not removed', ['git', 'cleanup', ...run, '--integration-branch', s.integration.branch, '--force', '--discard-branch']);
  await attempt('its bead was not put back to open', ['beads', 'release', '--bead', iid, '--reason', `Cancelled with inflow run ${s.runId}; its branch was deleted.`], true);
  return warnings;
}

/** Take the in-progress label off a ticket of a cancelled run. A warning when it failed, else null. */
export async function unlabelCancelled($: Engine, s: RunState, ticket: string): Promise<string | null> {
  try {
    const r = await inflow($, s.integration.root, ['tracker', 'label', '--ticket', ticket, '--event', 'dropped']);
    return r.code === 0 ? null : `in-progress label not removed from ${ticket}: ${inflowError(r)}`;
  } catch (e) {
    return `in-progress label not removed from ${ticket}: ${(e as Error).message}`;
  }
}

/** Carry out one action from the schedule and feed its result back through mutate. */
export async function execute($: Engine, a: m.Action): Promise<void> {
  const s = rt.state;
  if (!s) return;
  const root = s.integration.root;
  if (a.kind === 'stop') return stopAgent($, a.agentId);
  const run = ['--run-id', s.runId, '--bead', a.iid];
  const step = s.tickets[a.iid]?.step;
  if (step) rt.busy.add(step);
  try {
    switch (a.kind) {
      case 'start': {
        const fetched = await inflow($, root, ['beads', 'fetch', ...run]);
        if (fetched.code !== 0) throw new Error(`reading the bead failed: ${inflowError(fetched)}`);
        const warnings: string[] = [];
        const claimed = await beadWrite($, root, ['beads', 'claim', '--bead', a.iid]);
        if (claimed.code !== 0) warnings.push(`bead not marked in progress in beads: ${inflowError(claimed)}`);
        let startFailed = false;
        if (a.label) {
          const label = await inflow($, root, ['tracker', 'label', '--ticket', a.label, '--event', 'start']);
          startFailed = label.code !== 0;
          if (startFailed) warnings.push(`in-progress label not written on ${a.label}: ${inflowError(label)}`);
        }
        const started = await inflow($, root, ['git', 'start', ...run, '--integration-branch', s.integration.branch]);
        let result: m.StartResult;
        if (started.code === 0) {
          result = started.out.status === 'setup_failed' ? { status: 'setup_failed', setupLog: started.out.setupLog } : { status: 'started' };
        } else if (['branch_exists', 'worktree_exists'].includes(started.out?.error?.kind) && (await $.fs.exists(worktree(s, a.iid)))) {
          result = { status: 'started' };
        } else {
          throw new Error(`creating the worktree failed: ${inflowError(started)}`);
        }
        await mutate($, (st, now) => {
          st.tickets[a.iid]!.warnings.push(...warnings);
          if (startFailed) (st.tickets[a.iid]!.labelFailures ??= []).push('start');
          m.onStarted(st, a.iid, result, now);
        });
        if (s.status === 'cancelled') await discardStarted($, s, a.iid, a.label);
        return;
      }

      case 'agent': {
        const t = s.tickets[a.iid]!;
        const type = rt.agentTypes[agentTypeName(a.stage)];
        if (!type) throw new Error(`no agent type is registered for ${a.stage ?? 'resolve_conflicts'}`);
        const isPr = m.isPrStage(s.config, a.stage);
        if (t.pr && !isPr && !a.nudge) {
          // The agent may change code, so it starts from no-mistakes' commits, with no run working beside it.
          const step = t.step;
          const adopted = await inflow($, root, ['pr', 'adopt', ...run, '--end-run']);
          if (t.step !== step) return; // Stopped or dropped meanwhile.
          if (adopted.code !== 0) throw new Error(`no-mistakes' commits could not be brought into the worktree: ${inflowError(adopted)}`);
        }
        let handoffFiles: string[] = [];
        try {
          handoffFiles = (await $.fs.list(handoffDir(s, a.iid))).map((f: { name: string }) => `${handoffDir(s, a.iid)}/${f.name}`).sort();
        } catch {
          // No notes yet.
        }
        let head: string | null = null;
        try {
          const r = await $.process.run(['git', '-C', worktree(s, a.iid), 'rev-parse', 'HEAD'], { cwd: '/', timeoutMs: 10_000 });
          if (r.exitCode === 0) head = String(r.stdout ?? '').trim() || null;
        } catch {
          // HEAD unreadable: the passed-gates note is left out.
        }
        const prompt = agentPrompt({ s, t, stage: a.stage, visit: a.visit, outcomes: m.allowedOutcomes(s.config, t), handoffFiles, nudge: a.nudge, interrupted: a.interrupted, head });
        const spawned = await $.agent.spawn({
          subagentType: type,
          prompt,
          description: m.agentDescription(t, a.stage, a.visit),
          cwd: worktree(s, a.iid),
          ...(a.model ? { model: a.model } : {}),
        });
        if (spawned.deny || !spawned.agentId) throw new Error(`the agent was not started: ${spawned.deny ?? 'no agent id'}`);
        const agentId = spawned.agentId;
        startTimer($, s, a.iid, a.stage, agentId);
        const attached = await mutate($, (st) => m.onAgentSpawned(st, a.iid, agentId));
        // Stopped, dropped or cancelled while it started: nothing waits for it.
        if (!attached) await stopAgent($, agentId);
        return;
      }

      case 'remind': {
        // The resumed turn gets the stage's timeout again. Set before the send: the turn may end before it resolves.
        startTimer($, s, a.iid, a.stage, a.agentId);
        let sent = false;
        try {
          sent = (await $.session.send({ to: { agentId: a.agentId }, text: reportReminder(a.outcomes) })).isDelivered;
        } catch {
          // Not sent.
        }
        if (sent) return;
        rt.timers[a.agentId]?.cancel();
        delete rt.timers[a.agentId];
        await mutate($, (st, now) => m.onAgentFinished(st, a.agentId, now, false));
        return;
      }

      case 'gates': {
        const r = await inflow($, root, ['git', 'gate', ...run, '--gates', a.gates.join(',')]);
        if (r.code !== 0) throw new Error(`running gates failed: ${inflowError(r)}`);
        const result: m.GatesResult = r.out.status === 'pass' ? { status: 'pass', commit: String(r.out.commit ?? '') } : { status: 'fail', failure: r.out.failure };
        await mutate($, (st, now) => m.onGatesFinished(st, a.iid, result, now));
        return;
      }

      case 'pr': {
        const r = await inflow($, root, ['pr', 'drive', ...run, '--integration-branch', s.integration.branch, '--ci-timeout-ms', String(s.config.pullRequests.ciTimeoutMs)]);
        if (r.code !== 0) throw new Error(`the pull request step failed: ${inflowError(r)}`);
        let result = r.out as m.PrResult;
        if (result.status === 'ready') {
          // Before the merge: the evidence comment, and a picture or video where the bead needs one. Either failing sends the bead back to a person.
          const ev = await inflow($, root, ['pr', 'evidence', ...run]);
          const why = ev.code !== 0 ? `the evidence comment could not be written on the pull request: ${inflowError(ev)}` : ev.out?.status === 'media_missing' ? String(ev.out.message ?? 'the pull request has no screenshot or video') : null;
          if (why) result = { status: 'failed', reason: why, url: result.url, ...(result.unfixed ? { unfixed: result.unfixed } : {}) };
        }
        await mutate($, (st, now) => m.onPrFinished(st, a.iid, a.visit, result, now));
        return;
      }

      case 'merge': {
        const r = await inflow($, root, ['git', 'merge', ...run, '--integration-branch', s.integration.branch, ...(m.prEnabled(s.config) ? ['--pull-request'] : [])]);
        if (r.code !== 0) throw new Error(`merging failed: ${inflowError(r)}`);
        await mutate($, (st, now) => {
          if (Array.isArray(r.out.warnings)) st.tickets[a.iid]!.warnings.push(...r.out.warnings.map(String));
          m.onMergeFinished(st, a.iid, r.out as m.MergeResult, now);
        });
        return;
      }

      case 'finish': {
        const warnings: string[] = [];
        const commit = s.tickets[a.iid]!.mergeCommit ?? 'unknown';
        const closed = await beadWrite($, root, ['beads', 'close', '--bead', a.iid, '--reason', `merged as ${commit} in inflow run ${s.runId}`]);
        if (closed.code !== 0) warnings.push(`bead not closed in beads (/inflow resume repairs it): ${inflowError(closed)}`);
        let doneFailed = false;
        if (a.label) {
          const label = await inflow($, root, ['tracker', 'label', '--ticket', a.label, '--event', 'merged']);
          doneFailed = label.code !== 0;
          if (doneFailed) warnings.push(`done label not written on ${a.label}: ${inflowError(label)}`);
        }
        if (s.tickets[a.iid]!.pr) {
          // The comment gets the merge commit and the gates that passed on it. The pull request is merged, so a failure is a warning.
          const mergeCommit = s.tickets[a.iid]!.mergeCommit;
          if (mergeCommit) {
            const ev = await inflow($, root, ['pr', 'evidence', ...run, '--merge-commit', mergeCommit]).catch((e: Error) => ({ code: 1, out: { error: { message: e.message } } }) as InflowOut);
            if (ev.code !== 0) warnings.push(`the evidence comment was not updated after the merge: ${inflowError(ev)}`);
          }
          // The merge is pushed, so beads that wait for this one start now. The worktree stays until the pull
          // request is completed; when this ends the run, finishRun makes the same try.
          await mutate($, (st, now) => {
            if (doneFailed) (st.tickets[a.iid]!.labelFailures ??= []).push('merged');
            st.tickets[a.iid]!.keptWorktree = { path: worktree(st, a.iid), reason: 'waiting for its pull request to show as merged', keepBranch: false };
            m.onFinished(st, a.iid, warnings, now);
          });
          if (isOver(s)) return;
          await retryKeptWorktrees($, { only: a.iid, wait: true });
          await retryKeptWorktrees($, { except: a.iid });
          return;
        }
        const clean = await inflow($, root, ['git', 'cleanup', ...run, '--integration-branch', s.integration.branch]);
        await mutate($, (st, now) => {
          if (doneFailed) (st.tickets[a.iid]!.labelFailures ??= []).push('merged');
          if (clean.code !== 0) st.tickets[a.iid]!.keptWorktree = kept(st, a.iid, clean, false);
          m.onFinished(st, a.iid, warnings, now);
        });
        // A merge may have freed what kept an earlier worktree.
        await retryKeptWorktrees($, { except: a.iid });
        return;
      }

      case 'drop': {
        const warnings: string[] = [];
        const t = s.tickets[a.iid]!;
        const reason = t.dropped?.reason ?? 'dropped';
        const marked = await beadWrite($, root, ['beads', 'drop', '--bead', a.iid, '--reason', reason]);
        if (marked.code !== 0) warnings.push(`bead not marked dropped in beads (/inflow resume repairs it): ${inflowError(marked)}`);
        for (const dep of a.detach) {
          const d = await beadWrite($, root, ['beads', 'detach', '--bead', dep, '--blocker', a.iid, '--reason', `${a.iid} was dropped from run ${s.runId}`]);
          if (d.code !== 0) warnings.push(`edge ${dep} -> ${a.iid} not removed in beads: ${inflowError(d)}`);
        }
        let failedDrop = false;
        if (a.unlabel) {
          const label = await inflow($, root, ['tracker', 'label', '--ticket', a.unlabel, '--event', 'dropped']);
          if (label.code !== 0) {
            warnings.push(`in-progress label not removed from ${a.unlabel}: ${inflowError(label)}`);
            failedDrop = true;
          }
        }
        if (t.pr) {
          const dropped = await inflow($, root, ['pr', 'drop', ...run, '--reason', reason]);
          if (dropped.code !== 0) warnings.push(`its no-mistakes run and pull request were not stopped: ${inflowError(dropped)}`);
          else if (Array.isArray(dropped.out.warnings)) warnings.push(...dropped.out.warnings);
        }
        let keptNow: Ticket['keptWorktree'] = null;
        if (await $.fs.exists(worktree(s, a.iid))) {
          // No --force: a worktree with uncommitted changes stays, so nothing is lost.
          const clean = await inflow($, root, ['git', 'cleanup', ...run, '--integration-branch', s.integration.branch, '--keep-branch']);
          if (clean.code !== 0) keptNow = kept(s, a.iid, clean, true);
        }
        await mutate($, (st, now) => {
          if (failedDrop) (st.tickets[a.iid]!.labelFailures ??= []).push('dropped');
          if (keptNow) st.tickets[a.iid]!.keptWorktree = keptNow;
          m.onDropped(st, a.iid, warnings, now);
        });
        return;
      }
    }
  } catch (e) {
    const message = (e as Error).message;
    if (a.kind === 'start' && s.status === 'cancelled') return discardStarted($, s, a.iid, a.label);
    if (a.kind === 'finish') {
      // Merged already: the error is a warning, and the worktree stays for a later cleanup try.
      await mutate($, (st, now) => {
        const t = st.tickets[a.iid]!;
        if (t.step?.kind !== 'finishing') {
          t.warnings.push(message);
          return;
        }
        t.keptWorktree = { path: worktree(st, a.iid), reason: message, keepBranch: false };
        m.onFinished(st, a.iid, [message], now);
      });
    } else if (a.kind === 'drop') await mutate($, (st, now) => m.onDropped(st, a.iid, [message], now));
    else if (a.kind === 'pr') await mutate($, (st, now) => m.onPrFinished(st, a.iid, a.visit, { status: 'failed', reason: message, url: null }, now));
    else await mutate($, (st, now) => m.onStepError(st, a.iid, message, now));
  } finally {
    if (step) rt.busy.delete(step);
  }
}

/** A bead's start returned after the run was cancelled: clean up what it made, as the cancel did for the rest. */
async function discardStarted($: Engine, s: RunState, iid: string, label: string | null): Promise<void> {
  const warnings = await discardBead($, s, iid, false);
  if (label) {
    const w = await unlabelCancelled($, s, label);
    if (w) warnings.push(w);
  }
  if (!warnings.length) return;
  await mutate($, (st) => {
    st.tickets[iid]?.warnings.push(...warnings);
  }).catch(() => undefined);
  await notify($, `inflow: cleaning up ${iid} after the cancel left work behind:\n${warnings.map((w) => `- ${w}`).join('\n')}`, false);
}

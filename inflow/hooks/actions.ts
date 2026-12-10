// Run actions shared by the commands and the main-conversation tools.
import type { EngineInterface as Engine } from 'claude-code';
import * as m from './core/machine.ts';
import { repoRoot } from './core/root.ts';
import { buildRunState, runIdAt } from './core/start.ts';
import type { Group } from './core/groups.ts';
import { isOver, type Decision, type RunState } from './core/state.ts';
import { bump, closeBoard, openBoard } from './board-state.ts';
import { personLines } from './core/summary.ts';
import { claim, liveElsewhere, look, take } from './owner.ts';
import { activeFile, beadWrite, board, continueRun, discardBead, mutate, registerAgentTypes, retryKeptWorktrees, rt, saveFailureReply, saveWithRetry, statusLine, stopAgent, inflow, inflowError, unlabelCancelled } from './runtime.ts';

/** Apply a decision from a command or the resolve tool: the one resolver. */
export async function decide($: Engine, iid: string, d: Decision, source: 'command' | 'main'): Promise<string> {
  const refused = await take($);
  if (refused) return refused;
  if (!rt.state || isOver(rt.state)) return 'No workflow run is active in this session.';
  const id = iid.replace(/^#/, '');
  const out = await mutate($, (st, now) => m.resolve(st, id, d, now, source), { held: true });
  if (!out) return 'No workflow run is active in this session.';
  if (out.ok && d.kind === 'ask_user') await $.ui.toast(`Inflow: ${id} needs your decision`);
  return [out.message, saveFailureReply(rt.state)].filter(Boolean).join('\n\n');
}

/** The make preflight, with the epic the person named, if any. */
export async function preflightRun($: Engine, root: string, epic: string | null) {
  return inflow($, root, ['make', 'preflight', ...(epic ? ['--epic', epic] : [])]);
}

/** Why a make preflight stopped, as one message for the person. */
export function refusal(out: any): string {
  if (out?.error) return `Make could not check the plan, so nothing was started: ${out.error.message}`;
  const head =
    out.next === 'plan' || out.next === 'approve'
      ? 'Make needs an approved plan, so nothing was started.'
      : out.next === 'install_bd'
        ? 'Make needs bd, and inflow could not install its own copy, so nothing was started. It tries again next time.'
        : 'Preflight found problems, so nothing was started:';
  return [head, ...out.problems.map((x: string) => `- ${x}`)].join('\n');
}

export async function startRun($: Engine): Promise<string> {
  const p = rt.pending;
  if (!p) return 'Nothing to start. Run /inflow:make to preview a run first.';
  await look($);
  if (rt.watched) return liveElsewhere();
  if (rt.state && !isOver(rt.state)) return `Run ${rt.state.runId} is still ${rt.state.status}.`;
  // Check again: the checkout, the plan or its approval can change between the preview and the start.
  const fresh = await preflightRun($, p.root, p.epic);
  if (fresh.out?.error || !fresh.out?.ok) {
    return ['Things changed since the preview.', refusal(fresh.out), '', 'Fix these, then run /inflow:make again.'].join('\n');
  }
  let pf = fresh.out;
  if (pf.pullRequests) {
    // Bring the integration branch level with origin, then check everything again on the result.
    // Only this step writes to the remote, and it never forces.
    const synced = await inflow($, p.root, ['make', 'sync', '--integration-branch', pf.integration.branch]);
    if (synced.code !== 0) return `Nothing was started: the integration branch could not be synced with origin: ${inflowError(synced)}`;
    const after = await preflightRun($, p.root, p.epic);
    if (after.out?.error || !after.out?.ok) {
      return ['The integration branch was synced, but things are not ready after that.', refusal(after.out), '', 'Fix these, then run /inflow:make again.'].join('\n');
    }
    pf = after.out;
  }
  p.preflight = pf;
  const now = await $.clock.now();
  const runId = runIdAt(now);
  const s: RunState = buildRunState({ ...pf, integration: { ...pf.integration, root: p.root } }, runId, now);
  const marked = await beadWrite($, p.root, ['make', 'start', '--run-id', runId, '--epic', pf.epic.id]);
  if (marked.code !== 0) return `Nothing was started: ${inflowError(marked)}`;
  await registerAgentTypes($, s.config);
  const unclaimed = await claim($, s).then((o) => (o.state === 'mine' ? null : 'another session owns it'), (e: Error) => e.message);
  const failed = unclaimed ?? (await saveWithRetry($, s));
  if (failed) {
    // Nothing was started; take the marker off the repository again.
    const cleared = await beadWrite($, p.root, ['make', 'finish', '--run-id', runId]);
    return `Nothing was started: the run's state could not be saved (${failed}).${cleared.code !== 0 ? ` The repository may still be marked as having an active run: ${inflowError(cleared)}` : ''}`;
  }
  try {
    await $.fs.write(activeFile(p.root), `${runId}\n`);
  } catch (e) {
    const cleared = await beadWrite($, p.root, ['make', 'finish', '--run-id', runId]);
    return `Nothing was started: the active-run file could not be written (${(e as Error).message}).${cleared.code !== 0 ? ` The repository may still be marked as having an active run: ${inflowError(cleared)}` : ''}`;
  }
  rt.state = s;
  rt.owned = true;
  rt.watched = null;
  rt.pending = null;
  rt.planned = null;
  await mutate($, () => undefined, { held: true });
  return `${saveFailureReply(s) || `Started run ${runId} on plan ${pf.epic.id} (${pf.epic.title}).`}\n\n${board(s)}`;
}

/** Put an approved plan on the board. Starts nothing and writes nothing. */
export async function showPlan($: Engine, epic: string | null): Promise<string> {
  await look($);
  if (rt.watched) return liveElsewhere();
  if (rt.state && !isOver(rt.state)) return `Run ${rt.state.runId} is ${rt.state.status} and is on the board, so the plan was not shown.`;
  const root = await repoRoot($);
  const r = await inflow($, root, ['plan', 'show', ...(epic ? ['--epic', epic] : [])]);
  if (r.code !== 0 || r.out?.error) return `The plan could not be shown: ${inflowError(r)}`;
  if (!r.out.approved) return `Plan ${r.out.epic} is not approved, or changed since it was approved, so it was not shown.`;
  const plan = r.out.plan;
  const byId = new Map<string, any>(plan.beads.map((b: any) => [b.id, b]));
  const group = (b: any): Group => (b.status === 'closed' || (b.labels ?? []).includes('inflow:dropped') ? 'completed' : b.status === 'in_progress' ? 'progress' : 'queued');
  rt.planned = {
    epic: plan.epic.id,
    title: plan.epic.title,
    branch: r.out.branch ?? null,
    beads: (r.out.order as string[]).filter((id) => byId.has(id)).map((id) => ({ id, title: byId.get(id).title, group: group(byId.get(id)) })),
  };
  rt.pending = null; // A preview from before the approval is stale.
  await bump($);
  const shown = await openBoard($);
  return [`Plan ${plan.epic.id} (${plan.epic.title}) is on the Inflow board. Run /inflow:make to start it.`, shown].filter(Boolean).join('\n\n');
}

/** Escalated and blocked beads, which nothing moves until someone decides. Empty when there are none. */
export function needsDecision(s: RunState): string {
  const stuck = s.order.map((i) => s.tickets[i]!).filter((t) => t.status === 'escalated' || t.status === 'blocked');
  if (!stuck.length) return '';
  const waitingOn = (iid: string) =>
    s.order.filter((i) => s.tickets[i]!.status === 'waiting' && s.tickets[i]!.dependsOn.includes(iid));
  const lines = ['Waiting for a decision. Resuming does not retry these, so nothing runs for them until someone decides.'];
  for (const t of stuck) {
    const stage = t.status === 'blocked' ? null : t.escalation?.stage ?? null;
    const what = t.status === 'blocked' ? 'blocked' : `escalated at ${stage ?? 'start'}: ${t.escalation?.reason ?? ''}`;
    const deps = waitingOn(t.iid);
    const again = stage === 'merge' ? 'run the merge again' : stage ? `run ${stage} again` : 'start the bead over';
    lines.push(
      '',
      `${t.ref} ${what}${deps.length ? ` (${deps.join(', ')} wait${deps.length === 1 ? 's' : ''} on it)` : ''}`,
      ...personLines(t),
      `  /inflow resolve ${t.iid} retry    ${again}; add text after "retry" to guide the agent`,
      ...(t.status === 'escalated' && t.escalation?.failedStep ? [`  /inflow resolve ${t.iid} approve [reason]    accept the failed step as it is`] : []),
      `  /inflow drop ${t.iid}${deps.length ? ' --dependents=detach' : ''}    drop it, keeping its branch${deps.length ? `; ${deps.join(', ')} ${deps.length === 1 ? 'continues' : 'continue'} without it (--dependents=drop drops them too)` : ''}`,
      `  or in chat: "retry ${t.ref}" or "drop ${t.ref}"`,
    );
  }
  lines.push('', 'Reasons were recorded before the resume and may no longer apply.');
  return lines.join('\n');
}

export async function resume($: Engine): Promise<string> {
  const refused = await take($);
  if (refused) return refused;
  const s = rt.state;
  if (!s) return 'No run to resume in this repository.';
  if (isOver(s)) return `Run ${s.runId} is already ${s.status}.`;
  // Reconcile reads state.json from disk: save what the run knows first.
  const failed = await saveWithRetry($, s);
  if (failed) {
    rt.saveNotice = null; // This reply tells it.
    // Typed while the run was running. It can also have completed during the tries: that stays.
    if (s.status === 'running') {
      s.status = 'paused';
      await bump($);
      $.ui.status(statusLine(s));
    }
    return `Run ${s.runId} is ${s.status} and was not resumed: its state could not be saved (${failed}). Fix that, then run /inflow resume again.`;
  }
  const r = await inflow($, s.integration.root, ['git', 'reconcile', '--run-id', s.runId]);
  if (r.code !== 0) return `Could not check the run against git: ${inflowError(r)}`;
  if (!r.out.consistent) return [`Run ${s.runId} doesn't match git, so it was not resumed:`, ...r.out.problems.map((x: string) => `- ${x}`)].join('\n');
  // Run state is the authority: bring beads in line with it before anything moves.
  const synced = await beadWrite($, s.integration.root, ['beads', 'sync', '--run-id', s.runId]);
  if (synced.code !== 0) return `Run ${s.runId} was not resumed: its beads could not be brought in line with it: ${inflowError(synced)}`;
  const corrected: { id: string; from: string; to: string }[] = synced.out.corrected ?? [];
  rt.planned = null;
  await registerAgentTypes($, s.config);
  await continueRun($);
  await retryKeptWorktrees($, { held: true });
  const fixed = corrected.length ? ['Corrected in beads to match the run:', ...corrected.map((c) => `- ${c.id}: ${c.from} to ${c.to}`)].join('\n') : '';
  const head = saveFailureReply(s) || (s.status === 'paused' ? `Run ${s.runId} is still paused: its state could not be saved. Run /inflow resume again.` : `Resumed run ${s.runId}.`);
  return [head, fixed, board(s), needsDecision(s)].filter(Boolean).join('\n\n');
}

/** Discard the previewed run. Nothing was written to git or the tracker yet. */
export async function cancelPreview($: Engine): Promise<string> {
  if (!rt.pending) return 'There is no previewed run to cancel.';
  rt.pending = null;
  await bump($);
  return 'Preview discarded. Nothing was written to git, beads or the tracker.';
}

/** Whether a bead has done anything a cancel must clean up. */
const hasStarted = (t: RunState['tickets'][string]) => t.status !== 'waiting' || t.step !== null || t.history.some((h) => h.event === 'started');

/** What /inflow cancel --yes would do to this run, for the person to confirm. */
export function cancelWarning(s: RunState): string {
  const ts = s.order.map((i) => s.tickets[i]!);
  const started = ts.filter((t) => t.status !== 'merged' && t.status !== 'dropped' && hasStarted(t));
  const waiting = ts.filter((t) => t.status !== 'merged' && t.status !== 'dropped' && !hasStarted(t));
  const merged = ts.filter((t) => t.status === 'merged');
  const lines = [`/inflow cancel ends run ${s.runId} for good. It cannot be resumed.`];
  if (started.length) {
    lines.push('', 'Stops these beads and deletes their work: their agents are stopped, their worktrees removed even with uncommitted changes, and their branches deleted, merged or not:');
    for (const t of started) lines.push(`- ${t.ref} ${t.title}${t.pr ? ` (its no-mistakes run is stopped and its pull request closed${t.pr.url ? `: ${t.pr.url}` : ''})` : ''}`);
  }
  if (waiting.length) lines.push('', `Never starts: ${waiting.map((t) => t.ref).join(', ')}.`);
  if (merged.length) lines.push('', `Already merged into ${s.integration.branch} and kept there: ${merged.map((t) => t.ref).join(', ')}.`);
  lines.push('', `The integration branch ${s.integration.branch} is not touched. Cancelled beads go back to open in beads, so a later /inflow:make can run them again.`, '', 'Run /inflow cancel --yes to cancel the run.');
  const saveNote = saveFailureReply(s);
  if (saveNote) lines.push('', saveNote);
  return lines.join('\n');
}

/**
 * /inflow cancel: discard a previewed run, or, confirmed, end the active run for good. Stops every agent and
 * no-mistakes run, closes the pull requests, removes the worktrees and branches of beads that had not merged,
 * and puts their beads back to open. Merged beads and the integration branch stay as they are.
 */
export async function cancel($: Engine, confirmed: boolean): Promise<string> {
  await look($);
  if (rt.watched) return liveElsewhere();
  if (!rt.state || isOver(rt.state)) return cancelPreview($);
  if (!confirmed) return cancelWarning(rt.state);
  const refused = await take($);
  if (refused) return refused;
  const s0 = rt.state;
  if (!s0 || isOver(s0)) return cancelPreview($);
  const before = structuredClone(s0);
  const out = await mutate($, (st, now) => m.cancelRun(st, now, 'command'), { held: true });
  if (!out) return 'No workflow run is active in this session.';
  if (!out.ok) return out.message;
  const s = rt.state!;
  if (s.status !== 'cancelled') {
    // The cancel could not be saved, so it did not happen: the run goes back to how it was, paused, and nothing is deleted.
    Object.assign(s, before, { status: 'paused', completedAt: null });
    await bump($);
    return [`Run ${s.runId} was not cancelled: its state could not be saved. Nothing was stopped or deleted.`, saveFailureReply(s)].filter(Boolean).join('\n\n');
  }
  for (const agentId of Object.keys(rt.timers)) {
    rt.timers[agentId]?.cancel();
    delete rt.timers[agentId];
  }
  await Promise.all(out.agents.map((id) => stopAgent($, id)));
  const warnings: Record<string, string[]> = {};
  const removed: string[] = [];
  try {
    for (const d of out.discard) {
      const w = await discardBead($, s, d.iid, d.pr);
      if (w.length) warnings[d.iid] = w;
      else removed.push(d.iid);
    }
    const labelWarnings: string[] = [];
    for (const ticket of out.unlabel) {
      const w = await unlabelCancelled($, s, ticket);
      if (w) labelWarnings.push(w);
    }
    await mutate($, (st) => {
      for (const [iid, w] of Object.entries(warnings)) st.tickets[iid]?.warnings.push(...w);
    }, { held: true });
    // Worktrees merged beads kept, waiting for their pull request to show as merged.
    await retryKeptWorktrees($, { held: true });
    if (labelWarnings.length) warnings['labels'] = labelWarnings;
  } finally {
    const finished = await beadWrite($, s.integration.root, ['make', 'finish', '--run-id', s.runId, ...(s.epic ? ['--epic', s.epic.id] : [])]).catch((e: Error) => ({ code: 1, out: { error: { message: e.message } } }));
    if (finished.code !== 0) (warnings['run'] ??= []).push(`the run's active marker was not cleared in beads: ${inflowError(finished)}`);
    try {
      await $.fs.remove(activeFile(s.integration.root));
    } catch {
      // Already gone.
    }
    void closeBoard($);
  }
  const lines = [out.message];
  if (out.agents.length) lines.push(`Stopped ${out.agents.length} agent${out.agents.length === 1 ? '' : 's'}.`);
  if (removed.length) lines.push(`Removed the worktrees and branches of ${removed.join(', ')}, and put their beads back to open.`);
  if (out.starting.length) lines.push(`${out.starting.join(', ')} ${out.starting.length === 1 ? 'was' : 'were'} still being set up; ${out.starting.length === 1 ? 'its worktree and branch are' : 'their worktrees and branches are'} removed as soon as that ends.`);
  const merged = s.order.filter((i) => s.tickets[i]!.status === 'merged');
  if (merged.length) lines.push(`${merged.join(', ')} stay${merged.length === 1 ? 's' : ''} merged into ${s.integration.branch}.`);
  const left = Object.entries(warnings);
  if (left.length) {
    lines.push('', 'Not everything could be cleaned up:');
    for (const [what, ws] of left) for (const w of ws) lines.push(`- ${what}: ${w}`);
  }
  const saveNote = saveFailureReply(s);
  if (saveNote) lines.push('', saveNote);
  return lines.join('\n');
}

/** A person stops an active ticket; it escalates with "stopped by person". */
export async function stopTicket($: Engine, iid: string, source: 'command'): Promise<string> {
  const refused = await take($);
  if (refused) return refused;
  if (!rt.state || isOver(rt.state)) return 'No workflow run is active in this session.';
  const out = await mutate($, (st, now) => m.stopByPerson(st, iid, now, source), { held: true });
  if (!out) return 'No workflow run is active in this session.';
  return [out.message, saveFailureReply(rt.state)].filter(Boolean).join('\n\n');
}

/** Retry the label writes that failed. */
export async function syncLabels($: Engine): Promise<string> {
  const refused = await take($);
  if (refused) return refused;
  const s = rt.state;
  if (!s) return 'No workflow run in this session.';
  const todo = s.order.flatMap((iid) => {
    const t = s.tickets[iid]!;
    return t.ticket ? (t.labelFailures ?? []).map((event) => ({ iid, ticket: t.ticket!, event })) : [];
  });
  if (!todo.length) return 'No label writes have failed.';
  const fixed: typeof todo = [];
  const still: string[] = [];
  for (const x of todo) {
    const r = await inflow($, s.integration.root, ['tracker', 'label', '--ticket', x.ticket, '--event', x.event]);
    if (r.code === 0) fixed.push(x);
    else still.push(`${x.ticket} (${x.iid}) ${x.event}: ${inflowError(r)}`);
  }
  await mutate($, (st) => {
    for (const x of fixed) {
      const t = st.tickets[x.iid]!;
      t.labelFailures = (t.labelFailures ?? []).filter((e) => e !== x.event);
    }
  }, { held: true });
  const done = fixed.length ? `Wrote ${fixed.length} label change(s).` : '';
  return [done, ...(still.length ? ['Still failing:', ...still.map((x) => `- ${x}`)] : []), saveFailureReply(s)].filter(Boolean).join('\n');
}

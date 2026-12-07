// Run actions shared by the commands, the main-conversation tools and the board pane.
import type { EngineInterface as Engine } from 'claude-code';
import * as m from './core/machine.ts';
import { repoRoot } from './core/root.ts';
import { newTicket, type Decision, type RunState } from './core/state.ts';
import { bump } from './board-state.ts';
import { activeFile, beadWrite, board, loadActive, mutate, registerAgentTypes, rt, save, inflow, inflowError } from './runtime.ts';

/** Apply a decision from a command, the resolve tool or the pane: the one resolver. */
export async function decide($: Engine, iid: string, d: Decision, source: 'command' | 'main' | 'pane'): Promise<string> {
  if (!rt.state || rt.state.status === 'complete') return 'No workflow run is active in this session.';
  const id = iid.replace(/^#/, '');
  const out = await mutate($, (st, now) => m.resolve(st, id, d, now, source));
  if (!out) return 'No workflow run is active in this session.';
  if (out.ok && d.kind === 'ask_user') await $.ui.toast(`Inflow: ${id} needs your decision`);
  return out.message;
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
  if (rt.state && rt.state.status !== 'complete') return `Run ${rt.state.runId} is still ${rt.state.status}.`;
  // Check again: the checkout, the plan or its approval can change between the preview and the start.
  const fresh = await preflightRun($, p.root, p.epic);
  if (fresh.out?.error || !fresh.out?.ok) {
    return ['Things changed since the preview.', refusal(fresh.out), '', 'Fix these, then run /inflow:make again.'].join('\n');
  }
  const pf = fresh.out;
  p.preflight = pf;
  const now = await $.clock.now();
  const runId = new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const own = m.usesBeadModel(pf.config);
  const s: RunState = {
    version: 1,
    runId,
    status: 'running',
    integration: { root: p.root, branch: pf.integration.branch, startHead: pf.integration.head, lastMergeHead: null },
    config: pf.config,
    epic: pf.epic,
    trackerTickets: pf.tickets.map((t: any) => ({ key: t.key, beads: t.beads, openElsewhere: t.openElsewhere })),
    order: pf.beads.map((b: any) => b.id),
    tickets: Object.fromEntries(
      pf.beads.map((b: any) => [
        b.id,
        newTicket({
          iid: b.id,
          ref: b.id,
          title: b.title,
          url: b.ticketUrl ?? '',
          dependsOn: b.dependsOn,
          ticket: b.ticket,
          model: own ? { current: b.model, fails: 0, stepUps: [] } : null,
        }),
      ]),
    ),
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: now,
    completedAt: null,
  };
  const marked = await beadWrite($, p.root, ['make', 'start', '--run-id', runId, '--epic', pf.epic.id]);
  if (marked.code !== 0) return `Nothing was started: ${inflowError(marked)}`;
  await registerAgentTypes($, s.config);
  await save($, s);
  await $.fs.write(activeFile(p.root), `${runId}\n`);
  rt.state = s;
  rt.pending = null;
  await mutate($, () => undefined);
  return `Started run ${runId} on plan ${pf.epic.id} (${pf.epic.title}).\n\n${board(s)}`;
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
      `  /inflow resolve ${t.iid} retry    ${again}; add text after "retry" to guide the agent`,
      `  /inflow drop ${t.iid}${deps.length ? ' --dependents=detach' : ''}    drop it, keeping its branch${deps.length ? `; ${deps.join(', ')} ${deps.length === 1 ? 'continues' : 'continue'} without it (--dependents=drop drops them too)` : ''}`,
      `  or in chat: "retry ${t.ref}" or "drop ${t.ref}"`,
    );
  }
  lines.push('', 'Reasons were recorded before the resume and may no longer apply.');
  return lines.join('\n');
}

export async function resume($: Engine): Promise<string> {
  const root = await repoRoot($);
  const s = rt.state ?? (await loadActive($, root));
  if (!s) return 'No run to resume in this repository.';
  if (s.status === 'complete') return `Run ${s.runId} is already complete.`;
  const r = await inflow($, s.integration.root, ['git', 'reconcile', '--run-id', s.runId]);
  if (r.code !== 0) return `Could not check the run against git: ${inflowError(r)}`;
  if (!r.out.consistent) return [`Run ${s.runId} doesn't match git, so it was not resumed:`, ...r.out.problems.map((x: string) => `- ${x}`)].join('\n');
  // Run state is the authority: bring beads in line with it before anything moves.
  const synced = await beadWrite($, s.integration.root, ['beads', 'sync', '--run-id', s.runId]);
  if (synced.code !== 0) return `Run ${s.runId} was not resumed: its beads could not be brought in line with it: ${inflowError(synced)}`;
  const corrected: { id: string; from: string; to: string }[] = synced.out.corrected ?? [];
  rt.state = s;
  await registerAgentTypes($, s.config);
  await mutate($, (st) => m.prepareResume(st));
  const fixed = corrected.length ? ['Corrected in beads to match the run:', ...corrected.map((c) => `- ${c.id}: ${c.from} to ${c.to}`)].join('\n') : '';
  return [`Resumed run ${s.runId}.`, fixed, board(s), needsDecision(s)].filter(Boolean).join('\n\n');
}

/** Discard the previewed run. Nothing was written to git or the tracker yet. */
export async function cancelPreview($: Engine): Promise<string> {
  if (!rt.pending) return 'There is no previewed run to cancel.';
  rt.pending = null;
  await bump($);
  return 'Preview discarded. Nothing was written to git, beads or the tracker.';
}

/** A person stops an active ticket; it escalates with "stopped by person". */
export async function stopTicket($: Engine, iid: string, source: 'pane' | 'command'): Promise<string> {
  if (!rt.state || rt.state.status === 'complete') return 'No workflow run is active in this session.';
  const out = await mutate($, (st, now) => m.stopByPerson(st, iid, now, source));
  return out?.message ?? 'No workflow run is active in this session.';
}

/** Retry the label writes that failed. */
export async function syncLabels($: Engine): Promise<string> {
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
  });
  const done = fixed.length ? `Wrote ${fixed.length} label change(s).` : '';
  return [done, ...(still.length ? ['Still failing:', ...still.map((x) => `- ${x}`)] : [])].filter(Boolean).join('\n');
}

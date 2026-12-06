// Run actions shared by the commands, the main-conversation tools and the board pane.
import type { EngineInterface as Engine } from 'claude-code';
import * as m from './core/machine.ts';
import { repoRoot } from './core/root.ts';
import { newTicket, type Decision, type RunState } from './core/state.ts';
import { bump } from './board-state.ts';
import { activeFile, board, loadActive, mutate, registerAgentTypes, rt, save, inflow, inflowError } from './runtime.ts';

/** Apply a decision from a command, the resolve tool or the pane: the one resolver. */
export async function decide($: Engine, iid: string, d: Decision, source: 'command' | 'main' | 'pane'): Promise<string> {
  if (!rt.state || rt.state.status === 'complete') return 'No workflow run is active in this session.';
  const id = iid.replace(/^#/, '');
  const out = await mutate($, (st, now) => m.resolve(st, id, d, now, source));
  if (!out) return 'No workflow run is active in this session.';
  if (out.ok && d.kind === 'ask_user') await $.ui.toast(`Inflow: #${id} needs your decision`);
  return out.message;
}

export async function startRun($: Engine): Promise<string> {
  const p = rt.pending;
  if (!p) return 'Nothing to start. Preview a run first: ask for one in chat, or use /inflow run <tickets>.';
  if (rt.state && rt.state.status !== 'complete') return `Run ${rt.state.runId} is still ${rt.state.status}.`;
  const check = await inflow($, p.root, ['check']);
  if (check.code !== 0) return `The workflow file changed and is no longer valid: ${JSON.stringify(check.out.errors ?? check.out.error)}`;
  // Check again: the checkout or the tickets can change between the preview and the start.
  const fresh = await inflow($, p.root, ['preflight', '--tickets', p.tickets.join(','), ...p.after.flatMap((x) => ['--after', x]), ...p.ignoreEdges.flatMap((x) => ['--ignore-edge', x])]);
  if (fresh.out?.error) return `Preflight could not run, so nothing was started: ${fresh.out.error.message}`;
  if (!fresh.out.ok) return ['Things changed since the preview, so nothing was started:', ...fresh.out.problems.map((x: string) => `- ${x}`), '', 'Fix these, then start again.'].join('\n');
  p.preflight = fresh.out;
  const now = await $.clock.now();
  const runId = new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const iidOf = (key: string) => key.split('#').pop()!;
  const s: RunState = {
    version: 1,
    runId,
    status: 'running',
    integration: { root: p.root, branch: p.preflight.integration.branch, startHead: p.preflight.integration.head, lastMergeHead: null },
    config: check.out.config,
    order: p.preflight.graph.tickets.map((t: any) => String(t.iid)),
    tickets: Object.fromEntries(
      p.preflight.graph.tickets.map((t: any) => [
        String(t.iid),
        newTicket({ iid: String(t.iid), ref: t.ref, title: t.title, url: t.url, dependsOn: t.dependsOn.map((d: any) => iidOf(d.key)) }),
      ]),
    ),
    mergeQueue: [],
    reports: {},
    abandonedAgents: [],
    createdAt: now,
    completedAt: null,
  };
  await registerAgentTypes($, s.config);
  await save($, s);
  await $.fs.write(activeFile(p.root), `${runId}\n`);
  rt.state = s;
  rt.pending = null;
  await mutate($, () => undefined);
  return `Started run ${runId}.\n\n${board(s)}`;
}

/** Escalated and blocked tickets, which nothing moves until someone decides. Empty when there are none. */
export function needsDecision(s: RunState): string {
  const stuck = s.order.map((i) => s.tickets[i]!).filter((t) => t.status === 'escalated' || t.status === 'blocked');
  if (!stuck.length) return '';
  const waitingOn = (iid: string) =>
    s.order.filter((i) => s.tickets[i]!.status === 'waiting' && s.tickets[i]!.dependsOn.includes(iid)).map((i) => `#${i}`);
  const lines = ['Waiting for a decision. Resuming does not retry these, so nothing runs for them until someone decides.'];
  for (const t of stuck) {
    const stage = t.status === 'blocked' ? null : t.escalation?.stage ?? null;
    const what = t.status === 'blocked' ? 'blocked' : `escalated at ${stage ?? 'start'}: ${t.escalation?.reason ?? ''}`;
    const deps = waitingOn(t.iid);
    const again = stage === 'merge' ? 'run the merge again' : stage ? `run ${stage} again` : 'start the ticket over';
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
  rt.state = s;
  await registerAgentTypes($, s.config);
  await mutate($, (st) => m.prepareResume(st));
  return [`Resumed run ${s.runId}.`, board(s), needsDecision(s)].filter(Boolean).join('\n\n');
}

/** Discard the previewed run. Nothing was written to git or the tracker yet. */
export async function cancelPreview($: Engine): Promise<string> {
  if (!rt.pending) return 'There is no previewed run to cancel.';
  rt.pending = null;
  await bump($);
  return 'Preview discarded. Nothing was written to git or the tracker.';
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
  const todo = s.order.flatMap((iid) => (s.tickets[iid]!.labelFailures ?? []).map((event) => ({ iid, event })));
  if (!todo.length) return 'No label writes have failed.';
  const fixed: typeof todo = [];
  const still: string[] = [];
  for (const x of todo) {
    const r = await inflow($, s.integration.root, ['tracker', 'label', '--ticket', x.iid, '--event', x.event]);
    if (r.code === 0) fixed.push(x);
    else still.push(`#${x.iid} ${x.event}: ${inflowError(r)}`);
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

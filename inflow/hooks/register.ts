import type { EngineInterface as Engine, Register } from 'claude-code';
import * as m from './core/machine.ts';
import { checkBashIn, checkEdit, type GuardContext } from './core/guard.ts';
import { handoffDir, REPORT_TOOL, runWorktrees, worktree } from './core/prompt.ts';
import { isOtherRepo } from './core/other-repo.ts';
import { repoRoot } from './core/root.ts';
import { isOver, newTicket, type Decision, type RunState } from './core/state.ts';
import { liveElsewhere, look } from './owner.ts';
import { activeRunId, board, mutate, pluginEnv, registerAgentTypes, rt, save, sendSaveNotice, statusLine, inflow, inflowError } from './runtime.ts';
import { cancel, decide, preflightRun, refusal, resume, showPlan, startRun, stopTicket, syncLabels } from './actions.ts';
import { renderBoard } from './board.tsx';
import { bump, openBoard, resetBoardNote } from './board-state.ts';

const COMMAND = 'inflow';
const REPORT_FULL = 'mcp__inflow__report';
const AGENT_PREFIX = 'inflow:';

const HELP = `inflow runs in two phases, each a skill:
  /inflow:plan <idea, or ticket refs>   shape the work and write an approved beads task graph
  /inflow:make [epic id]                run the approved graph: preview, then start when you say so

Controls for a run:
  /inflow init [--force]   write .claude/inflow.yaml from what the repository holds
  /inflow check
  /inflow status
  /inflow resume     continue a run after a restart or reload
  /inflow resolve <bead> retry [guidance]
  /inflow resolve <bead> approve [reason]   accept the failed no-mistakes step the escalation names
  /inflow resolve <bead> goto <stage> [guidance]
  /inflow resolve <bead> block [reason]
  /inflow drop <bead> [--dependents=drop|detach] [reason]
  /inflow stop <bead>        stop an active bead and escalate it
  /inflow cancel [--yes]   discard a previewed run, or end the active run for good:
                           stop its agents, close its pull requests, delete the worktrees and
                           branches of beads that had not merged (--yes confirms)
  /inflow sync-labels   retry failed tracker label writes`;

/** Words after the ticket, as a decision. */
function parseDecision(kind: string, words: string[]): Decision | string {
  const text = (ws: string[]) => ws.join(' ').trim() || undefined;
  switch (kind) {
    case 'retry':
      return { kind: 'retry', guidance: text(words) };
    case 'approve':
      return { kind: 'approve', reason: text(words) };
    case 'goto':
      if (!words[0]) return 'Name the stage, for example /inflow resolve <bead> goto implement';
      return { kind: 'goto', stage: words[0], guidance: text(words.slice(1)) };
    case 'block':
      return { kind: 'block', reason: text(words) };
    case 'drop': {
      const flag = words.find((w) => w.startsWith('--dependents='));
      const dependents = flag?.slice('--dependents='.length);
      if (dependents && dependents !== 'drop' && dependents !== 'detach') return '--dependents must be drop or detach';
      return { kind: 'drop', dependents: dependents as 'drop' | 'detach' | undefined, reason: text(words.filter((w) => w !== flag)) };
    }
    default:
      return `Unknown decision "${kind}". Use retry, approve, goto <stage>, block or drop.`;
  }
}

/** The run /inflow:make would start, from the make preflight. */
function preview(p: any, root: string): string {
  const lines = [`Ready to run plan ${p.epic.id} (${p.epic.title}): ${p.beads.length} bead(s) into ${p.integration.branch}.`, `Checkout: ${root} (branch ${p.integration.branch})`, ''];
  const own = p.config?.stages?.implement?.kind === 'agent' && !p.config.stages.implement.modelSet;
  for (const b of p.beads) {
    const after = b.dependsOn.length ? `, after ${b.dependsOn.join(', ')}` : '';
    const model = own ? ` [${b.model}]` : '';
    lines.push(`- ${b.id} ${b.title}${model}${after}${b.ticketUrl ? ` (${b.ticketUrl})` : ''}`);
  }
  if (p.pullRequests) {
    const n = p.pullRequests.sync.commits;
    const b = p.integration.branch;
    const sync: Record<string, string> = {
      nothing: `Starting does nothing to ${b}: it already matches origin.`,
      push_new: `Starting pushes ${b} to origin as a new branch.`,
      push: `Starting pushes ${n} commit${n === 1 ? '' : 's'} on ${b} to origin.`,
      fast_forward: `Starting fast-forwards ${b} by ${n} commit${n === 1 ? '' : 's'} from origin.`,
    };
    lines.push('', 'Pull requests:', `- ${sync[p.pullRequests.sync.action]}`, `- Each bead's branch is pushed with a pull request into ${b}.`);
    lines.push(
      p.pullRequests.finalPr
        ? `- A final pull request from ${b} into ${p.pullRequests.defaultBranch} follows.`
        : `- ${b} is the default branch, so there is no final pull request.`,
    );
    lines.push("- The beads' text (titles and descriptions) is published in the pull requests.");
    if (p.pullRequests.branchWarning) lines.push(`Warning: ${p.pullRequests.branchWarning}`);
  }
  lines.push('', `Starts now: ${p.ready.join(', ')}`);
  for (const x of p.excluded) lines.push(`Left out: ${x.id} ${x.title}: ${x.reason}`);
  for (const w of p.warnings) lines.push(`Warning: ${w}`);
  return lines.join('\n');
}

/** What /inflow init wrote, and what the person should review. */
function initText(r: { out: any }): string {
  const o = r.out;
  if (o?.error?.kind === 'config_exists') return '.claude/inflow.yaml already exists. Run /inflow init --force to replace it, or /inflow check to validate it.';
  if (o?.error) return `inflow init failed: ${o.error.message}`;
  const lines = [`${o.overwritten ? 'Replaced' : 'Wrote'} .claude/inflow.yaml.`, '', 'Gates (every one must pass before a bead merges):'];
  if (o.placeholderGate) lines.push('- test: a placeholder that always fails. Set a real test command before running.');
  for (const g of o.gates) lines.push(`- ${g.name}: ${g.run}   (from ${g.source})`);
  if (o.setup) lines.push('', `Install step for each new worktree (worktree.setup): ${o.setup}`);
  if (o.gitignoreAdded.length) lines.push('', `Added to .gitignore: ${o.gitignoreAdded.join(', ')}`);
  if (o.errors.length) {
    lines.push('', 'The file has problems:');
    for (const x of o.errors) lines.push(`- ${x.path}: ${x.message}`);
  }
  for (const x of o.warnings) lines.push(`- warning, ${x.path}: ${x.message}`);
  lines.push(
    '',
    'Before the first run:',
    '- Check the gates run cleanly on the current branch.',
    '- If your plans come from tracker tickets, create the labels inflow::in-progress and inflow::done, or change them in the file.',
    '- Commit .claude/inflow.yaml and .gitignore, so the checkout is clean.',
    '- Then /inflow check, /inflow:plan, and /inflow:make.',
  );
  return lines.join('\n');
}

const SUBCOMMANDS = ['init', 'check', 'status', 'resume'] as const;
const MAIN_TOOLS = ['mcp__inflow__preview_run', 'mcp__inflow__show_plan', 'mcp__inflow__start_run', 'mcp__inflow__run_status', 'mcp__inflow__resolve'];

/** Who is making a tool call, as the guardrails see it, or null when no run is active. */
async function guardContext($: Engine, agentId: string | undefined, cwd: string): Promise<GuardContext | null> {
  const s = rt.state;
  // A run this session does not own can end without it: the active file tells.
  const { runId, root } = rt.watched ?? { runId: s?.runId, root: s?.integration.root };
  if (!rt.owned && runId && root && (await activeRunId($, root).catch(() => runId)) !== runId) return null;
  if (rt.watched) return { kind: 'main', integrationRoot: rt.watched.root, cwd };
  if (!s || isOver(s)) return null;
  const t = agentId ? m.findByAgent(s, agentId) : null;
  const pullRequests = m.prEnabled(s.config);
  if (t) {
    const stage = t.step?.kind === 'agent' ? t.step.stage : 'resolve_conflicts';
    return { kind: 'agent', worktree: worktree(s, t.iid), integrationRoot: s.integration.root, runWorktrees: runWorktrees(s), cwd: worktree(s, t.iid), stage, pullRequests, mayApprove: m.mayApprove(t) };
  }
  return { kind: 'main', integrationRoot: s.integration.root, runWorktrees: runWorktrees(s), cwd, endedAgent: pullRequests && !!agentId && s.abandonedAgents.includes(agentId) };
}

async function handle($: Engine, sub: string, rest: string[]): Promise<string> {
    const root = await repoRoot($);
    switch (sub) {
      case 'init':
        return initText(await inflow($, root, ['init', ...(rest.includes('--force') ? ['--force'] : [])]));
      case 'check': {
        const r = await inflow($, root, ['check']);
        if (r.out?.error?.kind === 'config_missing') return `There is no .claude/inflow.yaml yet. Run /inflow init to write one from what the repository holds.`;
        if (r.out?.error) return ( `inflow check failed: ${r.out.error.message}` );
        const lines = [r.out.ok ? '.claude/inflow.yaml is valid.' : `.claude/inflow.yaml has ${r.out.errors.length} problem(s):`];
        for (const x of r.out.errors) lines.push(`- ${x.path}: ${x.message}`);
        for (const x of r.out.warnings) lines.push(`- warning, ${x.path}: ${x.message}`);
        return ( lines.join('\n') );
      }
      case 'make': {
        // Reached only through the preview_run tool, which /inflow:make calls.
        const epic = rest[0] ?? null;
        await look($);
        if (rt.watched) return liveElsewhere();
        if (rt.state && !isOver(rt.state)) return `Run ${rt.state.runId} is ${rt.state.status}. Use /inflow status, or /inflow resume if it is paused.`;
        rt.planned = null; // The preview replaces the shown plan, whether or not it passes.
        const r = await preflightRun($, root, epic);
        if (r.out?.error || !r.out?.ok) {
          rt.pending = null;
          await bump($);
          return refusal(r.out);
        }
        rt.pending = { root, epic, preflight: r.out };
        await bump($);
        const shown = await openBoard($);
        return [preview(r.out, rt.pending.root), 'Tell me to start and I will call start_run, or /inflow cancel to discard the preview.', shown].filter(Boolean).join('\n\n');
      }
      case 'status': {
        await look($);
        if (rt.watched) return liveElsewhere();
        const unfinished = rt.state && !isOver(rt.state);
        const shown = unfinished || rt.pending || rt.planned ? await openBoard($) : '';
        const text = unfinished
          ? board(rt.state!)
          : rt.pending
            ? 'A run is previewed. Say to start it, or /inflow cancel to discard it.'
            : rt.planned
              ? `Plan ${rt.planned.epic} (${rt.planned.title}) is ready. Run /inflow:make to preview and start it.`
              : rt.state
                ? board(rt.state)
                : 'No workflow run in this session. Run /inflow:make to preview one.';
        return [text, shown].filter(Boolean).join('\n\n');
      }
      case 'cancel':
        return cancel($, rest.includes('--yes'));
      case 'sync-labels':
        return syncLabels($);
      case 'stop': {
        if (!rest[0]) return 'Usage: /inflow stop <bead>';
        return stopTicket($, rest[0].replace(/^#/, ''), 'command');
      }
      case 'resume':
        return ( await resume($) );
      case 'resolve': {
        const [iid, kind, ...words] = rest;
        if (!iid || !kind) return 'Usage: /inflow resolve <bead> retry|approve|goto <stage>|block|drop [text]';
        const d = parseDecision(kind, words);
        return typeof d === 'string' ? d : decide($, iid, d, 'command');
      }
      case 'drop': {
        const [iid, ...words] = rest;
        if (!iid) return 'Usage: /inflow drop <bead> [--dependents=drop|detach] [reason]';
        const d = parseDecision('drop', words);
        return typeof d === 'string' ? d : decide($, iid, d, 'command');
      }
      default:
        return ( HELP );
    }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    resetBoardNote();
    const result = await next(e);
    await $.command.register({ name: COMMAND, description: 'Controls for an inflow run (start one with /inflow:make)', argumentHint: 'init | check | status | resume | resolve | drop | stop | cancel | sync-labels' });
    const { tool } = await $.tool.register({
      name: REPORT_TOOL,
      description:
        'Report the outcome of your workflow stage. Call it exactly once, when your work for this stage is finished, then end your turn. ' +
        'The allowed outcomes are listed in your task.',
      inputSchema: {
        type: 'object',
        properties: {
          outcome: { type: 'string', description: 'One of the outcomes listed in your task, or "escalate".' },
          summary: { type: 'string', description: 'What you did, what you found, and anything the next stage must know. Saved as the note for later stages.' },
        },
        required: ['outcome', 'summary'],
      },
    });
    rt.reportTool = tool;
    for (const sub of SUBCOMMANDS) {
      await $.command.register({ name: `${COMMAND}-${sub}`, description: `Inflow: ${sub}` });
    }
    await $.command.register({ name: `${COMMAND}-sync-labels`, description: 'Inflow: retry failed tracker label writes' });
    await $.tool.register({
      name: 'preview_run',
      description:
        'Preview an inflow run of the approved beads plan: checks bd, the plan and its approval, .claude/inflow.yaml and the checkout, ' +
        'and shows the beads in dependency order. Starts nothing. Refuses, changing nothing, when there is no approved plan. ' +
        'Only /inflow:make calls this. Show the preview to the person and ask before calling start_run.',
      inputSchema: {
        type: 'object',
        properties: { epic: { type: 'string', description: 'The plan epic id, when there is more than one approved plan.' } },
      },
    });
    await $.tool.register({
      name: 'show_plan',
      description:
        'Show an approved beads plan on the Inflow board. Starts nothing and writes nothing. Refuses when the plan is not approved or changed after approval, ' +
        'or when a run is running or paused. Only /inflow:plan calls this, right after inflow plan approve.',
      inputSchema: {
        type: 'object',
        properties: { epic: { type: 'string', description: 'The plan epic id.' } },
      },
    });
    await $.tool.register({
      name: 'start_run',
      description: 'Start the run shown by the last preview_run. Only call this after the person has seen the preview and said to start.',
      inputSchema: { type: 'object', properties: {} },
    });
    await $.tool.register({
      name: 'resolve',
      description:
        'Decide what happens to an escalated or blocked bead in an inflow run. retry re-enters the stage it escalated in, with optional guidance for the agent; ' +
        'approve accepts the failed no-mistakes step the escalation names, only after ask_user and only when the person said so; ' +
        'goto sends it to the named stage (or merge); block parks it until the person decides; drop removes it from the run, keeping its branch and ' +
        'leaving it open in beads so its dependents stay blocked (when beads in the run depend on it, set dependents to drop or detach); ask_user leaves it escalated so you can ask the person. ' +
        'The first decision on an escalation wins.',
      inputSchema: {
        type: 'object',
        properties: {
          ticket: { type: 'string', description: 'The bead id, such as "app-3qj".' },
          decision: { type: 'string', enum: ['retry', 'approve', 'goto', 'block', 'drop', 'ask_user'] },
          stage: { type: 'string', description: 'For goto: the stage to enter.' },
          guidance: { type: 'string', description: 'For retry and goto: what the next agent should do differently.' },
          reason: { type: 'string', description: 'For approve, block and drop: why. For approve, in the person\'s words: it is published on the pull request.' },
          dependents: { type: 'string', enum: ['drop', 'detach'], description: 'For drop: what to do with beads that depend on this one.' },
          question: { type: 'string', description: 'For ask_user: what you will ask the person.' },
        },
        required: ['ticket', 'decision'],
      },
    });
    await $.tool.register({
      name: 'run_status',
      description: 'Show the current inflow run: each bead, its state, stage and implement model.',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
    });

    // Fetch inflow's pinned bd in the background on the first session after install. Never awaited, so a
    // slow or offline network can't delay or break the session; /inflow:plan and /inflow:make check again.
    void (async () => {
      if (!(await pluginEnv($))) return;
      const r = await inflow($, await repoRoot($), ['bd', 'ensure']);
      if (r.code === 0 && r.out?.status === 'installed') $.ui.toast(`inflow: installed bd ${r.out.version}`);
    })().catch(() => undefined);

    // A run that was active when the session started or the mod reloaded waits for /inflow resume. One that is live in
    // another session is left alone.
    if (!rt.state) {
      await look($).catch(() => undefined);
      const s = rt.state as RunState | null;
      if (rt.watched) $.ui.toast(`inflow: run ${rt.watched.runId} is live in another session.`);
      if (s && !isOver(s)) {
        await registerAgentTypes($, s.config).catch(() => undefined);
        // Only after a reload: a new session owns the run once it resumes it. A failure here must not hide the toast
        // and the board; /inflow resume saves again and gives the reason.
        if (rt.owned) await save($, s).catch(() => undefined);
        $.ui.status(statusLine(s));
        $.ui.toast(`inflow: run ${s.runId} is paused. Run /inflow resume to continue.`);
        void openBoard($, { silent: true });
      }
    }
    return result;
  });

  on('command.run', { command: COMMAND }, async ($, e) => {
    const [sub = 'help', ...rest] = e.args.trim().split(/\s+/).filter(Boolean);
    return { text: await handle($, sub, rest) };
  }).catch(($, e, next) => ({ text: `inflow: ${next.error.message ?? "the command failed"}` }));

  // Argument-free commands, for surfaces where a command can't take arguments.
  on('command.run', { command: 'inflow-init' }, async ($) => ({ text: await handle($, 'init', []) })).catch(($, e, next) => ({
    text: `inflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'inflow-check' }, async ($) => ({ text: await handle($, 'check', []) })).catch(($, e, next) => ({
    text: `inflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'inflow-status' }, async ($) => ({ text: await handle($, 'status', []) })).catch(($, e, next) => ({
    text: `inflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'inflow-resume' }, async ($) => ({ text: await handle($, 'resume', []) })).catch(($, e, next) => ({
    text: `inflow: ${next.error.message ?? 'the command failed'}`,
  }));

  // Tools for the main conversation: /inflow:make previews a run, and the model starts it when the person says so.
  on('tool.offer', { tool: MAIN_TOOLS }, ($, e) => ({ isOffered: !e.agentId })).catch(() => ({ isOffered: false }));
  on('tool.call', { tool: 'mcp__inflow__preview_run' }, async ($, e) => {
    const input = e as unknown as { epic?: unknown };
    const epic = typeof input.epic === 'string' && input.epic.trim() ? [input.epic.trim()] : [];
    return { result: await handle($, 'make', epic) };
  }).catch(($, e, next) => ({ result: `Error: ${next.error.message ?? 'preview failed'}`, isError: true }));
  on('tool.call', { tool: 'mcp__inflow__show_plan' }, async ($, e) => {
    const input = e as unknown as { epic?: unknown };
    return { result: await showPlan($, typeof input.epic === 'string' && input.epic.trim() ? input.epic.trim() : null) };
  }).catch(($, e, next) => ({ result: `Error: ${next.error.message ?? 'show_plan failed'}`, isError: true }));
  on('tool.call', { tool: 'mcp__inflow__start_run' }, async ($) => ({ result: await startRun($) })).catch(($, e, next) => ({
    result: `Error: ${next.error.message ?? 'start failed'}`,
    isError: true,
  }));
  on('tool.call', { tool: 'mcp__inflow__run_status' }, async ($) => ({ result: await handle($, 'status', []) })).catch(($, e, next) => ({
    result: `Error: ${next.error.message ?? 'status failed'}`,
    isError: true,
  }));

  on('tool.call', { tool: 'mcp__inflow__resolve' }, async ($, e) => {
    const i = e as unknown as { ticket?: unknown; decision?: unknown; stage?: unknown; guidance?: unknown; reason?: unknown; dependents?: unknown; question?: unknown };
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const ticket = str(i.ticket) ?? (typeof i.ticket === 'number' ? String(i.ticket) : undefined);
    if (!ticket) return { result: 'Error: ticket is required.', isError: true };
    let d: Decision;
    switch (i.decision) {
      case 'retry':
        d = { kind: 'retry', guidance: str(i.guidance) };
        break;
      case 'approve':
        d = { kind: 'approve', reason: str(i.reason) };
        break;
      case 'goto':
        if (!str(i.stage)) return { result: 'Error: goto needs a stage.', isError: true };
        d = { kind: 'goto', stage: str(i.stage)!, guidance: str(i.guidance) };
        break;
      case 'block':
        d = { kind: 'block', reason: str(i.reason) };
        break;
      case 'drop': {
        const dep = str(i.dependents);
        if (dep && dep !== 'drop' && dep !== 'detach') return { result: 'Error: dependents must be drop or detach.', isError: true };
        d = { kind: 'drop', dependents: dep as 'drop' | 'detach' | undefined, reason: str(i.reason) };
        break;
      }
      case 'ask_user':
        d = { kind: 'ask_user', question: str(i.question) };
        break;
      default:
        return { result: 'Error: decision must be retry, approve, goto, block, drop or ask_user.', isError: true };
    }
    const message = await decide($, ticket, d, 'main');
    return { result: d.kind === 'ask_user' ? `${message} Ask the person now, then call resolve with their decision.` : message };
  }).catch(($, e, next) => ({ result: `Error: ${next.error.message ?? 'resolve failed'}`, isError: true }));

  // Git guardrails, for workflow agents always and for the main conversation while a run is active.
  on('tool.call', { tool: ['Bash', 'Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const cwd = await $.session.cwd();
    const ctx = await guardContext($, e.agentId, cwd);
    if (!ctx) return next(e);
    const input = e as unknown as { tool: string; command?: string; file_path?: string; notebook_path?: string };
    const reason =
      input.tool === 'Bash'
        ? await checkBashIn(input.command ?? '', ctx, e.agentId ? null : cwd, (folders) => isOtherRepo($, ctx.integrationRoot, folders))
        : checkEdit(input.file_path ?? input.notebook_path ?? '', ctx);
    return reason ? { deny: reason } : next(e);
  }).catch(($, e, next) => ({ deny: `inflow guardrail failed: ${next.error.message ?? 'unknown error'}` }));

  on('ui.render', { component: 'Pane', requestId: 'inflow-board' }, ($, e) => renderBoard($, e));

  on('command.run', { command: 'inflow-sync-labels' }, async ($) => ({ text: await handle($, 'sync-labels', []) })).catch(($, e, next) => ({
    text: `inflow: ${next.error.message ?? 'the command failed'}`,
  }));

  // The report tool: only workflow agents see it, and it only accepts the outcomes of the agent's stage.
  on('tool.offer', { tool: REPORT_FULL }, ($, e) => ({
    isOffered: !!e.agentId && (!!e.subagentType?.startsWith(AGENT_PREFIX) || (!!rt.state && !!m.findByAgent(rt.state, e.agentId))),
  })).catch(() => ({ isOffered: false }));

  on('tool.call', { tool: REPORT_FULL }, async ($, e) => {
    const input = e as unknown as { outcome?: unknown; summary?: unknown; agentId?: string };
    const agentId = input.agentId;
    const outcome = typeof input.outcome === 'string' ? input.outcome.trim() : '';
    const summary = typeof input.summary === 'string' ? input.summary : '';
    const s = rt.state;
    const t = s && agentId ? m.findByAgent(s, agentId) : null;
    if (!s || !rt.owned || !agentId || !t) return { result: 'Error: this agent is not running a workflow step.', isError: true };
    const step = t.step!;
    const stage = step.kind === 'agent' ? step.stage : 'resolve_conflicts';
    const visit = step.kind === 'agent' || step.kind === 'resolve' ? step.visit : 0;
    const dir = handoffDir(s, t.iid);
    const file = `${dir}/${stage}-${visit}.md`;
    const error = await mutate($, (st) => m.recordReport(st, agentId, { outcome, summary, file }), { held: true });
    if (error) return { result: `Error: ${error}. Call the tool again with a valid outcome.`, isError: true };
    await $.fs.write(file, `# ${t.ref} ${stage}, visit ${visit}: ${outcome}\n\n${summary.trim()}\n`);
    return { result: `Recorded outcome "${outcome}". End your turn now.` };
  }).catch(() => ({ result: 'Error: the workflow could not record this report. End your turn.', isError: true }));

  // Keep the workflow's agent types out of the main conversation's Agent tool.
  on('agent.offer', ($, e, next) => (e.agent.startsWith(AGENT_PREFIX) ? { isOffered: false } : next(e))).catch(($, e, next) =>
    e.agent.startsWith(AGENT_PREFIX) ? { isOffered: false } : next(e),
  );

  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    // A save failure nobody could be told about from a tool call.
    void sendSaveNotice($);
    const agentId = e.agentId;
    if (agentId && rt.state && rt.owned) {
      rt.timers[agentId]?.cancel();
      delete rt.timers[agentId];
      void mutate($, (s, now) => m.onAgentFinished(s, agentId, now, e.reason === 'answer'));
    }
    return result;
  });
};

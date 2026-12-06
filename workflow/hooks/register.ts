import type { EngineInterface as Engine, Register } from 'claude-code';
import * as m from './core/machine.ts';
import { checkBash, checkEdit, type GuardContext } from './core/guard.ts';
import { handoffDir, REPORT_TOOL, worktree } from './core/prompt.ts';
import { repoRoot } from './core/root.ts';
import { newTicket, type Decision, type RunState } from './core/state.ts';
import { activeFile, board, loadActive, mkdirs, mutate, registerAgentTypes, rt, save, statusLine, wf, wfError } from './runtime.ts';
import { cancelPreview, decide, resume, startRun, stopTicket, syncLabels } from './actions.ts';
import { renderBoard } from './board.tsx';
import { bump, openBoard } from './board-state.ts';

const COMMAND = 'workflow';
const REPORT_FULL = 'mcp__workflow__report';
const AGENT_PREFIX = 'workflow:';

const HELP = `Usage:
  /workflow init [--force]   write .claude/workflow.yaml from what the repository holds
  /workflow check
  /workflow run <tickets> [--after A:B] [--ignore-edge A:B] [--yes]
  /workflow start      start the run previewed by /workflow run
  /workflow status
  /workflow resume     continue a run after a restart or reload
  /workflow resolve <ticket> retry [guidance]
  /workflow resolve <ticket> goto <stage> [guidance]
  /workflow resolve <ticket> block [reason]
  /workflow drop <ticket> [--dependents=drop|detach] [reason]
  /workflow stop <ticket>      stop an active ticket and escalate it
  /workflow cancel     discard a previewed run
  /workflow sync-labels   retry failed tracker label writes`;

/** Words after the ticket, as a decision. */
function parseDecision(kind: string, words: string[]): Decision | string {
  const text = (ws: string[]) => ws.join(' ').trim() || undefined;
  switch (kind) {
    case 'retry':
      return { kind: 'retry', guidance: text(words) };
    case 'goto':
      if (!words[0]) return 'Name the stage, for example /workflow resolve 12 goto implement';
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
      return `Unknown decision "${kind}". Use retry, goto <stage>, block or drop.`;
  }
}

function parseRunArgs(words: string[]) {
  const tickets: string[] = [];
  const after: string[] = [];
  const ignoreEdges: string[] = [];
  let yes = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === '--yes' || w === '-y') yes = true;
    else if (w === '--after') after.push(words[++i] ?? '');
    else if (w === '--ignore-edge') ignoreEdges.push(words[++i] ?? '');
    else tickets.push(...w.split(',').filter(Boolean));
  }
  return { tickets, after, ignoreEdges, yes };
}

function preview(p: any): string {
  const g = p.graph;
  const lines = [`Ready to run ${g.tickets.length} ticket(s) into ${p.integration.branch} (${p.tracker.provider}: ${p.tracker.project}).`, ''];
  for (const t of g.tickets) {
    const deps = t.dependsOn.map((d: any) => `${d.ref} (${d.sources.join(', ')})`).join(', ');
    lines.push(`- ${t.ref} ${t.title}${deps ? `, after ${deps}` : ''}`);
  }
  lines.push('', `Starts now: ${g.tickets.filter((t: any) => g.ready.includes(t.key)).map((t: any) => t.ref).join(', ')}`);
  for (const w of p.warnings) lines.push(`Warning: ${w}`);
  return lines.join('\n');
}

/** What /workflow init wrote, and what the person should review. */
function initText(r: { out: any }): string {
  const o = r.out;
  if (o?.error?.kind === 'config_exists') return '.claude/workflow.yaml already exists. Run /workflow init --force to replace it, or /workflow check to validate it.';
  if (o?.error) return `workflow init failed: ${o.error.message}`;
  const lines = [`${o.overwritten ? 'Replaced' : 'Wrote'} .claude/workflow.yaml.`, '', 'Gates (every one must pass before a ticket merges):'];
  if (o.placeholderGate) lines.push('- test: a placeholder that always fails. No test command was found, so set one before running.');
  for (const g of o.gates) lines.push(`- ${g.name}: ${g.run}   (from ${g.source})`);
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
    '- Create the tracker labels workflow::in-progress and workflow::done, or change them in the file.',
    '- Commit .claude/workflow.yaml and .gitignore, so the checkout is clean.',
    '- Then /workflow check, and /workflow run <tickets>.',
  );
  return lines.join('\n');
}

const SUBCOMMANDS = ['init', 'check', 'start', 'status', 'resume'] as const;
const MAIN_TOOLS = ['mcp__workflow__preview_run', 'mcp__workflow__start_run', 'mcp__workflow__run_status', 'mcp__workflow__resolve'];

/** Who is making a tool call, as the guardrails see it, or null when no run is active. */
function guardContext(agentId: string | undefined, cwd: string): GuardContext | null {
  const s = rt.state;
  if (!s || s.status === 'complete') return null;
  const t = agentId ? m.findByAgent(s, agentId) : null;
  if (t) return { kind: 'agent', worktree: worktree(s, t.iid), integrationRoot: s.integration.root, cwd: worktree(s, t.iid) };
  return { kind: 'main', integrationRoot: s.integration.root, cwd };
}

async function handle($: Engine, sub: string, rest: string[]): Promise<string> {
    const root = await repoRoot($);
    switch (sub) {
      case 'init':
        return initText(await wf($, root, ['init', ...(rest.includes('--force') ? ['--force'] : [])]));
      case 'check': {
        const r = await wf($, root, ['check']);
        if (r.out?.error?.kind === 'config_missing') return `There is no .claude/workflow.yaml yet. Run /workflow init to write one from what the repository holds.`;
        if (r.out?.error) return ( `workflow check failed: ${r.out.error.message}` );
        const lines = [r.out.ok ? '.claude/workflow.yaml is valid.' : `.claude/workflow.yaml has ${r.out.errors.length} problem(s):`];
        for (const x of r.out.errors) lines.push(`- ${x.path}: ${x.message}`);
        for (const x of r.out.warnings) lines.push(`- warning, ${x.path}: ${x.message}`);
        return ( lines.join('\n') );
      }
      case 'run': {
        const args = parseRunArgs(rest);
        if (!args.tickets.length) return ( 'Name at least one ticket, for example /workflow run 12 15 19' );
        const r = await wf($, root, ['preflight', '--tickets', args.tickets.join(','), ...args.after.flatMap((x) => ['--after', x]), ...args.ignoreEdges.flatMap((x) => ['--ignore-edge', x])]);
        if (r.out?.error) return ( `Preflight could not run: ${r.out.error.message}` );
        if (!r.out.ok) return ( ['Preflight found problems, so nothing was started:', ...r.out.problems.map((x: string) => `- ${x}`)].join('\n') );
        rt.pending = { root, ...args, preflight: r.out };
        await bump($);
        const shown = await openBoard($);
        if (args.yes) return ( await startRun($) );
        return [preview(r.out), 'Run /workflow-start (or /workflow start) to begin, or press Start on the Workflow board.', shown].filter(Boolean).join('\n\n');
      }
      case 'start':
        return ( await startRun($) );
      case 'status': {
        const shown = await openBoard($);
        return [rt.state ? board(rt.state) : rt.pending ? 'A run is previewed: press Start on the Workflow board, or run /workflow-start.' : 'No workflow run in this session.', shown].filter(Boolean).join('\n\n');
      }
      case 'cancel':
        return cancelPreview($);
      case 'sync-labels':
        return syncLabels($);
      case 'stop': {
        if (!rest[0]) return 'Usage: /workflow stop <ticket>';
        return stopTicket($, rest[0].replace(/^#/, ''), 'command');
      }
      case 'resume':
        return ( await resume($) );
      case 'resolve': {
        const [iid, kind, ...words] = rest;
        if (!iid || !kind) return 'Usage: /workflow resolve <ticket> retry|goto <stage>|block|drop [text]';
        const d = parseDecision(kind, words);
        return typeof d === 'string' ? d : decide($, iid, d, 'command');
      }
      case 'drop': {
        const [iid, ...words] = rest;
        if (!iid) return 'Usage: /workflow drop <ticket> [--dependents=drop|detach] [reason]';
        const d = parseDecision('drop', words);
        return typeof d === 'string' ? d : decide($, iid, d, 'command');
      }
      default:
        return ( HELP );
    }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e);
    await $.command.register({ name: COMMAND, description: 'Run a batch of tickets through .claude/workflow.yaml', argumentHint: 'init | check | run <tickets> | start | status | resume | resolve | drop | stop | cancel | sync-labels' });
    const { tool } = await $.tool.register({
      name: REPORT_TOOL,
      description:
        'Report the outcome of your workflow stage. Call it exactly once, when your work for this stage is finished, then end your turn. ' +
        'The allowed outcomes are listed in your task.',
      inputSchema: {
        type: 'object',
        properties: {
          outcome: { type: 'string', description: 'One of the outcomes listed in your task, or "escalate".' },
          summary: { type: 'string', description: 'One paragraph: what you did, what you found, and anything the next stage must know.' },
        },
        required: ['outcome', 'summary'],
      },
    });
    rt.reportTool = tool;
    for (const sub of SUBCOMMANDS) {
      await $.command.register({ name: `${COMMAND}-${sub}`, description: `Workflow: ${sub}` });
    }
    await $.command.register({ name: `${COMMAND}-sync-labels`, description: 'Workflow: retry failed tracker label writes' });
    await $.tool.register({
      name: 'preview_run',
      description:
        'Check a batch of tracker tickets against .claude/workflow.yaml and show the run preview: the dependency graph and which tickets start first. ' +
        'Starts nothing. Show the preview to the person and ask before calling start_run.',
      inputSchema: {
        type: 'object',
        properties: {
          tickets: { type: 'array', items: { type: 'string' }, description: 'Ticket numbers or references, such as "12", "#12" or an issue URL.' },
          after: { type: 'array', items: { type: 'string' }, description: 'Extra ordering for this run, as "A:B" meaning A waits for B.' },
          ignore_edges: { type: 'array', items: { type: 'string' }, description: 'Dependencies to ignore for this run, as "A:B".' },
        },
        required: ['tickets'],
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
        'Decide what happens to an escalated or blocked workflow ticket. retry re-enters the stage it escalated in, with optional guidance for the agent; ' +
        'goto sends it to the named stage (or merge); block parks it until the person decides; drop removes it from the run, keeping its branch ' +
        '(when other tickets depend on it, set dependents to drop or detach); ask_user leaves it escalated so you can ask the person. ' +
        'The first decision on an escalation wins.',
      inputSchema: {
        type: 'object',
        properties: {
          ticket: { type: 'string', description: 'The ticket number, such as "12".' },
          decision: { type: 'string', enum: ['retry', 'goto', 'block', 'drop', 'ask_user'] },
          stage: { type: 'string', description: 'For goto: the stage to enter.' },
          guidance: { type: 'string', description: 'For retry and goto: what the next agent should do differently.' },
          reason: { type: 'string', description: 'For block and drop: why.' },
          dependents: { type: 'string', enum: ['drop', 'detach'], description: 'For drop: what to do with tickets that depend on this one.' },
          question: { type: 'string', description: 'For ask_user: what you will ask the person.' },
        },
        required: ['ticket', 'decision'],
      },
    });
    await $.tool.register({
      name: 'run_status',
      description: 'Show the current workflow run: each ticket, its state and stage.',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
    });

    // A run that was active when the session started or the mod reloaded waits for /workflow resume.
    if (!rt.state) {
      const s = await loadActive($, await repoRoot($)).catch(() => null);
      if (s && s.status !== 'complete') {
        s.status = 'paused';
        rt.state = s;
        await registerAgentTypes($, s.config).catch(() => undefined);
        await save($, s);
        $.ui.status(statusLine(s));
        $.ui.toast(`workflow: run ${s.runId} is paused. Run /workflow resume to continue.`);
        void openBoard($);
      }
    }
    return result;
  });

  on('command.run', { command: COMMAND }, async ($, e) => {
    const [sub = 'help', ...rest] = e.args.trim().split(/\s+/).filter(Boolean);
    return { text: await handle($, sub, rest) };
  }).catch(($, e, next) => ({ text: `workflow: ${next.error.message ?? "the command failed"}` }));

  // Argument-free commands, for surfaces where a command can't take arguments.
  on('command.run', { command: 'workflow-init' }, async ($) => ({ text: await handle($, 'init', []) })).catch(($, e, next) => ({
    text: `workflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'workflow-check' }, async ($) => ({ text: await handle($, 'check', []) })).catch(($, e, next) => ({
    text: `workflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'workflow-start' }, async ($) => ({ text: await handle($, 'start', []) })).catch(($, e, next) => ({
    text: `workflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'workflow-status' }, async ($) => ({ text: await handle($, 'status', []) })).catch(($, e, next) => ({
    text: `workflow: ${next.error.message ?? 'the command failed'}`,
  }));
  on('command.run', { command: 'workflow-resume' }, async ($) => ({ text: await handle($, 'resume', []) })).catch(($, e, next) => ({
    text: `workflow: ${next.error.message ?? 'the command failed'}`,
  }));

  // Tools for the main conversation: the person names tickets in chat and the model previews and starts the run.
  on('tool.offer', { tool: MAIN_TOOLS }, ($, e) => ({ isOffered: !e.agentId })).catch(() => ({ isOffered: false }));
  on('tool.call', { tool: 'mcp__workflow__preview_run' }, async ($, e) => {
    const input = e as unknown as { tickets?: unknown; after?: unknown; ignore_edges?: unknown };
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\s,]+/) : []).filter(Boolean);
    const words = [...list(input.tickets), ...list(input.after).flatMap((x) => ['--after', x]), ...list(input.ignore_edges).flatMap((x) => ['--ignore-edge', x])];
    return { result: await handle($, 'run', words) };
  }).catch(($, e, next) => ({ result: `Error: ${next.error.message ?? 'preview failed'}`, isError: true }));
  on('tool.call', { tool: 'mcp__workflow__start_run' }, async ($) => ({ result: await handle($, 'start', []) })).catch(($, e, next) => ({
    result: `Error: ${next.error.message ?? 'start failed'}`,
    isError: true,
  }));
  on('tool.call', { tool: 'mcp__workflow__run_status' }, async ($) => ({ result: await handle($, 'status', []) })).catch(($, e, next) => ({
    result: `Error: ${next.error.message ?? 'status failed'}`,
    isError: true,
  }));

  on('tool.call', { tool: 'mcp__workflow__resolve' }, async ($, e) => {
    const i = e as unknown as { ticket?: unknown; decision?: unknown; stage?: unknown; guidance?: unknown; reason?: unknown; dependents?: unknown; question?: unknown };
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const ticket = str(i.ticket) ?? (typeof i.ticket === 'number' ? String(i.ticket) : undefined);
    if (!ticket) return { result: 'Error: ticket is required.', isError: true };
    let d: Decision;
    switch (i.decision) {
      case 'retry':
        d = { kind: 'retry', guidance: str(i.guidance) };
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
        return { result: 'Error: decision must be retry, goto, block, drop or ask_user.', isError: true };
    }
    const message = await decide($, ticket, d, 'main');
    return { result: d.kind === 'ask_user' ? `${message} Ask the person now, then call resolve with their decision.` : message };
  }).catch(($, e, next) => ({ result: `Error: ${next.error.message ?? 'resolve failed'}`, isError: true }));

  // Git guardrails, for workflow agents always and for the main conversation while a run is active.
  on('tool.call', { tool: ['Bash', 'Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const ctx = guardContext(e.agentId, await $.session.cwd());
    if (!ctx) return next(e);
    const input = e as unknown as { tool: string; command?: string; file_path?: string; notebook_path?: string };
    const reason =
      input.tool === 'Bash'
        ? checkBash(input.command ?? '', ctx)
        : checkEdit(input.file_path ?? input.notebook_path ?? '', ctx);
    return reason ? { deny: reason } : next(e);
  }).catch(($, e, next) => ({ deny: `workflow guardrail failed: ${next.error.message ?? 'unknown error'}` }));

  on('ui.render', { component: 'Pane', requestId: 'workflow-board' }, ($, e) => renderBoard($, e));

  on('command.run', { command: 'workflow-sync-labels' }, async ($) => ({ text: await handle($, 'sync-labels', []) })).catch(($, e, next) => ({
    text: `workflow: ${next.error.message ?? 'the command failed'}`,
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
    if (!s || !agentId || !t) return { result: 'Error: this agent is not running a workflow step.', isError: true };
    const step = t.step!;
    const stage = step.kind === 'agent' ? step.stage : 'resolve_conflicts';
    const visit = step.kind === 'agent' || step.kind === 'resolve' ? step.visit : 0;
    const dir = handoffDir(s, t.iid);
    const file = `${dir}/${stage}-${visit}.md`;
    const error = await mutate($, (st) => m.recordReport(st, agentId, { outcome, summary, file }));
    if (error) return { result: `Error: ${error}. Call the tool again with a valid outcome.`, isError: true };
    await mkdirs($, dir);
    await $.fs.write(file, `# ${t.ref} ${stage}, visit ${visit}: ${outcome}\n\n${summary.trim()}\n`);
    return { result: `Recorded outcome "${outcome}". End your turn now.` };
  }).catch(() => ({ result: 'Error: the workflow could not record this report. End your turn.', isError: true }));

  // Keep the workflow's agent types out of the main conversation's Agent tool.
  on('agent.offer', ($, e, next) => (e.agent.startsWith(AGENT_PREFIX) ? { isOffered: false } : next(e))).catch(($, e, next) =>
    e.agent.startsWith(AGENT_PREFIX) ? { isOffered: false } : next(e),
  );

  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    const agentId = e.agentId;
    if (agentId && rt.state) {
      rt.timers[agentId]?.cancel();
      delete rt.timers[agentId];
      void mutate($, (s, now) => m.onAgentFinished(s, agentId, now));
    }
    return result;
  });
};

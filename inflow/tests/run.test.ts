import { expect, test } from 'claude-code/testing'

// The test runner has timers; the mod's environment types don't declare them.
declare const setTimeout: (fn: () => void, ms: number) => unknown

const CONFIG = {
  version: 1,
  defaults: { model: 'sonnet', effort: 'medium', maxParallel: 2, stageTimeoutMs: 1_800_000, maxVisits: 5 },
  tracker: { provider: 'auto', labels: { inProgress: 'ip', done: 'done' } },
  worktree: { root: '.claude/worktrees', setup: null, teardown: null },
  branchPrefix: 'inflow',
  gates: { test: { name: 'test', run: 'true', timeoutMs: 600_000 } },
  start: 'implement',
  stages: {
    // No model set: each bead's own model applies to implement.
    implement: { kind: 'agent', name: 'implement', mission: 'Do {{bead.id}} in {{worktree}}', model: 'sonnet', modelSet: false, effort: 'high', tools: ['Read', 'Edit'], timeoutMs: 1_800_000, maxVisits: 5, onExhausted: 'escalate', next: 'verify', outcomes: null },
    verify: { kind: 'gate', name: 'verify', gates: ['test'], outcomes: { pass: 'merge', fail: 'implement' }, timeoutMs: 1_800_000, maxVisits: 3, onExhausted: 'escalate' },
  },
  merge: { requiredGates: ['test'], onGateFail: 'implement', message: 'Merge {{bead.id}}' },
  pullRequests: { enabled: false, replaces: null, ciTimeoutMs: 1_800_000 },
  resolveConflicts: { model: 'sonnet', effort: 'high', mission: 'Resolve', timeoutMs: 1_800_000, maxVisits: 2 },
}

/** What `inflow make preflight` prints for an approved plan of two beads, app-2 after app-1. */
const PREFLIGHT = {
  ok: true,
  next: null,
  problems: [],
  warnings: [],
  integration: { root: '/repo', branch: 'main', head: 'h0' },
  epic: { id: 'app-e1', title: 'Blocks' },
  beads: [
    { id: 'app-1', title: 'One', dependsOn: [], model: 'haiku', modelReason: 'mechanical', ticket: 'group/app#1', ticketUrl: 'u1', status: 'open' },
    { id: 'app-2', title: 'Two', dependsOn: ['app-1'], model: 'sonnet', modelReason: 'normal', ticket: 'group/app#2', ticketUrl: 'u2', status: 'open' },
  ],
  ready: ['app-1'],
  excluded: [],
  tickets: [
    { key: 'group/app#1', url: 'u1', beads: ['app-1'], openElsewhere: false },
    { key: 'group/app#2', url: 'u2', beads: ['app-2'], openElsewhere: false },
  ],
  tracker: null,
  config: CONFIG,
  configErrors: [],
}

/** What `inflow plan show` prints for the same approved plan. */
const PLAN_SHOW: any = {
  ok: true,
  epic: 'app-e1',
  approved: true,
  problems: [],
  text: '',
  branch: 'main',
  order: ['app-1', 'app-2', 'app-3', 'app-4'],
  plan: {
    epic: { id: 'app-e1', title: 'Blocks' },
    beads: [
      { id: 'app-4', title: 'Four', status: 'closed', labels: ['inflow:dropped'] },
      { id: 'app-3', title: 'Three', status: 'closed', labels: [] },
      { id: 'app-2', title: 'Two', status: 'in_progress', labels: [] },
      { id: 'app-1', title: 'One', status: 'open', labels: [] },
    ],
  },
}
const showPlan = ($: any, epic?: string) => $.tool.call({ tool: 'mcp__inflow__show_plan', ...(epic ? { epic } : {}) })

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise<void>((r) => setTimeout(() => r(), 10))
}

type Harness = {
  inflowCalls: string[]
  inflowArgv: string[][]
  files: Map<string, string>
  spawned: { prompt: string; cwd: string; subagentType: string; model?: string }[]
  registeredAgents: any[]
  notices: string[]
  /** Texts sent to the main conversation with prompt.submit. */
  prompts: string[]
  /** How many times the board was closed. */
  closed: number
  /** How many times the board was opened. */
  opened: number
  /** What `git rev-parse HEAD` answers in a worktree; undefined keeps the default answer. */
  head?: string
  /** Answers a git call, by its argv, with stdout; undefined keeps the default answer. */
  git?: (argv: string[]) => string | undefined
  /** Milliseconds a call waits before it answers, keyed like inflowCalls (`git cleanup app-1`). */
  delays?: Record<string, number>
  /** How many writes of a state.json fail before they work again. */
  failSaves?: number
  /** Every toast, as JSON. */
  toasts?: string[]
  /** Writing the active file fails. */
  failActive?: boolean
  /** Calls that cannot be spawned, keyed like inflowCalls. */
  failSpawns?: string[]
  /** What $.agent.list() answers. */
  agents: { id: string; type: string; description: string; status: string }[]
  /** Other processes that exist, by number, with what ps says they started at. This session is 100. */
  procs: Record<string, string>
  /** ps is missing. */
  noPs?: boolean
  /** The time limit of each timer set. */
  timers: number[]
  /** Every path written, renamed to or removed. */
  changed: string[]
  /** Runs just before a write with ifVersion, as another session would. */
  beforeClaim?: () => void
}

const liveAgent = (id: string, description = 'app-1 implement', status = 'running') => ({ id, type: 'inflow:stage-implement', description, status })

/** Stand-ins for everything beneath the mod. inflow answers come from `answers`, keyed by command. */
function engine(on: any, answers: Record<string, unknown> = {}): Harness {
  const h: Harness = { inflowCalls: [], inflowArgv: [], files: new Map(), spawned: [], registeredAgents: [], notices: [], prompts: [], closed: 0, opened: 0, agents: [liveAgent('ag-1'), liveAgent('ag-2', 'app-2 implement')], procs: {}, timers: [], changed: [] }
  let merges = 0
  let now = Date.UTC(2026, 11, 3, 12, 0, 0)
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('tool.register', (_: unknown, e: any) => ({ value: { tool: `mcp__inflow__${e.name}` } }))
  on('agent.register', (_: unknown, e: any) => {
    h.registeredAgents.push(e)
    return { value: { agent: `inflow:${e.name}` } }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('clock.now', () => ({ value: now++ }))
  on('clock.after', (_: unknown, e: any) => {
    h.timers.push(e.ms)
    return { value: { cancel() {} } }
  })
  on('agent.list', () => ({ value: h.agents }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '100', CLAUDE_CODE_SESSION_ID: 'me' } }))
  // The session is in a linked worktree, /repo: the engine's session.repo() answers the main checkout there.
  on('session.repo', () => ({ value: { root: '/main-checkout', remote: null, internal: false, name: null } }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.append', (_: unknown, e: any, next: any) => {
    h.notices.push(e.message.content.map((c: any) => c.text).join(''))
    return next(e)
  })
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_: unknown, e: any) => {
    ;(h.toasts ??= []).push(JSON.stringify(e))
    return { value: undefined }
  })
  // answers['prompt.submit']: 'hang' never settles, 'fail' rejects, 'drop' answers { drop }.
  on('prompt.submit', async (_: unknown, e: any) => {
    h.prompts.push(e.text)
    if (answers['prompt.submit'] === 'hang') await new Promise(() => {})
    if (answers['prompt.submit'] === 'fail') throw new Error('no session')
    if (answers['prompt.submit'] === 'drop') return { drop: 'busy' }
    return { text: e.text }
  })
  on('ui.close', () => {
    h.closed++
    return { value: undefined }
  })
  on('ui.open', () => {
    h.opened++
    return { value: answers['ui.open'] ?? { isPlaced: true } }
  })
  /** A number that follows the content; 0 for no file. */
  const version = (path: string) => [...(h.files.get(path) ?? '')].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1_000_003, 0)
  on('fs.exists', (_: unknown, e: any) => ({ value: h.files.has(e.path ?? e) }))
  on('clock.sleep', () => ({ value: undefined }))
  on('fs.write', (_: unknown, e: any) => {
    if (String(e.path).endsWith('state.json.tmp') && (h.failSaves ?? 0) > 0) {
      h.failSaves!--
      throw new Error('disk full')
    }
    if (h.failActive && String(e.path).endsWith('/active')) throw new Error('disk full')
    if (e.ifVersion !== undefined) {
      h.beforeClaim?.()
      if (version(e.path) !== e.ifVersion) return { value: { isSet: false, version: version(e.path) } }
    }
    h.files.set(e.path, e.text)
    h.changed.push(e.path)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version(e.path) } }
  })
  on('fs.stat', (_: unknown, e: any) => ({ value: { kind: 'file', size: 1, mtimeMs: 1, isLink: false, version: version(e.path) } }))
  on('fs.rename', (_: unknown, e: any) => {
    h.files.set(e.to, h.files.get(e.from)!)
    h.files.delete(e.from)
    h.changed.push(e.to)
    return { value: undefined }
  })
  on('fs.read', (_: unknown, e: any) => ({ value: h.files.get(e.path) ?? '' }))
  on('fs.remove', (_: unknown, e: any) => {
    h.files.delete(e.path ?? e)
    h.changed.push(e.path ?? e)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  // Core sets a spawned agent's id, so a stand-in can only record the request.
  on('agent.spawn', (_: unknown, e: any) => {
    h.spawned.push({ prompt: e.prompt, cwd: e.cwd, subagentType: e.subagentType ?? e.subagent_type, model: e.model })
    return { model: 'opus' }
  })
  const exit = (exitCode: number, stdout = '') => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('process.run', (_: unknown, e: any) => {
    const procs: Record<string, string> = { '100': 'Thu Dec  3 11:00:00 2026', ...h.procs }
    if (e.argv[0] === 'ps') {
      expect(e.init.env).toEqual({ LC_ALL: 'C', TZ: 'UTC' })
      if (h.noPs) return exit(127)
      const started = procs[e.argv.at(-1)]
      return started ? exit(0, `${started}\n`) : exit(1)
    }
    if (e.argv[0] === '/bin/sh') return exit(procs[e.argv[2].split(' ').at(-1)] ? 0 : 1)
    expect(e.init.cwd).toBe('/')
    const head = e.argv.includes('rev-parse') && e.argv.includes('HEAD') && h.head !== undefined ? `${h.head}\n` : undefined
    return exit(0, h.git?.(e.argv) ?? head ?? (e.argv[0] === 'git' ? '/repo\n' : 'v24\n'))
  })
  on('process.spawn', async function* (_: unknown, e: any) {
    const argv: string[] = e.argv
    const args = argv.slice(2, argv.indexOf('--repo'))
    expect(argv[argv.indexOf('--repo') + 1]).toBe('/repo')
    // Not the session's folder, which can be deleted.
    expect(e.cwd).toBe('/repo')
    const cmd = ['check', 'init'].includes(args[0]!) ? args[0]! : `${args[0]} ${args[1]}`
    const flag = args.includes('--bead') ? '--bead' : args.includes('--ticket') ? '--ticket' : null
    const id = flag ? ` ${args[args.indexOf(flag) + 1]}` : ''
    h.inflowCalls.push(`${cmd}${id}`)
    h.inflowArgv.push(args)
    if (h.failSpawns?.includes(`${cmd}${id}`)) throw new Error('spawn failed')
    const wait = h.delays?.[`${cmd}${id}`]
    if (wait) await new Promise<void>((r) => setTimeout(() => r(), wait))
    const defaults: Record<string, unknown> = {
      'make preflight': PREFLIGHT,
      'make start': { ok: true },
      'plan show': PLAN_SHOW,
      'make finish': { ok: true, cleared: true, epicClosed: true },
      check: { ok: true, errors: [], warnings: [], config: CONFIG },
      'beads fetch': { ok: true },
      'beads claim': { ok: true },
      'beads close': { ok: true },
      'beads drop': { ok: true },
      'beads detach': { ok: true },
      'beads sync': { ok: true, corrected: [] },
      'tracker label': { ok: true },
      'git start': { ok: true, status: 'started' },
      'git gate': { ok: true, status: 'pass', results: [], failure: null },
      'git cleanup': { ok: true },
      'git reconcile': { ok: true, consistent: true, problems: [] },
      'pr evidence': { ok: true, status: 'ok', number: 7, commentId: 1, created: true },
    }
    // An array answers call by call (the last one repeats).
    const given = Array.isArray(answers[cmd]) ? (answers[cmd] as unknown[])[Math.min(h.inflowCalls.filter((c) => c === cmd || c.startsWith(`${cmd} `)).length - 1, (answers[cmd] as unknown[]).length - 1)] : answers[cmd]
    const out = cmd === 'git merge' && !answers[cmd] ? { ok: true, status: 'merged', commit: `c${++merges}` } : (given ?? defaults[cmd])
    const code = out && !(['git cleanup', 'pr evidence'].includes(cmd) && (out as any).ok === false) ? 0 : 1
    yield { stream: 'stdout', text: JSON.stringify(out ?? { ok: false, error: { kind: 'x', message: `unexpected ${cmd}` } }) }
    return { value: { code, signal: null } }
  })
  return h
}

const start = (cwd = '/repo') => ({ cwd, surface: 'terminal', isInteractive: true })
const preview = ($: any) => $.tool.call({ tool: 'mcp__inflow__preview_run' })
const startRun = ($: any) => $.tool.call({ tool: 'mcp__inflow__start_run' })

test('make previews the approved plan; start begins the first ready bead with its stage settings and its own model', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  const previewed = await preview($)
  expect(previewed.result).toContain('Ready to run plan app-e1 (Blocks): 2 bead(s) into main.')
  // The session's own linked worktree, not the main checkout.
  expect(previewed.result).toContain('Checkout: /repo (branch main)')
  expect(previewed.result).not.toContain('/main-checkout')
  expect(previewed.result).toContain('- app-2 Two [sonnet], after app-1 (u2)')
  expect(previewed.result).toContain('Tell me to start and I will call start_run')
  expect(h.inflowCalls).toEqual(['make preflight'])

  const started = await startRun($)
  expect(started.result).toContain('Started run 20261203-120000 on plan app-e1 (Blocks)')
  await settle()

  const implement = h.registeredAgents.find((a) => a.name === 'stage-implement')
  expect(implement.model).toBe('sonnet')
  expect(implement.effort).toBe('high')
  expect(implement.tools).toEqual(['Read', 'Edit', 'mcp__inflow__report'])
  expect(h.registeredAgents.find((a) => a.name === 'resolve-conflicts').tools).toBeUndefined()

  // The preflight runs again at start; the bead is read, claimed in beads, its ticket labelled, then its worktree made.
  expect(h.inflowCalls).toEqual(['make preflight', 'make preflight', 'make start', 'beads fetch app-1', 'beads claim app-1', 'tracker label group/app#1', 'git start app-1'])
  expect(h.spawned.length).toBe(1)
  expect(h.spawned[0]!.subagentType).toBe('inflow:stage-implement')
  expect(h.spawned[0]!.model).toBe('haiku')
  expect(h.spawned[0]!.cwd).toBe('/repo/.claude/worktrees/20261203-120000/app-1')
  expect(h.spawned[0]!.prompt).toContain('Do app-1 in /repo/.claude/worktrees/20261203-120000/app-1')
  expect(h.spawned[0]!.prompt).toContain('Allowed outcomes for the report tool: done, escalate.')
  expect(h.files.get('/repo/.claude/inflow-runs/active')).toBe('20261203-120000\n')

  // Here core started no agent, so the bead escalates; app-2 waits on it, so the run halts and the main
  // conversation gets the one halted prompt, which names the stuck bead.
  expect(h.prompts.length).toBe(1)
  expect(h.prompts[0]).toContain('has halted: nothing is running and nothing else can start.')
  expect(h.prompts[0]).toContain('stuck app-1 One: escalated at implement')
  const status = await $.command.run({ command: 'inflow', args: 'status' })
  expect(status.text).toContain('app-2 Two: waiting on app-1')
  expect(status.text).toContain('implement model: haiku')
})

test('an outside change reported by a bead write is noticed once and the bead still starts', async ($: any, on: any) => {
  const h = engine(on, { 'beads claim': { ok: true, changedOutside: [{ id: 'app-9', change: 'changed', fields: ['title', 'notes'] }] } })
  await $.session.start(start())
  await preview($)
  await startRun($)
  await settle()
  const notes = h.notices.filter((n) => n.includes('changed the project'))
  expect(notes.length).toBe(1)
  expect(notes[0]).toContain('app-9: changed title, notes')
  expect(notes[0]).toContain('The run continues')
  expect(h.inflowCalls).toContain('git start app-1')
  expect(h.spawned.length).toBe(1)
  const implement = h.registeredAgents.find((a) => a.name === 'stage-implement')
  const text = JSON.stringify(implement)
  expect(text).toContain('off limits, reading included')
  expect(text).toContain('the guard refuses bd run directly')
  expect(text).toContain('temporary repositories')
})

test('make without an approved plan says to run /inflow:plan and starts nothing', async ($: any, on: any) => {
  const h = engine(on, {
    'make preflight': { ok: false, next: 'approve', problems: ['Plan app-e1 (Blocks) is not approved. Run /inflow:plan to review and approve it.'], warnings: [] },
  })
  await $.session.start(start())
  const r = await preview($)
  expect(r.result).toContain('Make needs an approved plan, so nothing was started.')
  expect(r.result).toContain('Run /inflow:plan to review and approve it.')
  expect((await startRun($)).result).toContain('Nothing to start. Run /inflow:make')
  expect(h.inflowCalls).toEqual(['make preflight'])
  expect(h.files.has('/repo/.claude/inflow-runs/active')).toBe(false)
})

test('/inflow run and /inflow start no longer exist', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  for (const args of ['run 1 2', 'start']) {
    const r = await $.command.run({ command: 'inflow', args })
    expect(r.text).toContain('/inflow:make [epic id]')
  }
  expect(h.inflowCalls).toEqual([])
})

/** A run saved mid-flight: app-1 is in implement with agent ag-1 running, app-2 waits on app-1. */
function savedRun() {
  const ticket = (iid: string, extra: object) => ({
    iid, ref: iid, title: iid === 'app-1' ? 'One' : 'Two', url: '', ticket: iid === 'app-1' ? 'group/app#1' : 'group/app#2',
    model: { current: 'sonnet', fails: 0, stepUps: [] }, detached: [],
    dependsOn: iid === 'app-2' ? ['app-1'] : [],
    status: 'waiting', stage: null, step: null, visits: {}, lastFailure: null, guidance: null, escalation: null,
    lastSummary: null, mergeCommit: null, warnings: [], history: [], ...extra,
  })
  return {
    version: 1, runId: 'r1', status: 'running',
    integration: { root: '/repo', branch: 'main', startHead: 'h0', lastMergeHead: null },
    config: CONFIG, epic: { id: 'app-e1', title: 'Blocks' }, order: ['app-1', 'app-2'],
    tickets: {
      'app-1': ticket('app-1', { status: 'active', stage: 'implement', visits: { implement: 1 }, step: { kind: 'agent', stage: 'implement', visit: 1, launched: true, agentId: 'ag-1', nudged: false, startedAt: 0 } }),
      'app-2': ticket('app-2', {}),
    },
    mergeQueue: [], reports: {}, abandonedAgents: [], createdAt: 0, completedAt: null,
  }
}

test('a saved run pauses on session start, resumes, and finishes a bead through report, gates, merge and close', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('paused')

  const resumed = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(resumed.text).toContain('Resumed run r1')
  expect(h.inflowCalls).toEqual(['git reconcile', 'beads sync'])

  const bad = await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'approve', summary: 'x', agentId: 'ag-1' })
  expect(String(bad.result)).toContain('outcome must be one of: done, escalate')
  const stranger = await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'x', agentId: 'ag-9' })
  expect(String(stranger.result)).toContain('not running a workflow step')
  const good = await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Implemented.', agentId: 'ag-1' })
  expect(String(good.result)).toContain('Recorded outcome "done"')
  expect(h.files.get('/repo/.claude/inflow-runs/r1/app-1/handoff/implement-1.md')).toContain('Implemented.')

  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(h.inflowCalls.slice(2)).toEqual([
    'git gate app-1', 'git merge app-1', 'beads close app-1', 'tracker label group/app#1', 'git cleanup app-1',
    'beads fetch app-2', 'beads claim app-2', 'tracker label group/app#2', 'git start app-2',
  ])
  const status = await $.command.run({ command: 'inflow', args: 'status' })
  expect(status.text).toContain('app-1 One: merged as c1')
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.integration.lastMergeHead).toBe('c1')
  expect(state.tickets['app-1'].status).toBe('merged')
})

test('/inflow cancel warns first; with --yes it stops the agent, closes the pull request, deletes the worktree and branch, and ends the run', async ($: any, on: any) => {
  const h = engine(on, { 'pr drop': { ok: true, status: 'dropped', adopted: 'adopted', closed: 7, warnings: [] }, 'beads release': { ok: true, status: 'open' } })
  const stops: string[] = []
  on('tool.call', { tool: 'TaskStop' }, (_: unknown, e: any) => {
    stops.push(e.task_id)
    return { result: 'stopped' }
  })
  const saved: any = savedRun()
  saved.tickets['app-1'].pr = { number: 7, url: 'https://github.com/o/r/pull/7', ready: false, askUser: [], gate: null, decisions: [] }
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  const before = h.inflowCalls.length

  const warned = await $.command.run({ command: 'inflow', args: 'cancel' })
  expect(warned.text).toContain('ends run r1 for good')
  expect(warned.text).toContain('- app-1 One (its no-mistakes run is stopped and its pull request closed: https://github.com/o/r/pull/7)')
  expect(warned.text).toContain('Never starts: app-2.')
  expect(warned.text).toContain('/inflow cancel --yes')
  expect(h.inflowCalls.length).toBe(before)
  expect(stops).toEqual([])

  const r = await $.command.run({ command: 'inflow', args: 'cancel --yes' })
  expect(r.text).toContain('Cancelled run r1.')
  expect(r.text).toContain('Stopped 1 agent.')
  expect(r.text).toContain('Removed the worktrees and branches of app-1')
  expect(stops).toEqual(['ag-1'])
  expect(h.inflowCalls.slice(before)).toEqual(['pr drop app-1', 'git cleanup app-1', 'beads release app-1', 'tracker label group/app#1', 'make finish'])
  const cleanup = h.inflowArgv.find((a) => a[0] === 'git' && a[1] === 'cleanup')!
  expect(cleanup).toContain('--force')
  expect(cleanup).toContain('--discard-branch')
  expect(cleanup).not.toContain('--keep-branch')
  const label = h.inflowArgv.find((a) => a[0] === 'tracker' && a[1] === 'label' && a.includes('group/app#1') && a.includes('dropped'))
  expect(label).toBeDefined()
  expect(h.files.has('/repo/.claude/inflow-runs/active')).toBe(false)
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.status).toBe('cancelled')
  expect(state.tickets['app-1'].status).toBe('cancelled')
  expect(state.tickets['app-2'].status).toBe('cancelled')

  // The stopped agent's late report and turn end change nothing; nothing else starts.
  const late = await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'x', agentId: 'ag-1' })
  expect(String(late.result)).toContain('not running a workflow step')
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(h.inflowCalls.slice(before).length).toBe(5)
  expect((await $.command.run({ command: 'inflow', args: 'resume' })).text).toContain('Run r1 is already cancelled.')
  expect((await $.command.run({ command: 'inflow', args: 'cancel --yes' })).text).toContain('no previewed run to cancel')
})

test('/inflow cancel --yes on a paused run cleans up what it had started and reports what it could not', async ($: any, on: any) => {
  const h = engine(on, { 'beads release': { ok: true, status: 'open' }, 'git cleanup': { ok: false, error: { kind: 'x', message: 'git refused' } } })
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('paused')
  const r = await $.command.run({ command: 'inflow', args: 'cancel --yes' })
  expect(r.text).toContain('Cancelled run r1.')
  expect(r.text).toContain('Not everything could be cleaned up:')
  expect(r.text).toContain('- app-1: its worktree and branch were not removed: git refused')
  expect(h.inflowCalls).toEqual(['git cleanup app-1', 'beads release app-1', 'tracker label group/app#1', 'make finish'])
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.status).toBe('cancelled')
  expect(state.tickets['app-1'].warnings).toContain('its worktree and branch were not removed: git refused')
})

for (const isDelivered of [true, false]) {
  test(`an agent that ends without reporting is ${isDelivered ? 'reminded, and no second agent starts' : 'replaced when the reminder cannot be sent'}`, async ($: any, on: any) => {
    const h = engine(on)
    const sent: any[] = []
    on('session.send', (_: unknown, e: any) => {
      sent.push(e)
      return isDelivered ? { isDelivered } : { isDelivered, reason: 'gone' }
    })
    h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
    h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
    await $.session.start(start())
    await $.command.run({ command: 'inflow', args: 'resume' })
    const end = async () => {
      await $.turn.complete({ answer: 'All done.', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
      await settle()
    }
    await end()
    expect(sent.length).toBe(1)
    expect(sent[0].to).toBe('ag-1')
    expect(sent[0].text).toContain('without calling the report tool')
    expect(h.spawned.length).toBe(isDelivered ? 0 : 1)
    if (!isDelivered) return
    const r = await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Implemented.', agentId: 'ag-1' })
    expect(String(r.result)).toContain('Recorded outcome "done"')
    await end()
    expect(JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!).tickets['app-1'].status).toBe('merged')
  })
}

test('a resume brings beads in line with the run, and lists escalated beads and what waits on them', async ($: any, on: any) => {
  const h = engine(on, { 'beads sync': { ok: true, corrected: [{ id: 'app-1', from: 'open', to: 'in_progress' }] } })
  const saved = savedRun()
  saved.tickets['app-1'].status = 'escalated'
  saved.tickets['app-1'].step = null
  saved.tickets['app-1'].escalation = { reason: 'merging failed: uncommitted changes', stage: 'merge', at: 0 } as any
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const r = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(r.text).toContain('Corrected in beads to match the run:\n- app-1: open to in_progress')
  expect(r.text).toContain('Waiting for a decision')
  expect(r.text).toContain('app-1 escalated at merge: merging failed: uncommitted changes (app-2 waits on it)')
  expect(r.text).toContain('/inflow resolve app-1 retry    run the merge again')
  expect(r.text).toContain('/inflow drop app-1 --dependents=detach    drop it, keeping its branch; app-2 continues without it')
  expect(r.text).toContain('or in chat: "retry app-1" or "drop app-1"')
})

test('a resume that does not match git is refused before beads are touched', async ($: any, on: any) => {
  const h = engine(on, { 'git reconcile': { ok: true, consistent: false, problems: ['app-1 is active but its worktree is missing'] } })
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const r = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(r.text).toContain("doesn't match git, so it was not resumed")
  expect(r.text).toContain('worktree is missing')
  expect(h.inflowCalls).toEqual(['git reconcile'])
})

test('the last bead merging completes the run, closes the plan and tells the main conversation', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.status).toBe('complete')
  expect(h.files.has('/repo/.claude/inflow-runs/active')).toBe(false)
  expect(h.inflowCalls).toContain('make finish')
  const final = h.prompts.find((n) => n.includes('Workflow run r1 is complete'))
  expect(h.prompts.length).toBe(1)
  expect(final).toContain('Post a short summary')
  expect(final).toContain('nothing was pushed')
  expect(final).toContain('- merged app-1 One as c1')
  expect(final).toContain('Plan app-e1 is closed: every bead merged.')
})

test('chat tools preview and start a run; guardrails hold during it; dropping marks the beads dropped', async ($: any, on: any) => {
  const h = engine(on)
  on('session.cwd', () => ({ value: '/repo' }))
  await $.session.start(start())
  expect((await startRun($)).result).toContain('Nothing to start')

  expect((await preview($)).result).toContain('Ready to run plan app-e1')
  expect((await startRun($)).result).toContain('Started run')
  await settle()
  expect(h.spawned.length).toBe(1)

  const edit = await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.js', old_string: 'a', new_string: 'b' })
  expect(edit.deny).toContain('read-only')
  const commit = await $.tool.call({ tool: 'Bash', command: 'git commit -am x' })
  expect(commit.deny).toContain('git commit is not allowed')
  const append = await $.tool.call({ tool: 'Bash', command: "echo 'Appended line.' >> README.md && git diff README.md" })
  expect(append.deny).toContain('writes /repo/README.md')

  // The stand-in spawn has no agent id, so app-1 escalates and the run halts; the main conversation is told.
  expect(h.prompts.length).toBe(1)
  expect(h.prompts[0]).toContain('stuck app-1 One: escalated at implement')
  const ask = await $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision: 'ask_user' })
  expect(ask.result).toContain('stays escalated')
  const bad = await $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision: 'goto', stage: 'nope' })
  expect(bad.result).toContain('is not a stage')
  const drop = await $.command.run({ command: 'inflow', args: 'drop app-1' })
  expect(drop.text).toContain('app-2 depends on app-1')
  const dropped = await $.command.run({ command: 'inflow', args: 'drop app-1 --dependents=drop not needed' })
  expect(dropped.text).toContain('Dropped app-1. Its branch is kept. Also dropped app-2.')
  await settle()
  // Both beads are marked dropped in beads (left open, so nothing downstream unblocks); only app-1 had started.
  expect(h.inflowCalls.filter((c) => c.startsWith('tracker label') || c.startsWith('beads drop') || c.startsWith('git cleanup')).sort()).toEqual([
    'beads drop app-1', 'beads drop app-2', 'tracker label group/app#1', 'tracker label group/app#1',
  ])
  expect(h.prompts.at(-1)).toContain('dropped app-1')
  expect(h.prompts.at(-1)).toContain('Dropped beads stay open in the plan')
})

test('git checkout in another repository is allowed when git says it is another repository, for the main conversation and an agent', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  on('session.cwd', () => ({ value: '/repo' }))
  on('tool.call', () => ({ result: 'ran' }))
  // Scripted git: the run's repository is /repo; a folder named in a -C chain ending in `target` is wherever `answers` puts it.
  let target = '/clone'
  const asked: string[][] = []
  const where = (top: string) => `${top}\n${top}/.git\n${top}/.git/refs/heads\n`
  h.git = (argv) => {
    if (argv[0] !== 'git') return undefined
    if (argv.includes('worktree')) return 'worktree /repo\n'
    if (!argv.includes('--git-common-dir')) return undefined
    const folders = argv.flatMap((a, i) => (argv[i - 1] === '-C' ? [a] : []))
    asked.push(folders)
    return where(folders.length === 1 && folders[0] === '/repo' ? '/repo' : target)
  }
  await $.session.start(start())

  for (const agentId of [undefined, 'ag-1']) {
    target = '/clone'
    const ok = await $.tool.call({ tool: 'Bash', command: 'git -C /clone checkout --detach abc', agentId })
    expect(ok.deny).toBeUndefined()
    expect(asked.at(-1)).toEqual(agentId ? ['/clone'] : ['/repo', '/clone'])
    target = '/repo'
    const refused = await $.tool.call({ tool: 'Bash', command: 'git -C /clone checkout --detach abc', agentId })
    expect(refused.deny).toContain('git -C /absolute/path checkout')
  }
  // A folder the run does not know as an agent counts as an ended agent of the main conversation: no start folder.
  target = '/clone'
  asked.length = 0
  expect((await $.tool.call({ tool: 'Bash', command: 'git checkout --detach abc', agentId: 'ag-unknown' })).deny).toContain('git checkout')
  expect(asked).toEqual([])
  expect((await $.tool.call({ tool: 'Bash', command: 'git -C /clone checkout abc && git merge x' })).deny).toContain('git merge')
})

test('dropping with --dependents=detach removes the edge in beads and the dependent starts', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  await startRun($)
  await settle()
  const r = await $.command.run({ command: 'inflow', args: 'drop app-1 --dependents=detach out of scope' })
  expect(r.text).toContain('app-2 no longer wait for it.')
  await settle()
  expect(h.inflowCalls).toContain('beads drop app-1')
  expect(h.inflowCalls).toContain('beads detach app-2')
  expect(h.inflowCalls).toContain('git start app-2')
})

test('start checks again and refuses if the checkout became dirty after the preview', async ($: any, on: any) => {
  const answers: Record<string, unknown> = {}
  const h = engine(on, answers)
  await $.session.start(start())
  await preview($)
  answers['make preflight'] = { ok: false, next: 'fix', problems: ['the checkout has uncommitted changes to 1 tracked file(s)'], warnings: [] }
  const r = await startRun($)
  expect(r.result).toContain('Things changed since the preview.')
  expect(r.result).toContain('uncommitted changes')
  expect(h.inflowCalls).toEqual(['make preflight', 'make preflight'])
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('A run is previewed')
})

const PANE = (surface: 'terminal' | 'desktop') => ({
  plugin: 'inflow',
  component: 'Pane',
  requestId: 'inflow-board',
  surface,
  props: { title: 'Inflow', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
}) as const

const NO_CONTROLS = ['Button', 'Input', 'Select', 'Link']

const expectNoControls = async (ui: any) => {
  for (const type of NO_CONTROLS) expect((await ui.findAll({ type })).length).toBe(0)
}

const rowTexts = async (ui: any) => (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)

test('the board previews a run on the terminal and the desktop, every bead queued, no controls', async ($: any, on: any) => {
  engine(on)
  await $.session.start(start())
  await preview($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(PANE(surface))
    const texts = await rowTexts(ui)
    expect(texts[0]).toBe('Integration branch: main')
    expect(texts.filter((t: string) => t.startsWith('queued')).length).toBe(2)
    expect(texts).toContain('queued       app-1 One')
    expect(texts).toContain('queued       app-2 Two')
    expect(texts.some((t: string) => /Preview|Checkout|Queued \(|Start|Cancel/.test(t))).toBe(false)
    await expectNoControls(ui)
    await ui.unmount()
  }
})

test('starting, resolving and dropping go through the commands and the chat tools, not the pane', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  await startRun($)
  await settle()
  expect(h.inflowCalls).toContain('git start app-1')
  // The stand-in spawn has no agent id, so app-1 escalates.
  const ui = await $.ui.mount(PANE('desktop'))
  expect(await rowTexts(ui)).toContain('in progress  app-1 One')

  const resolved = await $.command.run({ command: 'inflow', args: 'resolve app-1 retry use the helper' })
  expect(resolved.text).not.toContain('No workflow run')
  await settle()
  const st = JSON.parse([...h.files.entries()].find(([k]) => k.endsWith('state.json'))![1])
  const entry = st.tickets['app-1'].history.find((x: any) => x.event === 'resolved: retry')
  expect(entry.source).toBe('command')
  expect(entry.detail).toBe('use the helper')

  // app-1 escalated again (the spawn fails each time); drop it and detach app-2.
  await $.command.run({ command: 'inflow', args: 'drop app-1 --dependents=detach' })
  await settle()
  expect(h.inflowCalls).toContain('git start app-2')
  const texts = await rowTexts(ui)
  expect(texts).toContain('completed    app-1 One')
  expect(texts).toContain('in progress  app-2 Two')
  await expectNoControls(ui)
  await ui.unmount()
})

test('the board of a paused run lists its beads and has no Resume button', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await rowTexts(ui)).toEqual(['Integration branch: main', ' ', 'in progress  app-1 One', 'queued       app-2 Two'])
  await expectNoControls(ui)
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  expect(h.inflowCalls).toEqual(['git reconcile', 'beads sync'])
  expect((await rowTexts(ui))[0]).toBe('Integration branch: main')
  await expectNoControls(ui)
  await ui.unmount()
})

test('a board the surface does not place says how to show it', async ($: any, on: any) => {
  engine(on, { 'ui.open': { isPlaced: false, reason: 'terminal narrower than 144 columns' } })
  await $.session.start(start())
  const r = await preview($)
  expect(r.result).toContain('The Inflow board is open but not shown yet (terminal narrower than 144 columns). Run /inflow-status to show it.')
})

/** The same saved run with two beads that depend on nothing, one slot, and app-1 already active. */
function slotRun() {
  const saved = savedRun()
  saved.config = { ...CONFIG, defaults: { ...CONFIG.defaults, maxParallel: 1 } }
  saved.tickets['app-2'].dependsOn = []
  return saved
}

const NOT_SHOWN = 'The Inflow board is open but not shown yet'

test('a bead waiting for a slot says so in status and is queued on the board pane', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(slotRun()))
  await $.session.start(start())
  const status = await $.command.run({ command: 'inflow', args: 'status' })
  expect(status.text).toContain('- app-2 Two: waiting for a free slot')
  expect(status.text).not.toContain('waiting on')
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await rowTexts(ui)).toContain('queued       app-2 Two')
  await ui.unmount()
})

test('a board the surface does not place is mentioned once per session, across preview and status', async ($: any, on: any) => {
  engine(on, { 'ui.open': { isPlaced: false, reason: 'no screen' } })
  await $.session.start(start())
  const r = await preview($)
  expect(r.result).toContain(`${NOT_SHOWN} (no screen).`)
  const second = await $.command.run({ command: 'inflow', args: 'status' })
  const third = await $.command.run({ command: 'inflow', args: 'status' })
  expect(second.text).not.toContain(NOT_SHOWN)
  expect(third.text).not.toContain(NOT_SHOWN)
})

test('opening the board at session start for a paused run does not use up the one mention', async ($: any, on: any) => {
  const h = engine(on, { 'ui.open': { isPlaced: false, reason: 'no screen' } })
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const first = await $.command.run({ command: 'inflow', args: 'status' })
  const second = await $.command.run({ command: 'inflow', args: 'status' })
  expect(first.text).toContain(`${NOT_SHOWN} (no screen).`)
  expect(second.text).not.toContain(NOT_SHOWN)
})

test('init writes the workflow file and says what to review; check points to init when it is missing', async ($: any, on: any) => {
  const h = engine(on, {
    init: {
      ok: true, file: '/repo/.claude/inflow.yaml', overwritten: false, placeholderGate: false, ddev: false, setup: 'cd web && npm ci',
      gates: [{ name: 'test', run: 'vendor/bin/phpunit', source: 'phpunit.xml.dist' }],
      gitignoreAdded: ['.claude/inflow-runs/'], errors: [],
      warnings: [{ path: 'worktree.setup', message: 'no lockfile in api' }],
    },
    check: { ok: false, error: { kind: 'config_missing', message: 'no workflow file' } },
  })
  await $.session.start(start())
  const missing = await $.command.run({ command: 'inflow-check', args: '' })
  expect(missing.text).toContain('Run /inflow init')
  const r = await $.command.run({ command: 'inflow', args: 'init' })
  expect(r.text).toContain('Wrote .claude/inflow.yaml.')
  expect(r.text).toContain('- test: vendor/bin/phpunit   (from phpunit.xml.dist)')
  expect(r.text).toContain('Install step for each new worktree (worktree.setup): cd web && npm ci')
  expect(r.text).toContain('Added to .gitignore: .claude/inflow-runs/')
  expect(r.text).toContain('warning, worktree.setup: no lockfile in api')
  expect(r.text).toContain('/inflow:plan, and /inflow:make')
  expect(h.inflowCalls).toEqual(['check', 'init'])
})

test('init will not replace an existing file without --force', async ($: any, on: any) => {
  engine(on, { init: { ok: false, error: { kind: 'config_exists', message: 'exists' } } })
  await $.session.start(start())
  const r = await $.command.run({ command: 'inflow-init', args: '' })
  expect(r.text).toContain('/inflow init --force')
})

/** A run whose gate stage is followed by a custom agent stage, review. */
const withReview = () => {
  const cfg = JSON.parse(JSON.stringify(CONFIG))
  cfg.stages.verify.outcomes = { pass: 'review', fail: 'implement' }
  cfg.stages.review = { kind: 'agent', name: 'review', mission: 'Review {{bead.id}}', model: 'sonnet', modelSet: false, effort: 'high', tools: ['Read'], timeoutMs: 1_800_000, maxVisits: 5, onExhausted: 'escalate', next: null, outcomes: { approve: 'merge', changes: 'implement' } }
  return cfg
}

for (const [name, head, noted] of [['is the gate commit', 'gc1', true], ['is another commit', 'other', false]] as const) {
  test(`a custom stage after the gates is told they passed only when HEAD ${name}`, async ($: any, on: any) => {
    const h = engine(on, { 'git gate': { ok: true, status: 'pass', commit: 'gc1', results: [], failure: null } })
    h.head = head
    const saved = savedRun()
    saved.config = withReview()
    h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
    h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
    await $.session.start(start())
    await $.command.run({ command: 'inflow', args: 'resume' })
    await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
    await settle()
    const review = h.spawned.find((x) => x.subagentType === 'inflow:stage-review')
    expect(review).toBeDefined()
    expect(review!.prompt.includes('already passed on commit gc1')).toBe(noted)
  })
}

const PANE_AT = (columns: number) => ({ ...PANE('terminal'), props: { ...PANE('terminal').props, bodyColumns: columns } }) as any

test('a bead moves from queued through in progress to completed in one mounted pane', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(slotRun()))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await rowTexts(ui)).toContain('queued       app-2 Two')
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  expect(await rowTexts(ui)).toContain('queued       app-2 Two')

  // app-1 merges; app-2 leaves the queue and, as the stand-in spawn has no agent id, escalates.
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  let texts = await rowTexts(ui)
  expect(texts).toContain('completed    app-1 One')
  expect(texts).toContain('in progress  app-2 Two')
  expect(texts).not.toContain('queued       app-2 Two')

  await expectNoControls(ui)

  // Dropping app-2 ends the run: the board is closed and draws no beads.
  await $.command.run({ command: 'inflow', args: 'drop app-2' })
  await settle()
  texts = await rowTexts(ui)
  expect(texts.some((t: string) => /^No workflow run/.test(t))).toBe(true)
  expect(texts.some((t: string) => t.startsWith('completed') || t.startsWith('in progress'))).toBe(false)
  expect(h.closed).toBe(1)
  await ui.unmount()
})

test('every status is drawn with its state, in run order', async ($: any, on: any) => {
  const h = engine(on)
  const saved = slotRun()
  const base = saved.tickets['app-1']
  const statuses: [string, string][] = [
    ['active', 'in progress'], ['merging', 'in progress'], ['escalated', 'in progress'], ['blocked', 'in progress'],
    ['waiting', 'queued'], ['merged', 'completed'], ['dropped', 'completed'],
  ]
  saved.order = []
  saved.tickets = {} as any
  statuses.forEach(([status], i) => {
    const id = `app-${i + 1}`
    saved.order.push(id)
    saved.tickets[id] = { ...base, iid: id, ref: id, title: `T${i + 1}`, dependsOn: [], status, stage: null, step: null }
  })
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  const texts = await rowTexts(ui)
  expect(texts.slice(2)).toEqual(statuses.map(([, label], i) => `${label.padEnd(11)}  app-${i + 1} T${i + 1}`))
  await expectNoControls(ui)
  await ui.unmount()
})

test('with 24 beads in a 40-column pane each bead has one line no longer than the pane', async ($: any, on: any) => {
  const h = engine(on)
  const saved = slotRun()
  const base = saved.tickets['app-1']
  saved.order = []
  saved.tickets = {} as any
  const statuses = ['active', 'waiting', 'merged', 'dropped']
  for (let i = 0; i < 24; i++) {
    const id = `app-${i + 1}`
    saved.order.push(id)
    saved.tickets[id] = {
      ...base, iid: id, ref: id, dependsOn: [], title: `A rather long title\nfor bead number ${i + 1} that cannot fit`,
      status: statuses[i % 4], stage: null, step: null, visits: {},
    }
  }
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE_AT(40))
  const texts = (await rowTexts(ui)).slice(2)
  expect(texts.length).toBe(24)
  for (const t of texts) {
    expect(t.includes('\n')).toBe(false)
    expect(t.length <= 40).toBe(true)
  }
  await ui.unmount()
})

test('after the run ends the board is closed and draws no beads until the next preview', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!).status).toBe('complete')

  // The finished run is closed and no longer drawn.
  expect(h.closed).toBe(1)
  let texts = await rowTexts(ui)
  expect(texts).toEqual(['No workflow run. Run /inflow:make to preview one.'])

  // The next preview draws again.
  await preview($)
  await settle()
  texts = await rowTexts(ui)
  expect(texts.slice(2)).toEqual(['queued       app-1 One', 'queued       app-2 Two'])
  await expectNoControls(ui)
  await ui.unmount()
})

test('/inflow status shows a blocked bead\'s reason when one was given', async ($: any, on: any) => {
  const h = engine(on)
  const saved = slotRun()
  const t = saved.tickets['app-2']
  t.status = 'blocked'
  t.stage = null
  t.escalation = null
  t.history = [...(t.history ?? []), { at: 0, source: 'command', event: 'blocked', detail: 'waiting on a vendor' }]
  saved.tickets['app-1'].status = 'blocked'
  saved.tickets['app-1'].history = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const status = (await $.command.run({ command: 'inflow', args: 'status' })).text
  expect(status).toContain('blocked (waiting on a vendor) until you retry, send it to a stage or drop it')
  expect(status).toContain('- app-1 One: blocked until you retry, send it to a stage or drop it')
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await rowTexts(ui)).toContain('in progress  app-2 Two')
  await ui.unmount()
})

test('show_plan puts the approved plan on the board in plan order with its states, and starts nothing', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  const r = await showPlan($)
  expect(r.result).toContain('Plan app-e1 (Blocks) is on the Inflow board. Run /inflow:make to start it.')
  expect(h.inflowCalls).toEqual(['plan show'])
  expect(h.files.size).toBe(0)
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await rowTexts(ui)).toEqual(['Integration branch: main', ' ', 'queued       app-1 One', 'in progress  app-2 Two', 'completed    app-3 Three', 'completed    app-4 Four'])
  await expectNoControls(ui)
  const status = await $.command.run({ command: 'inflow', args: 'status' })
  expect(status.text).toContain('Plan app-e1 (Blocks) is ready. Run /inflow:make to preview and start it.')
  await ui.unmount()
})

test('show_plan on a detached HEAD says so', async ($: any, on: any) => {
  engine(on, { 'plan show': { ...PLAN_SHOW, branch: null } })
  await $.session.start(start())
  await showPlan($)
  const ui = await $.ui.mount(PANE('terminal'))
  expect((await rowTexts(ui))[0]).toBe('Integration branch: none (detached HEAD)')
  await ui.unmount()
})

test('show_plan refuses an unapproved plan and shows nothing', async ($: any, on: any) => {
  engine(on, { 'plan show': { ...PLAN_SHOW, approved: false } })
  await $.session.start(start())
  const r = await showPlan($)
  expect(r.result).toContain('is not approved, or changed since it was approved')
  const ui = await $.ui.mount(PANE('terminal'))
  expect((await rowTexts(ui))[0]).toMatch(/^No workflow run/)
  await ui.unmount()
})

test('show_plan passes the epic to the CLI', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await showPlan($, 'app-e1')
  expect(h.inflowArgv).toEqual([['plan', 'show', '--epic', 'app-e1']])
})

test('show_plan refuses while a run is paused', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const before = h.inflowCalls.length
  const r = await showPlan($)
  expect(r.result).toContain('is on the board, so the plan was not shown')
  expect(h.inflowCalls.length).toBe(before)
})

test('a run resumed from disk after a plan was shown draws nothing when it finishes', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await showPlan($)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  const ui = await $.ui.mount(PANE('terminal'))
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(await rowTexts(ui)).toEqual(['No workflow run. Run /inflow:make to preview one.'])
  await ui.unmount()
})

test('show_plan refuses while a run is running', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  await startRun($)
  await settle()
  const before = h.inflowCalls.length
  const r = await showPlan($)
  expect(r.result).toContain('is on the board, so the plan was not shown')
  expect(h.inflowCalls.length).toBe(before)
  const ui = await $.ui.mount(PANE('terminal'))
  expect((await rowTexts(ui)).join('\n')).not.toContain('app-3')
  await ui.unmount()
})

test('a finished run is not drawn; a shown plan, then a preview replace each other; a cancelled preview does not bring the plan back', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(await rowTexts(ui)).toEqual(['No workflow run. Run /inflow:make to preview one.'])

  await showPlan($)
  expect((await rowTexts(ui)).slice(2)).toEqual(['queued       app-1 One', 'in progress  app-2 Two', 'completed    app-3 Three', 'completed    app-4 Four'])

  await preview($)
  expect((await rowTexts(ui)).slice(2)).toEqual(['queued       app-1 One', 'queued       app-2 Two'])
  await $.command.run({ command: 'inflow', args: 'cancel' })
  await settle()
  // The cancelled preview leaves nothing drawn: not the finished run, not the old plan.
  expect(await rowTexts(ui)).toEqual(['No workflow run. Run /inflow:make to preview one.'])
  await ui.unmount()
})

test('a failed preview does not bring the plan back, and a started run shows only the run', async ($: any, on: any) => {
  const answers: Record<string, unknown> = {}
  engine(on, answers)
  await $.session.start(start())
  await showPlan($)
  answers['make preflight'] = { ok: false, next: 'fix', problems: ['the checkout has uncommitted changes'], warnings: [] }
  await preview($)
  const ui = await $.ui.mount(PANE('terminal'))
  expect((await rowTexts(ui))[0]).toMatch(/^No workflow run/)
  delete answers['make preflight']
  await showPlan($)
  await preview($)
  await startRun($)
  await settle()
  const texts = await rowTexts(ui)
  expect(texts.join('\n')).not.toContain('app-3')
  expect(texts.join('\n')).not.toContain('app-4')
  await ui.unmount()
})

test('show_plan is offered to the main conversation, not to agents', async ($: any, on: any) => {
  engine(on)
  await $.session.start(start())
  expect((await $.tool.offer({ tool: 'mcp__inflow__show_plan', for: 'list' })).isOffered).toBe(true)
  expect((await $.tool.offer({ tool: 'mcp__inflow__show_plan', for: 'list', agentId: 'ag-1' })).isOffered).toBe(false)
})

/** A saved run with app-1 running and app-2 and app-3 independent: app-2 can escalate while app-1 goes on. */
function parallelRun() {
  const saved = savedRun()
  saved.tickets['app-1']!.dependsOn = []
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], dependsOn: [], status: 'active', stage: 'implement', step: { kind: 'agent', stage: 'implement', visit: 1, launched: true, agentId: 'ag-2', nudged: false, startedAt: 1 } } as any
  return saved
}

const resumeSaved = async ($: any, h: Harness, saved: any) => {
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
}
const escalate = async ($: any, agentId: string, reason: string) => {
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'escalate', summary: reason, agentId })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: `t-${agentId}`, agentId, reason: 'answer' })
  await settle()
}

test('an escalation while other work continues wakes the conversation with one prompt', async ($: any, on: any) => {
  const h = engine(on)
  const saved = parallelRun()
  await resumeSaved($, h, saved)
  const before = h.prompts.length
  await escalate($, 'ag-2', 'cannot decide')
  const sent = h.prompts.slice(before)
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('bead app-2 (Two) escalated at implement')
  expect(sent[0]).toContain('Reason: cannot decide')
  expect(sent[0]).toContain('Handoff notes: /repo/.claude/inflow-runs/r1/app-2/handoff')
  expect(sent[0]).toContain('run_status')
  expect(sent[0]).not.toContain('has halted')
})

test('a halt sends one prompt; blocking on a halted run sends nothing; halting again after a retry sends a new one', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-1']!.dependsOn = []
  saved.tickets['app-1'] = { ...saved.tickets['app-1'], status: 'active', stage: 'implement', step: { kind: 'agent', stage: 'implement', visit: 1, launched: true, agentId: 'ag-1', nudged: false, startedAt: 1 } } as any
  await resumeSaved($, h, saved)
  expect(h.prompts.length).toBe(0)
  await escalate($, 'ag-1', 'stuck on it')
  // The escalation halts the run: only the halted prompt, which names the reason and what waits.
  expect(h.prompts.length).toBe(1)
  expect(h.prompts[0]).toContain('Workflow run r1 has halted: nothing is running and nothing else can start.')
  expect(h.prompts[0]).toContain('stuck app-1 One: escalated at implement. Reason: stuck on it.')
  expect(h.prompts[0]).toContain('- waiting app-2 Two: waiting on app-1')
  expect(h.prompts[0]).toContain('Post a short summary')
  expect(h.prompts[0]).not.toContain('escalated at implement.\nReason')

  // Blocking keeps it halted: nothing more is sent.
  await $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision: 'block' })
  await settle()
  expect(h.prompts.length).toBe(1)

  // A retry moves it; the stand-in spawn has no agent id, so it halts again with one new prompt.
  await $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision: 'retry' })
  await settle()
  expect(h.prompts.length).toBe(2)
  expect(h.prompts[1]).toContain('has halted')
})

test('a prompt that never settles does not hold up later changes', async ($: any, on: any) => {
  const h = engine(on, { 'prompt.submit': 'hang' })
  await resumeSaved($, h, parallelRun())
  await escalate($, 'ag-2', 'cannot decide')
  expect(h.prompts.length).toBe(1)
  await $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-2', decision: 'block' })
  await settle()
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.tickets['app-2'].status).toBe('blocked')
})

test('a failed prompt falls back to the model-only note', async ($: any, on: any) => {
  const h = engine(on, { 'prompt.submit': 'fail' })
  await resumeSaved($, h, parallelRun())
  await escalate($, 'ag-2', 'cannot decide')
  expect(h.prompts.length).toBe(1)
  expect(h.notices.some((n) => n.includes('bead app-2 (Two) escalated at implement'))).toBe(true)
})

test('an escalation in a paused run sends the notice only and wakes nothing', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(parallelRun()))
  // After a reload: the run's agents are still this session's.
  h.files.set('/repo/.claude/inflow-runs/r1/owner.json', JSON.stringify({ pid: 100, sessionId: 'me', at: Date.UTC(2026, 11, 3, 11, 30) }))
  await $.session.start(start())
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('paused')
  await escalate($, 'ag-2', 'cannot decide')
  expect(h.prompts.length).toBe(0)
  expect(h.notices.filter((n) => n.includes('bead app-2 (Two) escalated at implement')).length).toBe(1)
})

test('a submit that answers drop falls back to the note, and a halt leaves the board open', async ($: any, on: any) => {
  const h = engine(on, { 'prompt.submit': 'drop' })
  const saved = savedRun()
  saved.tickets['app-1']!.dependsOn = []
  await resumeSaved($, h, saved)
  await escalate($, 'ag-1', 'stuck on it')
  expect(h.prompts.length).toBe(1)
  expect(h.notices.some((n) => n.includes('has halted'))).toBe(true)
  expect(h.closed).toBe(0)
})

test('after completion /inflow status returns text and does not open the board', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  await resumeSaved($, h, saved)
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(h.closed).toBe(1)
  const openedBefore = h.opened
  const r = await $.command.run({ command: 'inflow', args: 'status' })
  expect(r.text).toContain('Run r1 into main, complete')
  expect(h.opened).toBe(openedBefore)
})

const PR_PREFLIGHT = (sync: { action: string; commits: number }, finalPr: boolean, branchWarning: string | null = null) => ({
  ...PREFLIGHT,
  pullRequests: { project: 'owner/app', defaultBranch: finalPr ? 'trunk' : 'main', finalPr, sync, branchWarning },
})

test('the preview says what starting does to the integration branch, the pull requests, and branch rules', async ($: any, on: any) => {
  engine(on, { 'make preflight': PR_PREFLIGHT({ action: 'push', commits: 2 }, true, 'GitHub may refuse a direct push to main: the branch is protected.') })
  await $.session.start(start())
  const text = (await preview($)).result
  expect(text).toContain('Starting pushes 2 commits on main to origin.')
  expect(text).toContain("Each bead's branch is pushed with a pull request into main.")
  expect(text).toContain('A final pull request from main into trunk follows.')
  expect(text).toContain("The beads' text")
  expect(text).toContain('Warning: GitHub may refuse a direct push to main')
})

test('the preview says there is no final pull request when the integration branch is the default', async ($: any, on: any) => {
  engine(on, { 'make preflight': PR_PREFLIGHT({ action: 'nothing', commits: 0 }, false) })
  await $.session.start(start())
  const text = (await preview($)).result
  expect(text).toContain('Starting does nothing to main')
  expect(text).toContain('so there is no final pull request')
  expect(text).not.toContain('Warning:')
})

test('the preview with pull requests off says nothing about them', async ($: any, on: any) => {
  engine(on)
  await $.session.start(start())
  expect((await preview($)).result).not.toContain('pull request')
})

test('start_run preflights, syncs, preflights again, and only then starts', async ($: any, on: any) => {
  const h = engine(on, { 'make preflight': PR_PREFLIGHT({ action: 'fast_forward', commits: 1 }, false), 'make sync': { ok: true, state: 'behind' } })
  await $.session.start(start())
  await preview($)
  const started = await startRun($)
  expect(started.result).toContain('Started run')
  expect(h.inflowCalls.slice(0, 5)).toEqual(['make preflight', 'make preflight', 'make sync', 'make preflight', 'make start'])
  expect(h.inflowArgv.find((a) => a[1] === 'sync')).toEqual(['make', 'sync', '--integration-branch', 'main'])
  await settle()
})

test('start_run starts nothing when the sync fails', async ($: any, on: any) => {
  const h = engine(on, { 'make preflight': PR_PREFLIGHT({ action: 'push', commits: 1 }, false) })  // no answer for make sync: the stand-in fails it
  await $.session.start(start())
  await preview($)
  const started = await startRun($)
  expect(started.result).toContain('Nothing was started')
  expect(h.inflowCalls).not.toContain('make start')
})

test('start_run starts nothing when the sync succeeds but the second preflight fails', async ($: any, on: any) => {
  const ready = PR_PREFLIGHT({ action: 'fast_forward', commits: 1 }, false)
  const h = engine(on, { 'make preflight': [ready, ready, { ok: false, problems: ['the checkout has uncommitted changes to 1 tracked file(s)'], warnings: [] }], 'make sync': { ok: true, state: 'behind' } })
  await $.session.start(start())
  await preview($)
  const started = await startRun($)
  expect(started.result).toContain('not ready after that')
  expect(h.inflowCalls).toContain('make sync')
  expect(h.inflowCalls).not.toContain('make start')
})

const KEPT = { ok: false, error: { kind: 'worktree_dirty', message: '/repo/.claude/worktrees/r1/app-1 has changes git does not ignore, so it was kept: ?? scratch.txt' } }

/** A run whose last bead, app-1, is about to report; app-2 has already merged. */
function lastBead(h: Harness) {
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
}
const finishLast = async ($: any) => {
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
}

test('a kept worktree is tried again before the completion message, and its note goes once it is removed', async ($: any, on: any) => {
  const h = engine(on, { 'git cleanup': [KEPT, { ok: true }] })
  lastBead(h)
  await finishLast($)
  expect(h.inflowCalls.filter((c) => c === 'git cleanup app-1').length).toBe(2)
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.tickets['app-1'].keptWorktree).toBeNull()
  const final = h.prompts.find((n) => n.includes('Workflow run r1 is complete'))!
  expect(final).not.toContain('worktree kept')
})

test('a worktree still kept at the end is listed in the completion message with its path and files', async ($: any, on: any) => {
  const h = engine(on, { 'git cleanup': KEPT })
  lastBead(h)
  await finishLast($)
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.status).toBe('complete')
  expect(state.tickets['app-1'].keptWorktree.path).toBe('/repo/.claude/worktrees/r1/app-1')
  expect(state.tickets['app-1'].keptWorktree.keepBranch).toBe(false)
  const final = h.prompts.find((n) => n.includes('Workflow run r1 is complete'))!
  expect(final).toContain('app-1: worktree kept at /repo/.claude/worktrees/r1/app-1')
  expect(final).toContain('scratch.txt')
})

test('a resume tries kept worktrees again, clears the ones that are removed, and keeps the rest on the board', async ($: any, on: any) => {
  const h = engine(on, { 'git cleanup': [{ ok: true }, KEPT] })
  const saved: any = savedRun()
  saved.tickets['app-1'] = { ...saved.tickets['app-1'], status: 'merged', step: null, stage: null, mergeCommit: 'c1', keptWorktree: { path: '/repo/.claude/worktrees/r1/app-1', reason: 'dirty', keepBranch: false } }
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'dropped', keptWorktree: { path: '/repo/.claude/worktrees/r1/app-2', reason: 'dirty', keepBranch: true } }
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const r = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(h.inflowArgv.filter((a) => a[0] === 'git' && a[1] === 'cleanup').map((a) => [a[a.indexOf('--bead') + 1], a.includes('--keep-branch'), a.includes('--force')])).toEqual([
    ['app-1', false, false],
    ['app-2', true, false],
    ['app-2', true, false], // the run is complete, so it tries once more before the message
  ])
  expect(r.text).not.toContain('app-1: worktree')
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.tickets['app-1'].keptWorktree).toBeNull()
  expect(state.tickets['app-2'].keptWorktree.path).toBe('/repo/.claude/worktrees/r1/app-2')
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('worktree kept at /repo/.claude/worktrees/r1/app-2')
})

test('a slow retry of a kept worktree does not hold up the completion of the run', async ($: any, on: any) => {
  const h = engine(on)
  const saved: any = savedRun()
  saved.tickets['app-1'] = { ...saved.tickets['app-1'], status: 'merged', step: null, stage: null, mergeCommit: 'c1', keptWorktree: { path: '/repo/.claude/worktrees/r1/app-1', reason: 'dirty', keepBranch: false } }
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merging', step: { kind: 'finishing', launched: false }, stage: null, mergeCommit: 'c2' }
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  h.delays = { 'git cleanup app-1': 100 }
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  for (let i = 0; i < 3; i++) await settle()
  expect(h.inflowCalls).toContain('make finish')
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.status).toBe('complete')
  expect(state.tickets['app-1'].keptWorktree).toBeNull()
})

test('a failed retry stores the new reason', async ($: any, on: any) => {
  const h = engine(on, { 'git cleanup': { ok: false, error: { kind: 'worktree_dirty', message: 'now it is other.txt' } } })
  const saved: any = savedRun()
  saved.tickets['app-1'] = { ...saved.tickets['app-1'], status: 'merged', step: null, stage: null, mergeCommit: 'c1', keptWorktree: { path: '/repo/.claude/worktrees/r1/app-1', reason: 'old.txt', keepBranch: false } }
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  const state = JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)
  expect(state.tickets['app-1'].keptWorktree.reason).toContain('other.txt')
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('other.txt')
})

const PR_URL = 'https://github.com/owner/app/pull/7'
const PR_READY = { ok: true, status: 'ready', number: 7, url: PR_URL, head: 'h1' }
const PR_FINDING = { id: 'f1', action: 'ask-user', severity: 'high', file: 'a.ts', line: 3, description: 'Deletes old rows. Keep them?' }
const PR_GATE = { ok: true, status: 'gate', step: 'review', round: 1, findings: [PR_FINDING], noMistakesRun: 'nm-1', url: null }

/** The saved run with pull requests on, replacing review. */
function prSaved(ticket: object = {}): any {
  const saved: any = savedRun()
  saved.config = { ...withReview(), pullRequests: { enabled: true, replaces: 'review', ciTimeoutMs: 60_000 } }
  saved.tickets['app-1'] = { ...saved.tickets['app-1'], ...ticket }
  return saved
}
const PR_STATE = { number: 7, url: PR_URL, ready: false, askUser: ['f1'], gate: { step: 'review', round: 1, runId: 'nm-1', findings: [{ ...PR_FINDING, step: 'review', round: 1, runId: 'nm-1' }] }, decisions: [] }
/** app-1 in the pull_request stage, with agent ag-1 answering findings. */
const answering = () => prSaved({ stage: 'pull_request', visits: { implement: 1, pull_request: 1 }, pr: PR_STATE, step: { kind: 'agent', stage: 'pull_request', visit: 1, launched: true, agentId: 'ag-1', nudged: false, startedAt: 0 } })
const finishAgent = async ($: any, outcome: string, summary: string) => {
  await $.tool.call({ tool: 'mcp__inflow__report', outcome, summary, agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
}
const stateOf = (h: Harness) => JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!)

test('with pull requests a bead goes through pr drive instead of review, and its worktree goes once it is completed', async ($: any, on: any) => {
  const h = engine(on, { 'pr drive': PR_READY, 'pr complete': { ok: true, status: 'completed', branchKept: 'it has more commits', deletedRefs: [] } })
  h.delays = { 'pr complete app-1': 150 }
  await resumeSaved($, h, prSaved())
  const type = h.registeredAgents.find((a) => a.name === 'stage-pull_request')
  expect(type.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash', 'mcp__inflow__report'])
  expect([type.model, type.effort]).toEqual(['sonnet', 'high'])
  await finishAgent($, 'done', 'Done.')
  await settle()
  const own = h.inflowCalls.filter((c) => c.endsWith(' app-1'))
  expect(own).toEqual(['git gate app-1', 'pr drive app-1', 'pr evidence app-1', 'git merge app-1', 'beads close app-1', 'pr evidence app-1', 'pr complete app-1', 'git cleanup app-1'])
  // app-2 depends on app-1 and starts once the merge is pushed, without waiting for GitHub.
  expect(h.inflowCalls.indexOf('git start app-2')).toBeLessThan(h.inflowCalls.indexOf('git cleanup app-1'))
  expect(h.inflowArgv.find((a) => a[1] === 'drive')).toEqual(['pr', 'drive', '--run-id', 'r1', '--bead', 'app-1', '--integration-branch', 'main', '--ci-timeout-ms', '60000'])
  expect(h.inflowArgv.find((a) => a[1] === 'merge')).toContain('--pull-request')
  expect(h.spawned.every((x) => x.subagentType === 'inflow:stage-implement')).toBe(true)
  const t = stateOf(h).tickets['app-1']
  expect([t.status, t.keptWorktree]).toEqual(['merged', null])
  expect(t.warnings).toEqual(['its branch was kept on GitHub: it has more commits'])
})

test('an agent answering findings that ends without reporting is reminded, not replaced', async ($: any, on: any) => {
  const h = engine(on)
  const sent: any[] = []
  on('session.send', (_: unknown, e: any) => {
    sent.push(e)
    return { isDelivered: true }
  })
  await resumeSaved($, h, answering())
  await $.turn.complete({ answer: 'All done.', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(sent.length).toBe(1)
  expect(sent[0].text).toContain('answered, ask_person, escalate')
  expect(h.spawned.length).toBe(0)
  expect(stateOf(h).tickets['app-1'].status).toBe('active')
})

test('the evidence comment is asked for before the merge and again with the merge commit', async ($: any, on: any) => {
  const h = engine(on, { 'pr drive': PR_READY, 'pr complete': { ok: true, status: 'completed', branchKept: null, deletedRefs: [] } })
  await resumeSaved($, h, prSaved())
  await finishAgent($, 'done', 'Done.')
  await settle()
  const calls = h.inflowArgv.filter((a) => a[1] === 'evidence')
  expect(calls.map((a) => a.includes('--merge-commit'))).toEqual([false, true])
  expect(calls[1]![calls[1]!.indexOf('--merge-commit') + 1]).toBe(stateOf(h).tickets['app-1'].mergeCommit)
})

test('a pull request without its screenshot escalates the bead before the merge, and says what to add', async ($: any, on: any) => {
  const message = `pull request #7 has no screenshot. Add a screenshot (an image or a video) to the pull request's description, or as a comment from someone other than inflow, then retry. ${PR_URL}`
  const h = engine(on, { 'pr drive': PR_READY, 'pr evidence': { ok: true, status: 'media_missing', needed: 'screenshot', url: PR_URL, message } })
  await resumeSaved($, h, prSaved({ stage: 'pull_request', visits: { pull_request: 1 }, pr: PR_STATE, step: { kind: 'pr', visit: 1, launched: true, startedAt: 0 } }))
  const t = stateOf(h).tickets['app-1']
  expect([t.status, t.escalation.stage]).toEqual(['escalated', 'pull_request'])
  expect(t.escalation.reason).toContain('has no screenshot')
  expect(h.inflowCalls).not.toContain('git merge app-1')
})

test('an evidence comment that cannot be written escalates before the merge', async ($: any, on: any) => {
  const h = engine(on, { 'pr drive': PR_READY, 'pr evidence': { ok: false, error: { kind: 'tracker_failed', message: 'gh api failed' } } })
  await resumeSaved($, h, prSaved({ stage: 'pull_request', visits: { pull_request: 1 }, pr: PR_STATE, step: { kind: 'pr', visit: 1, launched: true, startedAt: 0 } }))
  const t = stateOf(h).tickets['app-1']
  expect(t.status).toBe('escalated')
  expect(t.escalation.reason).toContain('evidence comment could not be written')
  expect(h.inflowCalls).not.toContain('git merge app-1')
})

test('an evidence comment that cannot be updated after the merge is a warning', async ($: any, on: any) => {
  const h = engine(on, { 'pr evidence': { ok: false, error: { kind: 'tracker_failed', message: 'gh api failed' } }, 'pr complete': { ok: true, status: 'completed', branchKept: null, deletedRefs: [] } })
  await resumeSaved($, h, prSaved({ status: 'merging', stage: 'merge', pr: { ...PR_STATE, ready: true }, step: { kind: 'finishing', launched: false }, mergeCommit: 'c1' }))
  const t = stateOf(h).tickets['app-1']
  expect(t.status).toBe('merged')
  expect(t.warnings.join()).toContain('evidence comment was not updated after the merge: gh api failed')
})

test('a worktree is kept while pr complete says waiting, and a resume asks again before cleaning up', async ($: any, on: any) => {
  const answers: Record<string, unknown> = { 'pr complete': { ok: true, status: 'waiting', reason: 'GitHub shows pull request #7 as open' } }
  const h = engine(on, answers)
  await resumeSaved($, h, prSaved({ status: 'merging', stage: 'merge', pr: { ...PR_STATE, ready: true }, step: { kind: 'finishing', launched: false }, mergeCommit: 'c1' }))
  const t = stateOf(h).tickets['app-1']
  expect(t.status).toBe('merged')
  expect(t.keptWorktree.reason).toContain('#7 as open')
  expect(h.inflowCalls).not.toContain('git cleanup app-1')
  answers['pr complete'] = { ok: true, status: 'completed', branchKept: null, deletedRefs: [] }
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  expect(h.inflowArgv.filter((a) => a[1] === 'complete').at(-1)).toContain('--no-wait')
  expect(h.inflowCalls).toContain('git cleanup app-1')
  expect(stateOf(h).tickets['app-1'].keptWorktree).toBeNull()
})

test('findings start one agent with their text', async ($: any, on: any) => {
  const h = engine(on, { 'pr drive': PR_GATE })
  await resumeSaved($, h, prSaved())
  await finishAgent($, 'done', 'Done.')
  expect(h.spawned.map((x) => x.subagentType)).toEqual(['inflow:stage-pull_request'])
  expect(h.spawned[0]!.prompt).toContain('Deletes old rows. Keep them?')
  expect(h.spawned[0]!.prompt).toContain('Allowed outcomes for the report tool: answered, ask_person, escalate.')
  expect(h.inflowCalls).not.toContain('pr adopt app-1')
})

test('ask_person reaches the person before the resolve tool works, and their answer reaches the next agent', async ($: any, on: any) => {
  const h = engine(on, { 'pr drive': PR_GATE })
  on('session.cwd', () => ({ value: '/repo' }))
  on('tool.call', { tool: 'Bash' }, () => ({ result: 'ran' }))
  await resumeSaved($, h, answering())
  expect((await $.tool.call({ tool: 'Bash', command: 'no-mistakes axi respond --action fix --yes', agentId: 'ag-1' })).deny).toContain('--yes')
  expect((await $.tool.call({ tool: 'Bash', command: 'no-mistakes axi respond --action fix', agentId: 'ag-1' })).deny).toBeUndefined()
  await finishAgent($, 'ask_person', 'f1: keep the rows or not?')
  expect(h.prompts.at(-1)).toContain('Deletes old rows. Keep them?')
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('Deletes old rows. Keep them?')
  const resolve = (decision: string, more: object = {}) => $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision, ...more })
  expect((await resolve('retry')).result).toContain("needs the person's decision")
  expect((await resolve('ask_user')).result).toContain('Ask the person now')
  await resolve('retry', { guidance: 'Keep the rows.' })
  await settle()
  expect(h.spawned.at(-1)!.subagentType).toBe('inflow:stage-pull_request')
  expect(h.spawned.at(-1)!.prompt).toContain('Guidance for this attempt:\nKeep the rows.')
  expect(stateOf(h).tickets['app-1'].pr.decisions.map((d: any) => [d.id, d.by])).toEqual([['f1', 'person']])
})

for (const works of [true, false]) {
  test(`before implement starts again the pushed commits are adopted${works ? '' : '; a failure escalates'}`, async ($: any, on: any) => {
    const h = engine(on, {
      'git merge': { ok: true, status: 'gate_failed', failure: { gate: 'test', reason: 'exit_code', log: '/g' } },
      ...(works ? { 'pr adopt': { ok: true, status: 'moved' } } : {}),
    })
    const merging = prSaved({ status: 'merging', stage: 'merge', pr: { ...PR_STATE, ready: true }, step: { kind: 'merge', launched: false } })
    await resumeSaved($, h, { ...merging, mergeQueue: ['app-1'] })
    const saved = stateOf(h)
    expect(h.inflowArgv.find((a) => a[1] === 'adopt')).toContain('--end-run')
    expect(h.spawned.length).toBe(works ? 1 : 0)
    if (!works) expect(saved.tickets['app-1'].escalation.reason).toContain('could not be brought into the worktree')
  })
}

test('a pr drive that cannot run escalates the bead', async ($: any, on: any) => {
  const h = engine(on)
  await resumeSaved($, h, prSaved({ stage: 'pull_request', visits: { pull_request: 1 }, pr: PR_STATE, step: { kind: 'pr', visit: 1, launched: true, startedAt: 0 } }))
  const t = stateOf(h).tickets['app-1']
  expect([t.status, t.escalation.stage]).toEqual(['escalated', 'pull_request'])
  expect(t.escalation.reason).toContain('unexpected pr drive')
  expect(t.escalation.reason).toContain(PR_URL)
})

test('dropping a bead with a pull request calls pr drop before the worktree is removed, and its warnings are kept', async ($: any, on: any) => {
  const h = engine(on, { 'pr drop': { ok: true, status: 'dropped', adopted: null, closed: 7, warnings: ['not adopted'] } })
  h.files.set('/repo/.claude/worktrees/r1/app-1', '')
  await resumeSaved($, h, answering())
  await $.command.run({ command: 'inflow', args: 'drop app-1 --dependents=drop out of scope' })
  await settle()
  const own = h.inflowCalls.filter((c) => /^(pr|git) /.test(c) && c.endsWith('app-1'))
  expect(own).toEqual(['pr drop app-1', 'git cleanup app-1'])
  expect(h.inflowCalls).not.toContain('pr drop app-2')
  expect(h.inflowArgv.find((a) => a[0] === 'pr')).toEqual(['pr', 'drop', '--run-id', 'r1', '--bead', 'app-1', '--reason', 'out of scope'])
  expect(h.inflowArgv.find((a) => a[1] === 'cleanup')).toContain('--keep-branch')
  expect(stateOf(h).tickets['app-1'].warnings).toEqual(['not adopted'])
})

test('status says who a bead waits behind, also after a resume of a run saved without a queue, and only the first is driven', async ($: any, on: any) => {
  const h = engine(on, { 'pr drive': PR_READY, 'pr complete': { ok: true, status: 'completed', branchKept: null, deletedRefs: [] }, 'pr finish': { ok: true, status: 'nothing' } })
  h.delays = { 'pr drive app-1': 600 }
  const waiting = { status: 'active', stage: 'pull_request', visits: { pull_request: 1 }, pr: PR_STATE, step: { kind: 'pr', visit: 1, launched: true, startedAt: 0 } }
  const saved = prSaved(waiting)
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], ...waiting, dependsOn: [] }
  await resumeSaved($, h, saved)
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('app-2 Two: active in pull_request, waiting for its turn behind app-1')
  expect(h.inflowCalls.filter((c) => c.startsWith('pr drive'))).toEqual(['pr drive app-1'])
  expect(stateOf(h).prQueue.map((q: any) => q.iid)).toEqual(['app-1', 'app-2'])
  await settle()
  await settle()
  expect(h.inflowCalls.indexOf('pr drive app-2')).toBeGreaterThan(h.inflowCalls.indexOf('git merge app-1'))
  expect(stateOf(h).prQueue).toEqual([])
})

for (const via of ['command', 'tool']) {
  test(`a failed step is accepted by approve (${via}), and only then may the agent approve it`, async ($: any, on: any) => {
    const gate = { ...PR_GATE, step: 'test', head: 'a'.repeat(40), findings: [{ id: 'test-1', action: '', severity: 'high', description: 'npm test failed' }] }
    const h = engine(on, { 'pr drive': gate })
    on('session.cwd', () => ({ value: '/repo' }))
    on('tool.call', { tool: 'Bash' }, () => ({ result: 'ran' }))
    const saved = answering()
    saved.tickets['app-1'].pr = { ...PR_STATE, askUser: [], gate: { step: 'test', round: 1, runId: 'nm-1', head: gate.head, findings: gate.findings.map((f) => ({ ...f, step: 'test', round: 1, runId: 'nm-1' })) } }
    await resumeSaved($, h, saved)
    expect((await $.tool.call({ tool: 'Bash', command: 'no-mistakes axi respond --action approve', agentId: 'ag-1' })).deny).toContain('only the person can accept')
    await finishAgent($, 'ask_person', 'test-1: accept it?')
    expect(h.prompts.at(-1)).toContain('/inflow resolve app-1 approve [reason]')
    const tool = (decision: string, more: object = {}) => $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision, ...more })
    if (via === 'command') {
      await $.command.run({ command: 'inflow', args: 'resolve app-1 approve known flake' })
    } else {
      expect((await tool('approve')).result).toContain("needs the person's decision")
      await tool('ask_user')
      await tool('approve', { reason: 'known flake' })
    }
    await settle()
    expect(stateOf(h).tickets['app-1'].pr.decisions).toEqual([{ id: 'test', step: 'test', round: 1, runId: 'nm-1', head: gate.head, description: 'npm test failed', by: 'person', approved: true, note: 'known flake' }])
    expect(h.spawned.at(-1)!.prompt).toContain('The person approved the failed test step as it is.')
  })
}

/** The last bead of a run with pull requests on merges; pr finish answers as given. */
async function lastBeadWithPullRequests($: any, on: any, answer: unknown) {
  const h = engine(on, { 'pr drive': PR_READY, 'pr complete': { ok: true, status: 'completed', branchKept: null, deletedRefs: [] }, 'pr finish': answer })
  const saved = prSaved()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' }
  saved.tickets['app-1'].dependsOn = []
  await resumeSaved($, h, saved)
  await finishAgent($, 'done', 'Done.')
  await settle()
  return h
}

test('with pull requests on, the last bead merging opens the final pull request and the message names it', async ($: any, on: any) => {
  const h = await lastBeadWithPullRequests($, on, { ok: true, status: 'pull_request', branch: 'main', number: 20, url: 'https://github.com/owner/app/pull/20', created: true, closes: ['group/app#1'] })
  expect(h.inflowCalls.filter((c) => c === 'make finish' || c === 'pr finish')).toEqual(['make finish', 'pr finish'])
  expect(h.inflowArgv.find((a) => a[0] === 'pr' && a[1] === 'finish')).toEqual(['pr', 'finish', '--run-id', 'r1'])
  const final = h.prompts.filter((n) => n.includes('is complete'))
  expect(final.length).toBe(1)
  expect(final[0]).toContain('main has been pushed to origin.')
  expect(final[0]).not.toContain('nothing was pushed')
  expect(final[0]).toContain('Final pull request: https://github.com/owner/app/pull/20 (opened)')
})

test('with pull requests on, a failed final step is named with the file to use, and so is a command that cannot run', async ($: any, on: any) => {
  const failed = await lastBeadWithPullRequests($, on, { ok: true, status: 'failed', branch: 'main', notDone: 'the final pull request was not opened: HTTP 502', file: '/repo/.claude/inflow-runs/r1/final-pr.md', closed: [] })
  const text = failed.prompts.find((n) => n.includes('is complete'))!
  expect(text).toContain('Not done after three tries: the final pull request was not opened: HTTP 502')
  expect(text).toContain('The title and text to use are in /repo/.claude/inflow-runs/r1/final-pr.md')
})

test('with pull requests on, a pr finish that cannot run still ends the run with a message', async ($: any, on: any) => {
  const h = await lastBeadWithPullRequests($, on, { ok: false, error: { kind: 'x', message: 'gh is not signed in' } })
  const text = h.prompts.find((n) => n.includes('is complete'))!
  expect(text).toContain('inflow pr finish could not run: gh is not signed in')
  expect(text).toContain('no text was saved')
  expect(text).not.toContain('nothing was pushed')
  expect(text).toContain('main has been pushed to origin.')
})

test('with the setting off the run never calls pr finish and still says nothing was pushed', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  await $.command.run({ command: 'inflow', args: 'resume' })
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(h.inflowCalls).not.toContain('pr finish')
  expect(h.prompts[0]).toContain('nothing was pushed')
})

const statePath = '/repo/.claude/inflow-runs/r1/state.json'
const diskState = (h: Harness) => JSON.parse(h.files.get(statePath)!)
/** A session that starts with a saved run, which it loads as paused. */
const loaded = async ($: any, on: any, saved: any = savedRun(), answers = {}) => {
  const h = engine(on, answers)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set(statePath, JSON.stringify(saved))
  await $.session.start(start())
  return h
}
const resumed = async ($: any, on: any, saved?: any, answers?: any) => {
  const h = await loaded($, on, saved, answers)
  await $.command.run({ command: 'inflow', args: 'resume' })
  return h
}
/** The saved run with app-2 merged already, so app-1 is the last bead. */
const onlyApp1Left = () => {
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  return saved
}
const report = ($: any) => $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
const endTurn = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })

test('a save that fails once is tried again and the run goes on', async ($: any, on: any) => {
  const h = await resumed($, on)
  h.failSaves = 1
  await report($)
  await endTurn($)
  await settle()
  expect(h.failSaves).toBe(0)
  expect(diskState(h).tickets['app-1'].status).toBe('merged')
  expect(h.prompts.some((p) => p.includes('paused'))).toBe(false)
})

test('a save that keeps failing after a merge pauses the run once, starts nothing, and resume in the same session finishes without a second merge', async ($: any, on: any) => {
  const h = await resumed($, on)
  h.delays = { 'git merge app-1': 150 }
  await report($)
  await endTurn($)
  await new Promise<void>((r) => setTimeout(() => r(), 60))
  h.failSaves = 1000
  await settle()
  await new Promise<void>((r) => setTimeout(() => r(), 200))
  await settle()
  expect(h.inflowCalls).toContain('git merge app-1')
  expect(h.inflowCalls).not.toContain('beads close app-1')
  expect(h.inflowCalls).not.toContain('beads fetch app-2')
  expect(h.prompts.length).toBe(1)
  expect(h.prompts[0]).toContain('could not be saved')
  expect(h.prompts[0]).toContain('/inflow resume')
  const status = (await $.command.run({ command: 'inflow', args: 'status' })).text
  expect(status).toContain('paused')
  expect(status).toContain('not started (run paused)')
  expect(status).toContain('app-2 Two: waiting')

  // Still failing: the resume says why and starts nothing.
  const refused = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(refused.text).toContain('could not be saved')
  expect(h.inflowCalls).not.toContain('beads close app-1')

  h.failSaves = 0
  const ok = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(ok.text).toContain('Resumed run r1')
  await settle()
  expect(h.inflowCalls.filter((c) => c === 'git merge app-1').length).toBe(1)
  expect(h.inflowCalls).toContain('beads close app-1')
  expect(h.inflowCalls).toContain('git start app-2')
  expect(diskState(h).tickets['app-1'].status).toBe('merged')
})

test('a gate still running when the run pauses is not started again by a resume, and its result is used', async ($: any, on: any) => {
  const h = await resumed($, on)
  h.delays = { 'git gate app-1': 200 }
  await report($)
  await endTurn($)
  await settle()
  h.failSaves = 1000
  const dropped = await $.command.run({ command: 'inflow', args: 'drop app-2' })
  expect(dropped.text).toContain('could not be saved')
  expect(diskState(h).status).toBe('running')
  h.failSaves = 0
  // Typed while the gate is still running.
  const r = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(r.text).toContain('Resumed run r1')
  await new Promise<void>((r) => setTimeout(() => r(), 400))
  await settle()
  expect(h.inflowCalls.filter((c) => c === 'git gate app-1').length).toBe(1)
  expect(diskState(h).tickets['app-1'].status).toBe('merged')
})

test('if the first save of a new run fails nothing is started and the marker is cleared', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  h.failSaves = 1000
  const r = await startRun($)
  expect(r.result).toContain('Nothing was started')
  expect(h.inflowCalls).toContain('make finish')
  expect(h.inflowArgv.find((a) => a[0] === 'make' && a[1] === 'finish')).not.toContain('--epic')
  expect(h.inflowCalls).not.toContain('beads fetch app-1')
  expect(h.files.has('/repo/.claude/inflow-runs/active')).toBe(false)
})

for (const recovers of [false, true]) {
  test(`a save that fails during an agent's report is told once, when its turn ends (saves ${recovers ? 'work again' : 'still fail'})`, async ($: any, on: any) => {
    const h = await resumed($, on)
    h.failSaves = 1000
    await report($)
    await settle()
    expect(h.prompts).toEqual([])
    if (recovers) h.failSaves = 0
    await endTurn($)
    await settle()
    expect(h.prompts.length).toBe(1)
    expect(h.prompts[0]).toContain('could not be saved')
    expect(h.prompts[0]).toContain('/inflow resume')
    expect(h.notices).toEqual([])
    await endTurn($)
    await settle()
    expect(h.prompts.length).toBe(1)
    expect(h.inflowCalls).not.toContain('git gate app-1')
  })
}

test('a save failure reported by an agent is not told after a resume', async ($: any, on: any) => {
  const h = await resumed($, on)
  h.failSaves = 3
  await report($)
  expect(h.failSaves).toBe(0)
  expect((await $.command.run({ command: 'inflow', args: 'resume' })).text).toContain('Resumed run r1')
  await endTurn($)
  await settle()
  expect(h.prompts.some((p) => p.includes('could not be saved'))).toBe(false)
  expect(diskState(h).tickets['app-1'].status).toBe('merged')
})

test('a refused save-failure prompt is tried again at the next turn end', async ($: any, on: any) => {
  const answers: Record<string, unknown> = { 'prompt.submit': 'drop' }
  const h = await resumed($, on, undefined, answers)
  h.failSaves = 1000
  await report($)
  await endTurn($)
  await settle()
  expect(h.prompts.length).toBe(1)
  delete answers['prompt.submit']
  await endTurn($)
  await settle()
  expect(h.prompts.length).toBe(2)
  await endTurn($)
  await settle()
  expect(h.prompts.length).toBe(2)
})

test('a command whose change cannot be saved says so in its reply, also in a run loaded as paused', async ($: any, on: any) => {
  const h = await loaded($, on)
  h.failSaves = 1000
  const r = await $.command.run({ command: 'inflow', args: 'drop app-2' })
  expect(r.text).toContain('could not be saved')
  expect(r.text).toContain('/inflow resume')
  // The reply was the message: a second failing change sends nothing more.
  await report($)
  await endTurn($)
  await settle()
  expect(h.prompts).toEqual([])
  expect(h.notices).toEqual([])
})

test('a make finish that cannot be started after the last bead finished is one warning', async ($: any, on: any) => {
  const h = await resumed($, on, onlyApp1Left())
  h.failSpawns = ['make finish']
  await report($)
  await endTurn($)
  await settle()
  const s = diskState(h)
  expect(s.status).toBe('complete')
  expect(s.tickets['app-1'].status).toBe('merged')
  expect(s.tickets['app-1'].keptWorktree ?? null).toBe(null)
  expect(s.tickets['app-1'].warnings.length).toBe(1)
})

test('a cleanup that cannot be started leaves the bead merged, with its worktree kept and one warning', async ($: any, on: any) => {
  const h = await resumed($, on)
  h.failSpawns = ['git cleanup app-1']
  await report($)
  await endTurn($)
  await settle()
  const t = diskState(h).tickets['app-1']
  expect(t.status).toBe('merged')
  expect(t.keptWorktree.path).toContain('app-1')
  expect(t.warnings.length).toBe(1)
})

test('if the active file of a new run cannot be written nothing is started and the marker is cleared', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  h.failActive = true
  const r = await startRun($)
  expect(r.result).toContain('Nothing was started')
  expect(h.inflowCalls).toContain('make finish')
  expect(h.inflowCalls).not.toContain('beads fetch app-1')
})

test('a save that fails after the run completed leaves it complete', async ($: any, on: any) => {
  const saved = onlyApp1Left()
  Object.assign(saved.tickets['app-2'], { ticket: '#2', labelFailures: ['merged'] })
  const h = await resumed($, on, saved)
  await report($)
  await endTurn($)
  await settle()
  expect(diskState(h).status).toBe('complete')
  const prompts = h.prompts.length
  h.failSaves = 6
  for (let i = 0; i < 2; i++) {
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'unrelated', reason: 'answer' })
    await settle()
  }
  expect(h.failSaves).toBe(0)
  expect(h.prompts.length).toBe(prompts)
  expect(h.toasts!.filter((t) => t.includes('could not be saved')).length).toBe(1)
  expect((await $.command.run({ command: 'inflow', args: 'status' })).text).toContain('complete')

  h.failSaves = 3
  const labels = (await $.command.run({ command: 'inflow', args: 'sync-labels' })).text
  expect(labels).toContain('could not be saved')
  expect(labels).not.toContain('paused')
  expect((await $.command.run({ command: 'inflow', args: 'resume' })).text).toContain('already complete')
  expect(h.inflowCalls.filter((c) => c === 'make finish').length).toBe(1)
  expect((await preview($)).result).not.toContain('Run r1 is')
})

test('a save that fails in the change that completes the run pauses it, and resume completes it', async ($: any, on: any) => {
  const h = await resumed($, on, onlyApp1Left())
  h.delays = { 'git cleanup app-1': 150 }
  await report($)
  await endTurn($)
  for (let i = 0; i < 100 && !h.inflowCalls.includes('git cleanup app-1'); i++) await new Promise<void>((r) => setTimeout(() => r(), 5))
  expect(h.inflowCalls).toContain('git cleanup app-1')
  h.failSaves = 3
  await new Promise<void>((r) => setTimeout(() => r(), 250))
  await settle()
  expect(h.failSaves).toBe(0)
  expect(h.inflowCalls).not.toContain('make finish')
  expect(h.prompts.length).toBe(1)
  expect(h.prompts[0]).toContain('is paused')
  await $.command.run({ command: 'inflow', args: 'resume' })
  await settle()
  expect(diskState(h).status).toBe('complete')
  expect(h.inflowCalls.filter((c) => c === 'make finish').length).toBe(1)
})

test('a resume typed in a running run whose save fails pauses the run', async ($: any, on: any) => {
  const h = await resumed($, on)
  h.failSaves = 3
  const r = await $.command.run({ command: 'inflow', args: 'resume' })
  expect(r.text).toContain('is paused and was not resumed')
  expect(r.text).toContain('could not be saved (')
  await report($)
  await endTurn($)
  await settle()
  expect(h.inflowCalls).not.toContain('git gate app-1')
  expect((await $.command.run({ command: 'inflow', args: 'resume' })).text).toContain('Resumed run r1')
  await settle()
  expect(diskState(h).tickets['app-1'].status).toBe('merged')
})

const ownerPath = '/repo/.claude/inflow-runs/r1/owner.json'
const OWNED_AT = Date.UTC(2026, 11, 3, 11, 30)
const ownedBy = (h: Harness, pid: number) => h.files.set(ownerPath, JSON.stringify({ pid, sessionId: 'x', at: OWNED_AT }))
const command = async ($: any, args: string) => (await $.command.run({ command: 'inflow', args })).text as string
/** A saved run, with everything a test sets up before the session starts. */
const before = (on: any, setup: (h: Harness) => void = () => {}, saved: any = savedRun()) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set(statePath, JSON.stringify(saved))
  setup(h)
  return h
}

test('a failed save after a reload still shows that the run is paused', async ($: any, on: any) => {
  const h = before(on, (x) => ownedBy(x, 100))
  h.failSaves = 1
  await $.session.start(start())
  expect(h.failSaves).toBe(0)
  expect(h.toasts!.some((t) => t.includes('run r1 is paused'))).toBe(true)
})

test('state.json is replaced by renaming a temporary file over it', async ($: any, on: any) => {
  const h = await resumed($, on)
  const to: string[] = []
  expect(h.changed).toContain(`${statePath}.tmp`)
  for (const [i, p] of h.changed.entries()) if (p === statePath) to.push(h.changed[i - 1]!)
  expect(to.length > 0 && to.every((p) => p === `${statePath}.tmp`)).toBe(true)
  expect(h.files.has(`${statePath}.tmp`)).toBe(false)
})

for (const saved of ['saved', 'never saved']) {
  test(`after a crash resume starts a new agent in the same worktree and visit, the dead one's id ${saved}`, async ($: any, on: any) => {
    const run = savedRun()
    const step = run.tickets['app-1'].step as any
    step.guidance = 'Use the old API.'
    if (saved !== 'saved') step.agentId = null
    const h = before(on, (x) => ((x.agents = []), ownedBy(x, 200)), run)
    await $.session.start(start())
    // Nothing is written before the resume.
    expect(h.changed).toEqual([])
    expect(await command($, 'resume')).toContain('Resumed run r1')
    expect(JSON.parse(h.files.get(ownerPath)!).pid).toBe(100)
    await settle()
    expect(h.spawned.length).toBe(1)
    expect(h.spawned[0]!.cwd).toBe('/repo/.claude/worktrees/r1/app-1')
    expect(h.spawned[0]!.subagentType).toBe('inflow:stage-implement')
    expect(h.spawned[0]!.prompt).toContain('Stage: implement (visit 1)')
    expect(h.spawned[0]!.prompt).toContain('An earlier agent was interrupted')
    expect(h.spawned[0]!.prompt).toContain('unfinished work')
    expect(h.spawned[0]!.prompt).toContain('Use the old API.')
    const s = diskState(h)
    expect(s.tickets['app-1'].visits.implement).toBe(1)
    expect(s.abandonedAgents).toEqual(saved === 'saved' ? ['ag-1'] : [])
  })
}

test('after a crash the saved report of a dead agent is used and no agent starts', async ($: any, on: any) => {
  const run: any = savedRun()
  run.reports = { 'ag-1': { outcome: 'done', summary: 'Done.', file: '/h.md' } }
  const h = before(on, (x) => (x.agents = [liveAgent('ag-1', 'app-1 implement', 'killed')]), run)
  await $.session.start(start())
  await command($, 'resume')
  for (let i = 0; i < 100 && !h.inflowCalls.includes('git merge app-1'); i++) await new Promise<void>((r) => setTimeout(() => r(), 5))
  expect(h.inflowCalls).toContain('git gate app-1')
  await settle()
  expect(h.spawned.filter((x) => x.cwd.endsWith('app-1'))).toEqual([])
})

for (const id of ['ag-1', null]) {
  test(`after a reload a running agent is kept with the rest of its time (${id ? 'id saved' : 'id never saved'})`, async ($: any, on: any) => {
    const run = savedRun()
    Object.assign(run.tickets['app-1'].step as any, { agentId: id, startedAt: Date.UTC(2026, 11, 3, 11, 50) })
    const h = before(on, (x) => ownedBy(x, 100), run)
    await $.session.start(start())
    expect(diskState(h).status).toBe('paused')
    await command($, 'resume')
    await settle()
    expect(h.spawned).toEqual([])
    expect(diskState(h).tickets['app-1'].step.agentId).toBe('ag-1')
    // 10 of 30 minutes were used; the stand-in clock moves a millisecond a look.
    expect(h.timers.length).toBe(1)
    expect(Math.round(h.timers[0]! / 1000)).toBe(1200)
    // A second resume keeps the timer it has.
    await command($, 'resume')
    expect(h.timers.length).toBe(1)
    await report($)
    await endTurn($)
    await settle()
    expect(diskState(h).tickets['app-1'].status).toBe('merged')
  })
}

test('a kept agent whose time is used up gets one more second', async ($: any, on: any) => {
  const h = before(on, (x) => ownedBy(x, 100))
  h.files.set(statePath, h.files.get(statePath)!.replace('"startedAt":0', '"startedAt":1'))
  await $.session.start(start())
  await command($, 'resume')
  expect(h.timers).toEqual([1000])
  await settle()
})

for (const noPs of [false, true]) {
  test(`a run live in another session is left alone: nothing written, commands refused, guardrails on${noPs ? ' (no ps)' : ''}`, async ($: any, on: any) => {
    on('tool.call', { tool: 'Bash' }, () => ({ result: 'ran' }))
    on('session.cwd', () => ({ value: '/repo' }))
    const h = before(on, (x) => {
      ownedBy(x, 200)
      x.procs['200'] = 'Thu Dec  3 11:30:40 2026' // Within the slack.
      x.noPs = noPs
    })
    await $.session.start(start())
    expect(h.toasts!.some((t) => t.includes('live in another session'))).toBe(true)
    for (const args of ['status', 'resume', 'resolve app-1 retry', 'drop app-2', 'stop app-1', 'sync-labels']) {
      expect(await command($, args)).toContain('Run r1 into main is live in another session (process 200)')
    }
    expect((await $.tool.call({ tool: 'mcp__inflow__resolve', ticket: 'app-1', decision: 'retry' })).result).toContain('live in another session')
    expect((await preview($)).result).toContain('live in another session')
    expect((await showPlan($)).result).toContain('Run r1 into main')
    await endTurn($)
    await settle()
    expect(h.changed).toEqual([])
    expect(h.inflowCalls).toEqual([])
    const reset = () => $.tool.call({ tool: 'Bash', command: 'git reset --hard HEAD~1' })
    expect((await reset()).deny).toBeTruthy()
    // The run ended in its own session.
    h.files.delete('/repo/.claude/inflow-runs/active')
    expect((await reset()).deny).toBeUndefined()
    expect(await command($, 'status')).toContain('No workflow run in this session')
  })
}

test('once the other session is gone, resume reads what it saved last; a reused process number does not block it', async ($: any, on: any) => {
  const h = before(on, (x) => {
    ownedBy(x, 200)
    x.procs['200'] = 'Thu Dec  3 11:00:00 2026'
  })
  await $.session.start(start())
  expect(await command($, 'resume')).toContain('live in another session')
  const moved = savedRun()
  moved.tickets['app-1'] = { ...moved.tickets['app-1'], status: 'merged', step: null, stage: null, mergeCommit: 'c9' } as any
  h.files.set(statePath, JSON.stringify(moved))
  // After a reboot another program has the number.
  h.procs['200'] = 'Thu Dec  3 11:45:00 2026'
  const text = await command($, 'resume')
  await settle()
  expect(text).toContain('Resumed run r1')
  expect(text).toContain('app-1 One: merged as c9')
})

test('a run loaded as paused, then resumed in another session, is neither shown nor changed from memory', async ($: any, on: any) => {
  const h = before(on)
  await $.session.start(start())
  expect(await command($, 'status')).toContain('paused')
  ownedBy(h, 200)
  h.procs['200'] = 'Thu Dec  3 11:00:00 2026'
  await endTurn($)
  await settle()
  expect(await command($, 'drop app-2')).toContain('live in another session')
  expect(h.changed).toEqual([])
})

test('when two sessions resume at once, the one whose claim comes second is refused', async ($: any, on: any) => {
  const h = before(on)
  await $.session.start(start())
  h.procs['200'] = 'Thu Dec  3 11:00:00 2026'
  h.beforeClaim = () => ownedBy(h, 200)
  expect(await command($, 'resume')).toContain('live in another session')
  expect(h.changed).toEqual([])
  expect(h.inflowCalls).toEqual([])
})

test('a started run is owned by its session', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  await startRun($)
  await settle()
  expect(JSON.parse(h.files.get('/repo/.claude/inflow-runs/20261203-120000/owner.json')!)).toMatchObject({ pid: 100, sessionId: 'me' })
  expect(await command($, 'status')).toContain('Run 20261203-120000 into main')
})

test('a cancel whose state cannot be saved does not happen: nothing is stopped or deleted, and the run can be cancelled once saves work', async ($: any, on: any) => {
  const h = await resumed($, on, undefined, { 'beads release': { ok: true, status: 'open' } })
  const before = h.inflowCalls.length
  h.failSaves = 1000
  const r = await $.command.run({ command: 'inflow', args: 'cancel --yes' })
  expect(r.text).toContain('Run r1 was not cancelled: its state could not be saved. Nothing was stopped or deleted.')
  expect(h.inflowCalls.length).toBe(before)
  const status = (await $.command.run({ command: 'inflow', args: 'status' })).text
  expect(status).toContain('paused')
  expect(status).toContain('app-1 One: active in implement')

  h.failSaves = 0
  expect((await $.command.run({ command: 'inflow', args: 'resume' })).text).toContain('Resumed run r1')
  const done = await $.command.run({ command: 'inflow', args: 'cancel --yes' })
  expect(done.text).toContain('Cancelled run r1.')
  expect(h.inflowCalls).toContain('git cleanup app-1')
  expect(JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!).status).toBe('cancelled')
})

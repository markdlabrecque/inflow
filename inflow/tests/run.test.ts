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

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise<void>((r) => setTimeout(() => r(), 10))
}

type Harness = {
  inflowCalls: string[]
  files: Map<string, string>
  spawned: { prompt: string; cwd: string; subagentType: string; model?: string }[]
  registeredAgents: any[]
  notices: string[]
  /** What `git rev-parse HEAD` answers in a worktree; undefined keeps the default answer. */
  head?: string
}

/** Stand-ins for everything beneath the mod. inflow answers come from `answers`, keyed by command. */
function engine(on: any, answers: Record<string, unknown> = {}): Harness {
  const h: Harness = { inflowCalls: [], files: new Map(), spawned: [], registeredAgents: [], notices: [] }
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
  on('clock.after', () => ({ value: { cancel() {} } }))
  // The session is in a linked worktree, /repo: the engine's session.repo() answers the main checkout there.
  on('session.repo', () => ({ value: { root: '/main-checkout', remote: null, internal: false, name: null } }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.append', (_: unknown, e: any, next: any) => {
    h.notices.push(e.message.content.map((c: any) => c.text).join(''))
    return next(e)
  })
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', () => ({ value: answers['ui.open'] ?? { isPlaced: true } }))
  on('fs.exists', (_: unknown, e: any) => ({ value: h.files.has(e.path ?? e) }))
  on('fs.write', (_: unknown, e: any) => {
    h.files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.read', (_: unknown, e: any) => ({ value: h.files.get(e.path) ?? '' }))
  on('fs.remove', (_: unknown, e: any) => {
    h.files.delete(e.path ?? e)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  // Core sets a spawned agent's id, so a stand-in can only record the request.
  on('agent.spawn', (_: unknown, e: any) => {
    h.spawned.push({ prompt: e.prompt, cwd: e.cwd, subagentType: e.subagentType ?? e.subagent_type, model: e.model })
    return { model: 'opus' }
  })
  on('process.run', (_: unknown, e: any) => ({ value: { exitCode: 0, stdout: e.argv.includes('rev-parse') && e.argv.includes('HEAD') && h.head !== undefined ? `${h.head}\n` : e.argv[0] === 'git' ? '/repo\n' : 'v24\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('process.spawn', async function* (_: unknown, e: any) {
    const argv: string[] = e.argv
    const args = argv.slice(2, argv.indexOf('--repo'))
    expect(argv[argv.indexOf('--repo') + 1]).toBe('/repo')
    const cmd = ['check', 'init'].includes(args[0]!) ? args[0]! : `${args[0]} ${args[1]}`
    const flag = args.includes('--bead') ? '--bead' : args.includes('--ticket') ? '--ticket' : null
    const id = flag ? ` ${args[args.indexOf(flag) + 1]}` : ''
    h.inflowCalls.push(`${cmd}${id}`)
    const defaults: Record<string, unknown> = {
      'make preflight': PREFLIGHT,
      'make start': { ok: true },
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
    }
    const out = cmd === 'git merge' && !answers[cmd] ? { ok: true, status: 'merged', commit: `c${++merges}` } : (answers[cmd] ?? defaults[cmd])
    const code = out ? 0 : 1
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
  expect(previewed.result).toContain('Press Start on the Inflow board')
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

  // Here core started no agent, so the bead escalates and the main conversation hears about it.
  expect(h.notices.some((n) => n.includes('bead app-1 (One) escalated at implement'))).toBe(true)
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
  const final = h.notices.find((n) => n.includes('Workflow run r1 is complete'))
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

  // The stand-in spawn has no agent id, so app-1 escalates; the main conversation is told.
  expect(h.notices.some((n) => n.includes('app-1 (One) escalated at implement'))).toBe(true)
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
  expect(h.notices.at(-1)).toContain('dropped app-1')
  expect(h.notices.at(-1)).toContain('Dropped beads stay open in the plan')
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

test('the board previews a run, starts it from a button, and resolves an escalation', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(PANE(surface))
    expect((await ui.find({ type: 'Text', text: /Preview: plan app-e1/ }))?.text).toContain('2 bead(s) into main')
    const where = (await ui.find({ type: 'Text', text: /Checkout:/ }))?.text
    expect(where).toContain('/repo')
    expect(where).toContain('branch main')
    expect(where).not.toContain('/main-checkout')
    expect(await ui.find({ key: 'cancel' })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount(PANE('desktop'))
  await ui.press({ key: 'start' })
  await settle()
  expect(h.inflowCalls).toContain('git start app-1')
  // The stand-in spawn has no agent id, so app-1 escalates.
  expect((await ui.find({ type: 'Text', text: /^Run \d/ }))?.text).toContain('running')
  expect(await ui.find({ key: 'retry-app-1' })).toBeDefined()
  expect(await ui.find({ key: 'block-app-1' })).toBeDefined()
  expect(await ui.find({ key: 'retry-app-2' })).toBeUndefined()

  await ui.press({ key: 'guide-app-1' })
  await ui.input({ key: 'guidance-app-1', text: 'use the helper' })
  await settle()
  const st = JSON.parse([...h.files.entries()].find(([k]) => k.endsWith('state.json'))![1])
  const resolved = st.tickets['app-1'].history.find((x: any) => x.event === 'resolved: retry')
  expect(resolved.source).toBe('pane')
  expect(resolved.detail).toBe('use the helper')

  // app-1 escalated again (the spawn fails each time); drop it and detach app-2.
  await ui.press({ key: 'drop-app-1' })
  expect((await ui.find({ type: 'Text', text: /Drop app-1\?/ }))?.text).toContain('app-2 depends on it')
  await ui.press({ key: 'dropdetach-app-1' })
  await settle()
  expect(await ui.find({ type: 'Text', text: /dropped from the board; branch kept/ })).toBeDefined()
  expect(h.inflowCalls).toContain('git start app-2')
  await ui.unmount()
})

test('the board offers Resume on a paused run', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  expect((await ui.find({ type: 'Text', text: /^Run r1/ }))?.text).toContain('paused')
  await ui.press({ key: 'resume' })
  await settle()
  expect(h.inflowCalls).toEqual(['git reconcile', 'beads sync'])
  expect((await ui.find({ type: 'Text', text: /^Run r1/ }))?.text).toContain('running')
  expect(await ui.find({ key: 'resume' })).toBeUndefined()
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

test('a bead waiting for a slot says so in status and on the board pane', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(slotRun()))
  await $.session.start(start())
  const status = await $.command.run({ command: 'inflow', args: 'status' })
  expect(status.text).toContain('- app-2 Two: waiting for a free slot')
  expect(status.text).not.toContain('waiting on')
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await ui.find({ type: 'Text', text: /^waiting for a free slot$/ })).toBeDefined()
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

test('retry with guidance opens its field on the terminal too', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await preview($)
  await startRun($)
  await settle()
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await ui.find({ key: 'guide-app-1' })).toBeDefined()
  await ui.press({ key: 'guide-app-1' })
  expect(await ui.find({ key: 'guidance-app-1' })).toBeDefined()
  await ui.input({ key: 'guidance-app-1', text: 'negative: throw' })
  await settle()
  const st = JSON.parse([...h.files.entries()].find(([k]) => k.endsWith('state.json'))![1])
  expect(st.tickets['app-1'].history.find((x: any) => x.event === 'resolved: retry')?.detail).toBe('negative: throw')
  await ui.unmount()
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

const headingTexts = async (ui: any) => {
  const out: Record<string, boolean> = {}
  for (const h of ['In progress', 'Queued', 'Completed']) out[h] = !!(await ui.find({ type: 'Text', text: new RegExp(`^${h} \\(`) }))
  return out
}

test('the board shows In progress, Queued and Completed with counts, empty groups too', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(slotRun()))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await headingTexts(ui)).toEqual({ 'In progress': true, Queued: true, Completed: true })
  expect(await ui.find({ type: 'Text', text: /^In progress \(1\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Queued \(1\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Completed \(0\)$/ })).toBeDefined()
  // The running bead shows stage, attempt and model on line 2, and no buttons until opened.
  expect(await ui.find({ type: 'Text', text: /^implement · attempt 1 · sonnet$/ })).toBeDefined()
  expect(await ui.find({ key: 'stop-app-1' })).toBeUndefined()
  expect(await ui.find({ key: 'drop-app-2' })).toBeUndefined()
  await ui.press({ key: 'x-app-1' })
  expect(await ui.find({ key: 'stop-app-1' })).toBeDefined()
  await ui.press({ key: 'x-app-2' })
  expect(await ui.find({ key: 'drop-app-2' })).toBeDefined()
  await ui.unmount()
})

test('a bead moves from Queued through In progress to Completed in one mounted pane', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(slotRun()))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  await ui.press({ key: 'resume' })
  await settle()
  expect(await ui.find({ type: 'Text', text: /^Queued \(1\)$/ })).toBeDefined()

  // app-1 merges; app-2 leaves Queued and, as the stand-in spawn has no agent id, escalates.
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(await ui.find({ type: 'Text', text: /^Queued \(0\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Completed \(1\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^In progress \(1\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^merged as c1$/ })).toBeDefined()
  expect(await ui.find({ key: 'retry-app-2' })).toBeDefined()

  // Dropping it moves it to Completed, marked dropped and not counted as merged.
  await ui.press({ key: 'drop-app-2' })
  await ui.press({ key: 'dropok-app-2' })
  await settle()
  expect(await ui.find({ type: 'Text', text: /^In progress \(0\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Completed \(1, 1 dropped\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^dropped: dropped from the board; branch kept$/ })).toBeDefined()
  await ui.unmount()
})

test('a bead that needs a decision is listed first with its buttons, a running bead only when opened', async ($: any, on: any) => {
  const h = engine(on)
  const saved = slotRun()
  saved.tickets['app-2'].status = 'escalated'
  saved.tickets['app-2'].stage = 'verify'
  saved.tickets['app-2'].escalation = { reason: 'gates failed three times', stage: 'verify', at: 0 } as any
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  const two = await ui.find({ key: 'x-app-2' })
  const one = await ui.find({ key: 'x-app-1' })
  expect(two).toBeDefined()
  expect(one).toBeDefined()
  const keys = (await ui.findAll({ type: 'Button' })).map((b: any) => b.key)
  expect(keys.indexOf('x-app-2') >= 0 && keys.indexOf('x-app-2') < keys.indexOf('x-app-1')).toBe(true)
  expect(await ui.find({ type: 'Text', text: /^needs a decision · verify · attempt 1 · / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /gates failed three times/ })).toBeDefined()
  for (const k of ['retry', 'guide', 'goto', 'block', 'drop']) expect(await ui.find({ key: `${k}-app-2` })).toBeDefined()
  expect(await ui.find({ key: 'stop-app-1' })).toBeUndefined()
  expect(await ui.find({ key: 'drop-app-1' })).toBeUndefined()
  await ui.unmount()
})

test('the preview puts every bead in Queued, with Start and Cancel', async ($: any, on: any) => {
  engine(on)
  await $.session.start(start())
  await preview($)
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await ui.find({ type: 'Text', text: /^In progress \(0\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Queued \(2\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Completed \(0\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^starts now · haiku$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^waiting on app-1 · sonnet$/ })).toBeDefined()
  expect(await ui.find({ key: 'start' })).toBeDefined()
  expect(await ui.find({ key: 'cancel' })).toBeDefined()
  await ui.unmount()
})

test('with 24 beads in a 40-column pane no row label is longer than the pane', async ($: any, on: any) => {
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
      ...base, iid: id, ref: id, dependsOn: [], title: `A rather long title for bead number ${i + 1} that cannot fit`,
      status: statuses[i % 4], stage: i % 4 === 0 ? 'implement' : null, step: null, visits: i % 4 === 0 ? { implement: 1 } : {},
      mergeCommit: 'abcdef0123456789', dropped: { by: 'pane', reason: 'no longer needed\nbecause of a long\nreason that goes on and on', at: 0 },
    }
  }
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE_AT(40))
  for (let i = 1; i <= 24; i++) {
    const label = (await ui.find({ key: `x-app-${i}` }))?.text ?? ''
    expect(label.length > 0).toBe(true)
    expect(label.length <= 40).toBe(true)
  }
  const droppedRows = await ui.findAll({ type: 'Text', text: /^dropped: / })
  expect(droppedRows.length).toBe(6)
  for (const t of droppedRows) {
    expect(t.text.includes('\n')).toBe(false)
    expect(t.text.length <= 38).toBe(true)
  }
  expect(await ui.find({ type: 'Text', text: /^Completed \(6, 6 dropped\)$/ })).toBeDefined()
  await ui.unmount()
})

test('after the run ends the board keeps its final state until the next preview', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['app-2'] = { ...saved.tickets['app-2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['app-1']!.dependsOn = []
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  await ui.press({ key: 'resume' })
  await settle()
  await $.tool.call({ tool: 'mcp__inflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(JSON.parse(h.files.get('/repo/.claude/inflow-runs/r1/state.json')!).status).toBe('complete')

  // The finished run stays on the board, every bead in Completed.
  expect(await ui.find({ type: 'Text', text: /^Run r1 into main: complete$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^In progress \(0\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Queued \(0\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Completed \(2\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^merged as c1$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^No workflow run/ })).toBeUndefined()

  // The next preview replaces it.
  await preview($)
  await settle()
  expect(await ui.find({ type: 'Text', text: /^Run r1 into main/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Preview: plan app-e1, 2 bead\(s\) into main$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Queued \(2\)$/ })).toBeDefined()
  expect(await ui.find({ key: 'start' })).toBeDefined()
  await ui.unmount()
})

test('a blocked bead shows blocked and its reason, not a stage', async ($: any, on: any) => {
  const h = engine(on)
  const saved = slotRun()
  const t = saved.tickets['app-2']
  t.status = 'blocked'
  t.stage = null
  t.escalation = null
  t.history = [...(t.history ?? []), { at: 0, source: 'pane', event: 'blocked', detail: 'waiting on a vendor' }]
  h.files.set('/repo/.claude/inflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/inflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await ui.find({ type: 'Text', text: /^needs a decision · blocked$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^blocked: waiting on a vendor$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /starting|blocked at start/ })).toBeUndefined()
  expect(await ui.find({ key: 'retry-app-2' })).toBeDefined()
  await ui.unmount()
})

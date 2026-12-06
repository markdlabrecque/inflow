import { expect, test } from 'claude-code/testing'

// The test runner has timers; the mod's environment types don't declare them.
declare const setTimeout: (fn: () => void, ms: number) => unknown

const CONFIG = {
  version: 1,
  defaults: { model: 'sonnet', effort: 'medium', maxParallel: 2, stageTimeoutMs: 1_800_000, maxVisits: 5 },
  tracker: { provider: 'auto', labels: { inProgress: 'ip', done: 'done' } },
  worktree: { root: '.claude/worktrees', setup: null, teardown: null },
  branchPrefix: 'wf',
  gates: { test: { name: 'test', run: 'true', timeoutMs: 600_000 } },
  start: 'implement',
  stages: {
    implement: { kind: 'agent', name: 'implement', mission: 'Do {{ticket.ref}} in {{worktree}}', model: 'opus', effort: 'high', tools: ['Read', 'Edit'], timeoutMs: 1_800_000, maxVisits: 5, onExhausted: 'escalate', next: 'verify', outcomes: null },
    verify: { kind: 'gate', name: 'verify', gates: ['test'], outcomes: { pass: 'merge', fail: 'implement' }, timeoutMs: 1_800_000, maxVisits: 3, onExhausted: 'escalate' },
  },
  merge: { requiredGates: ['test'], onGateFail: 'implement', message: 'Merge {{ticket.ref}}' },
  resolveConflicts: { model: 'sonnet', effort: 'high', mission: 'Resolve', timeoutMs: 1_800_000, maxVisits: 2 },
}

const PREFLIGHT = {
  ok: true,
  problems: [],
  warnings: [],
  integration: { root: '/repo', branch: 'main', head: 'h0' },
  tracker: { provider: 'gitlab', host: 'git.example.test', project: 'group/app' },
  graph: {
    ok: true,
    tickets: [
      { key: 'group/app#1', ref: '#1', iid: 1, title: 'One', url: 'u1', dependsOn: [] },
      { key: 'group/app#2', ref: '#2', iid: 2, title: 'Two', url: 'u2', dependsOn: [{ key: 'group/app#1', ref: '#1', sources: ['description'] }] },
    ],
    ready: ['group/app#1'],
    satisfied: [],
    problems: [],
    warnings: [],
  },
}

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise<void>((r) => setTimeout(() => r(), 10))
}


type Harness = {
  wfCalls: string[]
  files: Map<string, string>
  spawned: { prompt: string; cwd: string; subagentType: string }[]
  registeredAgents: any[]
  notices: string[]
}

/** Stand-ins for everything beneath the mod. wf answers come from `answers`, keyed by command. */
function engine(on: any, answers: Record<string, unknown> = {}): Harness {
  const h: Harness = { wfCalls: [], files: new Map(), spawned: [], registeredAgents: [], notices: [] }
  let merges = 0
  let now = Date.UTC(2026, 11, 3, 12, 0, 0)
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('tool.register', (_: unknown, e: any) => ({ value: { tool: `mcp__workflow__${e.name}` } }))
  on('agent.register', (_: unknown, e: any) => {
    h.registeredAgents.push(e)
    return { value: { agent: `workflow:${e.name}` } }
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
    h.spawned.push({ prompt: e.prompt, cwd: e.cwd, subagentType: e.subagentType ?? e.subagent_type })
    return { model: 'opus' }
  })
  on('process.run', (_: unknown, e: any) => ({ value: { exitCode: 0, stdout: e.argv[0] === 'git' ? '/repo\n' : 'v24\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('process.spawn', async function* (_: unknown, e: any) {
    const argv: string[] = e.argv
    const args = argv.slice(2, argv.indexOf('--repo'))
    expect(argv[argv.indexOf('--repo') + 1]).toBe('/repo')
    const cmd = ['check', 'preflight', 'init'].includes(args[0]!) ? args[0]! : `${args[0]} ${args[1]}`
    const ticket = args.includes('--ticket') ? ` ${args[args.indexOf('--ticket') + 1]}` : ''
    h.wfCalls.push(`${cmd}${ticket}`)
    const defaults: Record<string, unknown> = {
      preflight: PREFLIGHT,
      check: { ok: true, errors: [], warnings: [], config: CONFIG },
      'tracker fetch': { ok: true },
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

test('run previews, start begins the first ready ticket with its stage settings', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  const previewed = await $.command.run({ command: 'workflow', args: 'run 1 2' })
  expect(previewed.text).toContain('Ready to run 2 ticket(s) into main')
  expect(previewed.text).toContain('#2 Two, after #1 (description)')
  expect(previewed.text).toContain('Run /workflow-start (or /workflow start) to begin, or press Start on the Workflow board.')
  expect(h.wfCalls).toEqual(['preflight'])

  const started = await $.command.run({ command: 'workflow', args: 'start' })
  expect(started.text).toContain('Started run 20261203-120000')
  await settle()

  const implement = h.registeredAgents.find((a) => a.name === 'stage-implement')
  expect(implement.model).toBe('opus')
  expect(implement.effort).toBe('high')
  expect(implement.tools).toEqual(['Read', 'Edit', 'mcp__workflow__report'])
  expect(h.registeredAgents.find((a) => a.name === 'resolve-conflicts').tools).toBeUndefined()

  expect(h.wfCalls).toEqual(['preflight', 'check', 'preflight', 'tracker fetch 1', 'tracker label 1', 'git start 1'])
  expect(h.spawned.length).toBe(1)
  expect(h.spawned[0]!.subagentType).toBe('workflow:stage-implement')
  expect(h.spawned[0]!.cwd).toBe('/repo/.claude/worktrees/20261203-120000/1')
  expect(h.spawned[0]!.prompt).toContain('Do #1 in /repo/.claude/worktrees/20261203-120000/1')
  expect(h.spawned[0]!.prompt).toContain('Allowed outcomes for the report tool: done, escalate.')
  expect(h.files.get('/repo/.claude/workflow-runs/active')).toBe('20261203-120000\n')

  // Here core started no agent, so the ticket escalates and the main conversation hears about it.
  expect(h.notices.some((n) => n.includes('ticket #1 (One) escalated at implement'))).toBe(true)
  const status = await $.command.run({ command: 'workflow', args: 'status' })
  expect(status.text).toContain('#2 Two: waiting on #1')
})

test('preflight problems stop the run before anything starts', async ($: any, on: any) => {
  const h = engine(on, { preflight: { ...PREFLIGHT, ok: false, problems: ['the label "ip" does not exist in group/app'] } })
  await $.session.start(start())
  const r = await $.command.run({ command: 'workflow', args: 'run 1 2' })
  expect(r.text).toContain('Preflight found problems, so nothing was started:')
  expect(r.text).toContain('the label "ip" does not exist')
  expect((await $.command.run({ command: 'workflow', args: 'start' })).text).toContain('Nothing to start')
  expect(h.wfCalls).toEqual(['preflight'])
})

/** A run saved mid-flight: #1 is in implement with agent ag-1 running, #2 waits on #1. */
function savedRun() {
  const ticket = (iid: string, extra: object) => ({
    iid, ref: `#${iid}`, title: iid === '1' ? 'One' : 'Two', url: '', dependsOn: iid === '2' ? ['1'] : [],
    status: 'waiting', stage: null, step: null, visits: {}, lastFailure: null, guidance: null, escalation: null,
    lastSummary: null, mergeCommit: null, warnings: [], history: [], ...extra,
  })
  return {
    version: 1, runId: 'r1', status: 'running',
    integration: { root: '/repo', branch: 'main', startHead: 'h0', lastMergeHead: null },
    config: CONFIG, order: ['1', '2'],
    tickets: {
      '1': ticket('1', { status: 'active', stage: 'implement', visits: { implement: 1 }, step: { kind: 'agent', stage: 'implement', visit: 1, launched: true, agentId: 'ag-1', nudged: false, startedAt: 0 } }),
      '2': ticket('2', {}),
    },
    mergeQueue: [], reports: {}, abandonedAgents: [], createdAt: 0, completedAt: null,
  }
}

test('a saved run pauses on session start, resumes, and finishes through report, gates and merge', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/workflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/workflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  expect((await $.command.run({ command: 'workflow', args: 'status' })).text).toContain('paused')

  const resumed = await $.command.run({ command: 'workflow', args: 'resume' })
  expect(resumed.text).toContain('Resumed run r1')
  expect(h.wfCalls).toEqual(['git reconcile'])

  const bad = await $.tool.call({ tool: 'mcp__workflow__report', outcome: 'approve', summary: 'x', agentId: 'ag-1' })
  expect(String(bad.result)).toContain('outcome must be one of: done, escalate')
  const stranger = await $.tool.call({ tool: 'mcp__workflow__report', outcome: 'done', summary: 'x', agentId: 'ag-9' })
  expect(String(stranger.result)).toContain('not running a workflow step')
  const good = await $.tool.call({ tool: 'mcp__workflow__report', outcome: 'done', summary: 'Implemented.', agentId: 'ag-1' })
  expect(String(good.result)).toContain('Recorded outcome "done"')
  expect(h.files.get('/repo/.claude/workflow-runs/r1/1/handoff/implement-1.md')).toContain('Implemented.')

  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  expect(h.wfCalls.slice(1)).toEqual([
    'git gate 1', 'git merge 1', 'tracker label 1', 'git cleanup 1',
    'tracker fetch 2', 'tracker label 2', 'git start 2',
  ])
  const status = await $.command.run({ command: 'workflow', args: 'status' })
  expect(status.text).toContain('#1 One: merged as c1')
  const state = JSON.parse(h.files.get('/repo/.claude/workflow-runs/r1/state.json')!)
  expect(state.integration.lastMergeHead).toBe('c1')
  expect(state.tickets['1'].status).toBe('merged')
})

test('a resume lists escalated tickets and what waits on them', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['1'].status = 'escalated'
  saved.tickets['1'].step = null
  saved.tickets['1'].escalation = { reason: 'merging failed: uncommitted changes', stage: 'merge', at: 0 }
  h.files.set('/repo/.claude/workflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/workflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  const r = await $.command.run({ command: 'workflow', args: 'resume' })
  expect(r.text).toContain('Waiting for a decision')
  expect(r.text).toContain('#1 escalated at merge: merging failed: uncommitted changes (#2 waits on it)')
  expect(r.text).toContain('/workflow resolve 1 retry    run the merge again')
  expect(r.text).toContain('/workflow drop 1 --dependents=detach    drop it, keeping its branch; #2 continues without it')
  expect(r.text).toContain('or in chat: "retry #1" or "drop #1"')
})

test('a resume that does not match git is refused', async ($: any, on: any) => {
  const h = engine(on, { 'git reconcile': { ok: true, consistent: false, problems: ['#1 is active but its worktree is missing'] } })
  h.files.set('/repo/.claude/workflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/workflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const r = await $.command.run({ command: 'workflow', args: 'resume' })
  expect(r.text).toContain("doesn't match git, so it was not resumed")
  expect(r.text).toContain('worktree is missing')
})

test('the last ticket merging completes the run and tells the main conversation', async ($: any, on: any) => {
  const h = engine(on)
  const saved = savedRun()
  saved.tickets['2'] = { ...saved.tickets['2'], status: 'merged', mergeCommit: 'c0' } as any
  saved.tickets['1']!.dependsOn = []
  h.files.set('/repo/.claude/workflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/workflow-runs/r1/state.json', JSON.stringify(saved))
  await $.session.start(start())
  await $.command.run({ command: 'workflow', args: 'resume' })
  await $.tool.call({ tool: 'mcp__workflow__report', outcome: 'done', summary: 'Done.', agentId: 'ag-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'ag-1', reason: 'answer' })
  await settle()
  const state = JSON.parse(h.files.get('/repo/.claude/workflow-runs/r1/state.json')!)
  expect(state.status).toBe('complete')
  expect(h.files.has('/repo/.claude/workflow-runs/active')).toBe(false)
  const final = h.notices.find((n) => n.includes('Workflow run r1 is complete'))
  expect(final).toContain('nothing was pushed')
  expect(final).toContain('- merged #1 One as c1')
})

test('argument-free commands and chat tools preview and start a run; guardrails hold during it', async ($: any, on: any) => {
  const h = engine(on)
  on('session.cwd', () => ({ value: '/repo' }))
  await $.session.start(start())
  expect((await $.command.run({ command: 'workflow-start', args: '' })).text).toContain('Nothing to start')

  const previewed = await $.tool.call({ tool: 'mcp__workflow__preview_run', tickets: ['1', '2'] })
  expect(previewed.result).toContain('Ready to run 2 ticket(s) into main')
  expect((await $.command.run({ command: 'workflow-start', args: '' })).text).toContain('Started run')
  await settle()
  expect(h.spawned.length).toBe(1)

  const edit = await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.js', old_string: 'a', new_string: 'b' })
  expect(edit.deny).toContain('read-only')
  const commit = await $.tool.call({ tool: 'Bash', command: 'git commit -am x' })
  expect(commit.deny).toContain('git commit is not allowed')
  const append = await $.tool.call({ tool: 'Bash', command: "echo 'Appended line.' >> README.md && git diff README.md" })
  expect(append.deny).toContain('writes /repo/README.md')

  // The stand-in spawn has no agent id, so ticket 1 escalates; the main conversation is told.
  expect(h.notices.some((n) => n.includes('#1 (One) escalated at implement'))).toBe(true)
  const ask = await $.tool.call({ tool: 'mcp__workflow__resolve', ticket: '1', decision: 'ask_user' })
  expect(ask.result).toContain('stays escalated')
  const bad = await $.tool.call({ tool: 'mcp__workflow__resolve', ticket: '1', decision: 'goto', stage: 'nope' })
  expect(bad.result).toContain('is not a stage')
  const drop = await $.command.run({ command: 'workflow', args: 'drop 1' })
  expect(drop.text).toContain('#2 depends on #1')
  const dropped = await $.command.run({ command: 'workflow', args: 'drop 1 --dependents=drop not needed' })
  expect(dropped.text).toContain('Dropped #1. Its branch is kept. Also dropped #2.')
  await settle()
  expect(h.wfCalls.filter((c) => c.startsWith('tracker label') || c.startsWith('git cleanup'))).toEqual(['tracker label 1', 'tracker label 1'])
  expect(h.notices.at(-1)).toContain('dropped #1')
})

test('start checks again and refuses if the checkout became dirty after the preview', async ($: any, on: any) => {
  const answers: Record<string, unknown> = {}
  const h = engine(on, answers)
  await $.session.start(start())
  await $.command.run({ command: 'workflow', args: 'run 1 2' })
  answers.preflight = { ok: false, problems: ['the checkout has uncommitted changes to 1 tracked file(s)'], warnings: [] }
  const r = await $.command.run({ command: 'workflow-start', args: '' })
  expect(r.text).toContain('Things changed since the preview, so nothing was started')
  expect(r.text).toContain('uncommitted changes')
  expect(h.wfCalls).toEqual(['preflight', 'check', 'preflight'])
  expect((await $.command.run({ command: 'workflow', args: 'status' })).text).toContain('A run is previewed')
})

const PANE = (surface: 'terminal' | 'desktop') => ({
  plugin: 'workflow',
  component: 'Pane',
  requestId: 'workflow-board',
  surface,
  props: { title: 'Workflow', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
}) as const

test('the board previews a run, starts it from a button, and resolves an escalation', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await $.command.run({ command: 'workflow', args: 'run 1 2' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(PANE(surface))
    expect((await ui.find({ type: 'Text', text: /Preview: 2 ticket/ }))?.text).toContain('into main')
    expect(await ui.find({ key: 'cancel' })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount(PANE('desktop'))
  await ui.press({ key: 'start' })
  await settle()
  expect(h.wfCalls).toContain('git start 1')
  // The stand-in spawn has no agent id, so #1 escalates.
  expect((await ui.find({ type: 'Text', text: /^Run \d/ }))?.text).toContain('running')
  expect(await ui.find({ key: 'retry-1' })).toBeDefined()
  expect(await ui.find({ key: 'block-1' })).toBeDefined()
  expect(await ui.find({ key: 'retry-2' })).toBeUndefined()

  await ui.press({ key: 'guide-1' })
  await ui.input({ key: 'guidance-1', text: 'use the helper' })
  await settle()
  const st = JSON.parse([...h.files.entries()].find(([k]) => k.endsWith('state.json'))![1])
  const resolved = st.tickets['1'].history.find((x: any) => x.event === 'resolved: retry')
  expect(resolved.source).toBe('pane')
  expect(resolved.detail).toBe('use the helper')

  // #1 escalated again (the spawn fails each time); drop it and detach #2.
  await ui.press({ key: 'drop-1' })
  expect((await ui.find({ type: 'Text', text: /Drop #1\?/ }))?.text).toContain('#2 depends on it')
  await ui.press({ key: 'dropdetach-1' })
  await settle()
  expect((await ui.find({ type: 'Text', text: /dropped from the board; branch kept/ }))).toBeDefined()
  expect(h.wfCalls).toContain('git start 2')
  await ui.unmount()
})

test('the board offers Resume on a paused run', async ($: any, on: any) => {
  const h = engine(on)
  h.files.set('/repo/.claude/workflow-runs/active', 'r1\n')
  h.files.set('/repo/.claude/workflow-runs/r1/state.json', JSON.stringify(savedRun()))
  await $.session.start(start())
  const ui = await $.ui.mount(PANE('terminal'))
  expect((await ui.find({ type: 'Text', text: /^Run r1/ }))?.text).toContain('paused')
  await ui.press({ key: 'resume' })
  await settle()
  expect(h.wfCalls).toEqual(['git reconcile'])
  expect((await ui.find({ type: 'Text', text: /^Run r1/ }))?.text).toContain('running')
  expect(await ui.find({ key: 'resume' })).toBeUndefined()
  await ui.unmount()
})

test('a board the surface does not place says how to show it', async ($: any, on: any) => {
  engine(on, { 'ui.open': { isPlaced: false, reason: 'terminal narrower than 144 columns' } })
  await $.session.start(start())
  const r = await $.command.run({ command: 'workflow', args: 'run 1 2' })
  expect(r.text).toContain('The Workflow board is open but not shown yet (terminal narrower than 144 columns). Run /workflow-status to show it.')
})

test('retry with guidance opens its field on the terminal too', async ($: any, on: any) => {
  const h = engine(on)
  await $.session.start(start())
  await $.command.run({ command: 'workflow', args: 'run 1 2' })
  await $.command.run({ command: 'workflow-start', args: '' })
  await settle()
  const ui = await $.ui.mount(PANE('terminal'))
  expect(await ui.find({ key: 'guide-1' })).toBeDefined()
  await ui.press({ key: 'guide-1' })
  expect(await ui.find({ key: 'guidance-1' })).toBeDefined()
  await ui.input({ key: 'guidance-1', text: 'negative: throw' })
  await settle()
  const st = JSON.parse([...h.files.entries()].find(([k]) => k.endsWith('state.json'))![1])
  expect(st.tickets['1'].history.find((x: any) => x.event === 'resolved: retry')?.detail).toBe('negative: throw')
  await ui.unmount()
})

test('init writes the workflow file and says what to review; check points to init when it is missing', async ($: any, on: any) => {
  const h = engine(on, {
    init: {
      ok: true, file: '/repo/.claude/workflow.yaml', overwritten: false, placeholderGate: false, ddev: true,
      gates: [{ name: 'test', run: 'vendor/bin/phpunit', source: 'phpunit.xml.dist' }],
      gitignoreAdded: ['.claude/workflow-runs/'], errors: [],
      warnings: [{ path: 'worktree.setup', message: 'DDEV project' }],
    },
    check: { ok: false, error: { kind: 'config_missing', message: 'no workflow file' } },
  })
  await $.session.start(start())
  const missing = await $.command.run({ command: 'workflow-check', args: '' })
  expect(missing.text).toContain('Run /workflow init')
  const r = await $.command.run({ command: 'workflow', args: 'init' })
  expect(r.text).toContain('Wrote .claude/workflow.yaml.')
  expect(r.text).toContain('- test: vendor/bin/phpunit   (from phpunit.xml.dist)')
  expect(r.text).toContain('Added to .gitignore: .claude/workflow-runs/')
  expect(r.text).toContain('warning, worktree.setup: DDEV project')
  expect(h.wfCalls).toEqual(['check', 'init'])
})

test('init will not replace an existing file without --force', async ($: any, on: any) => {
  engine(on, { init: { ok: false, error: { kind: 'config_exists', message: 'exists' } } })
  await $.session.start(start())
  const r = await $.command.run({ command: 'workflow-init', args: '' })
  expect(r.text).toContain('/workflow init --force')
})

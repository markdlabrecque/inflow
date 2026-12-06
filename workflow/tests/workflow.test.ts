import { expect, test } from 'claude-code/testing'

// Nothing sits beneath the plugin: each hook here stands for the engine.
function engine(on: any) {
  const registered: { commands: string[]; tools: string[] } = { commands: [], tools: [] }
  on('command.register', (_: unknown, e: any) => {
    registered.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('tool.register', (_: unknown, e: any) => {
    registered.tools.push(e.name)
    return { value: { tool: `mcp__workflow__${e.name}` } }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: '/nowhere' }))
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.exists', () => ({ value: false }))
  return registered
}

test('session start registers the command and the report tool', async ($: any, on: any) => {
  const registered = engine(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  expect(registered.commands).toEqual(['workflow', 'workflow-init', 'workflow-check', 'workflow-start', 'workflow-status', 'workflow-resume', 'workflow-sync-labels'])
  expect(registered.tools).toEqual(['report', 'preview_run', 'start_run', 'resolve', 'run_status'])
})

test('status with no run says so', async ($: any, on: any) => {
  engine(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  const r = await $.command.run({ command: 'workflow', args: 'status' })
  expect(r.text).toBe('No workflow run in this session.')
})

test('the report tool is hidden from the main conversation and offered to workflow agents', async ($: any, on: any) => {
  engine(on)
  await $.session.start({ cwd: '/nowhere', surface: 'terminal', isInteractive: true })
  const main = await $.tool.offer({ tool: 'mcp__workflow__report', for: 'list' })
  expect(main.isOffered).toBe(false)
  const agent = await $.tool.offer({ tool: 'mcp__workflow__report', for: 'list', agentId: 'a1', subagentType: 'workflow:stage-plan' })
  expect(agent.isOffered).toBe(true)
  const other = await $.tool.offer({ tool: 'mcp__workflow__report', for: 'list', agentId: 'a2', subagentType: 'Explore' })
  expect(other.isOffered).toBe(false)
})

test('workflow agent types are kept from the model', async ($: any, on: any) => {
  engine(on)
  on('agent.offer', () => ({ isOffered: true }))
  const ours = await $.agent.offer({ agent: 'workflow:stage-plan', description: '', source: 'plugin' })
  expect(ours.isOffered).toBe(false)
  const theirs = await $.agent.offer({ agent: 'Explore', description: '', source: 'builtin' })
  expect(theirs.isOffered).toBe(true)
})

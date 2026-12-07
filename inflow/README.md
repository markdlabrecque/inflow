# inflow

A Claude Code plugin in two phases, each a skill:

- **`/inflow:plan <idea | ticket refs>`** reads the input and the code, asks only what they can't answer, settles
  gaps in the tickets (updating a ticket only with your permission), investigates dependencies, sizes the work into
  beads with an implementer model each, and writes the whole graph to beads in one step. The plan is done when you
  approve it. If you refuse an update to a ticket that has gaps, planning stops and no beads are written.
- **`/inflow:make [epic id]`** checks for `bd`, a beads database and an approved plan with open work, and refuses,
  changing nothing, if any is missing. Otherwise it previews the run; you press Start on the board or say to start.
  Each bead gets its own branch and worktree cut from the session's branch, runs through the stages in
  `.claude/inflow.yaml` (subagents with their own mission, model and tools, or shell gates), and merges back with
  `--no-ff` once its gates pass on the exact content being merged. Nothing is pushed.

The design is in [docs/PRD-inflow.md](../docs/PRD-inflow.md). An example workflow file is in
[examples/inflow.yaml](examples/inflow.yaml).

## Install

```
claude plugin marketplace add markdlabrecque/inflow
claude plugin install inflow@inflow
```

## Requirements

- macOS or Linux, x64 or arm64. Other platforms get a "not supported" message.
- Node 22.18 or later, for the `inflow` CLI.
- `glab` or `gh`, signed in, only when plans come from tracker tickets.
- `bd` comes with the plugin: at the first session start inflow downloads beads 1.3.4 for your OS and
  architecture (48 to 54 MB) from the official GitHub release into `${CLAUDE_PLUGIN_DATA}/bd/1.3.4/`, checks it
  against the SHA-256 pinned in `cli/src/bd/pins.ts`, and always uses that copy. It never installs anything
  system-wide or changes your PATH. Offline, the session starts anyway; plan and make retry the download.

## Running by hand and under supervision

An agent may start `/inflow:plan` and `/inflow:make`, but only when the person asked for that phase, directly or
through a coordinator. Ticket permission, plan approval and the go-ahead to start a run stay the person's: a relayed
yes counts only when it is the person's own answer. A supervised agent runs both phases by invoking the two skills
and relaying each question to the person.

To run the CLI by hand, find the installed copy under the plugin cache and give it the plugin data folder:

```
CLAUDE_PLUGIN_DATA="$HOME/.claude/plugins/data/inflow-inflow" \
  node ~/.claude/plugins/cache/inflow/inflow/<version>/cli/bin/inflow.ts <command>
```

Replace `<version>` with the installed version (`ls ~/.claude/plugins/cache/inflow/inflow`). The data folder is
`${CLAUDE_PLUGIN_DATA}` as the plugin sees it; if yours differs, use that path. Nothing is added to your PATH.

## Beads

The beads database lives in `.beads/` at the root of the repository's main worktree and is shared by its linked
worktrees. It stays on this machine: inflow keeps it out of git through `.git/info/exclude`, and creates it without
letting `bd init` commit, edit `.gitignore`, install hooks or touch `AGENTS.md`/`CLAUDE.md`. If `.beads/` was made by
another `bd`, inflow stops and asks you before touching it.

During a run only the orchestrator writes beads: a bead is claimed when it starts and closed when it merges. A
dropped bead goes back to open with the `inflow:dropped` label, so whatever depends on it stays blocked.

## Implementer model

Each bead names a model (`haiku`, `sonnet` or `opus`) for the `implement` stage. `stages.implement.model` in
`inflow.yaml`, if set, overrides every bead's. After two failed attempts (gates failed, or review asked for changes; one run that fails several gates is one attempt)
the next attempt steps up a model; the board shows step-ups.

## Board

The board pane groups the run's beads under three headings with counts, in this order:

- **In progress**: active and merging beads, plus escalated and blocked ones. Escalated and blocked beads come
  first, are marked "needs a decision", and show their actions (Retry, Retry with guidance, Go to stage, Block, Drop)
  without being opened. Each row shows the bead id and title, then its current stage, attempt and model.
- **Queued**: waiting beads, each saying which beads it waits on, or that it waits for a free slot.
- **Completed**: merged beads, and dropped ones, marked "dropped" with the branch kept. The heading counts merged
  beads and gives dropped ones apart: "Completed (3, 1 dropped)".

An empty group still shows its heading, with 0. Other beads show their actions only when you open them; opening one
also shows its full title, worktree link, last failure, handoff notes, history and model step-ups. Titles are
shortened to the pane width rather than wrapped.

Before a run the board is the preview: every bead is in Queued ("starts now", "waiting on ...", or "waiting for a free
slot", with its model), with the checkout folder and branch, any warnings, and Start and Cancel. After a run ends the
final state stays on the board until the next preview replaces it.

## Commands

```
/inflow:plan <idea | ticket refs>
/inflow:make [epic id]
/inflow init [--force]
/inflow check
/inflow status
/inflow resume
/inflow resolve <bead> retry [guidance] | goto <stage> [guidance] | block [reason]
/inflow drop <bead> [--dependents=drop|detach] [reason]
/inflow stop <bead>
/inflow cancel
/inflow sync-labels
```

`/inflow init` writes `.claude/inflow.yaml` from what the repository holds: it picks gates from `package.json`,
`composer.json`, phpunit, phpcs, phpstan, Cargo, Go, pytest, ruff or a Makefile, notes a DDEV project, and gitignores
the run folders. With no test command found, it writes a placeholder gate that fails until you replace it.

If the repository root has no checks, init looks up to two levels down, skipping `node_modules`, `vendor`, hidden
folders, git-ignored files and folders named `example(s)`, `fixture(s)`, `test` or `tests`. One package keeps plain gate
names and runs in its folder (`test: "cd web && npm test"`). Two to five get names that start with the folder
(`web-test`, `api-test`). More than five keep the placeholder gate and are listed in a warning, so you pick.

Init also writes `worktree.setup` so gates work in a fresh worktree: it installs exactly what the lockfile says (`npm ci`,
`pnpm install --frozen-lockfile`, `yarn install --immutable` or `--frozen-lockfile`, `bun install --frozen-lockfile`,
`composer install --no-interaction`). Workspace packages that share a lockfile install once, from its folder. With no
lockfile it writes no install step and warns. A DDEV project keeps the commented suggestion, and Python, Cargo and Go get
no install step.

## Layout

- `skills/plan`, `skills/make`: the two phases.
- `hooks/register.ts`: the mod: `/inflow` controls, the `preview_run`/`start_run`/`resolve`/`report` tools, guardrails.
- `hooks/runtime.ts`: calls `inflow`, spawns agents, saves `state.json`, serializes bead writes, posts notices.
- `hooks/core/`: the run's state machine, model routing and prompts, pure and tested with Node.
- `cli/`: the deterministic CLI, `inflow`: bd install, plans, tickets, make preflight, beads, worktrees, gates, merging.

## Tests

```bash
npm test              # unit and integration
npm run typecheck
npm run test:e2e      # plan, approval and a run against the real pinned bd (downloads it once)
claude plugin test    # the mod
```

CI runs all four on Linux and macOS, x64 and arm64 (`.github/workflows/test.yml`).

# inflow

A Claude Code mod that runs a batch of GitLab or GitHub tickets through the stages defined in a
project's `.claude/inflow.yaml`. Each ticket gets its own branch and worktree cut from the session's
current branch. Each stage runs as a subagent with its own mission, model, effort and tools, or as shell
gates. A ticket merges back into the session's branch with `--no-ff` once its gates pass on the exact
content being merged. Nothing is pushed.

The design is in [docs/PRD-inflow.md](../docs/PRD-inflow.md). An example workflow file is in
[examples/inflow.yaml](examples/inflow.yaml).

## Install

```
claude plugin marketplace add markdlabrecque/inflow
claude plugin install inflow@inflow
```

## Requirements

- Node 22.18 or later, for the `inflow` CLI.
- `glab` or `gh`, signed in to the project's tracker.
- Run `npm install` in this folder once.

## Commands

```
/inflow init [--force]
/inflow check
/inflow run <tickets> [--after A:B] [--ignore-edge A:B] [--yes]
/inflow start
/inflow status
/inflow resume
```

`/inflow init` writes `.claude/inflow.yaml` from what the repository holds: it picks gates from `package.json`,
`composer.json`, phpunit, phpcs, phpstan, Cargo, Go, pytest, ruff or a Makefile, notes a DDEV project, and gitignores
the run folders. With no test command found, it writes a placeholder gate that fails until you replace it.

`/inflow run` checks everything first and shows the dependency graph; `/inflow start` begins the run.

## Layout

- `hooks/register.ts`: commands, the `report` tool, agent offers and turn completion.
- `hooks/runtime.ts`: calls `inflow`, spawns agents, saves `state.json`, posts notices.
- `hooks/core/`: the run's state machine and prompts, pure and tested with Node.
- `cli/`: the deterministic CLI, `inflow`, for config, tracker, graph, worktrees, gates and merging.

## Tests

```bash
npm test
npm run typecheck
```

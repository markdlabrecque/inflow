# inflow

The deterministic half of the ticket workflow mod: config validation, tracker reads and label writes,
the dependency graph, worktrees, gates and the gated `--no-ff` merge. The mod calls it; you can also run it
by hand. The design is in [docs/PRD-inflow.md](../../docs/PRD-inflow.md).

Requires Node 22.18 or later (it runs the TypeScript directly), git, and `glab` or `gh` signed in to the tracker.

```bash
npm install   # from the inflow folder, one level up
./bin/inflow.ts --help
```

`./bin/inflow.ts init` writes a starting `.claude/inflow.yaml` for the repository; see `--help` for the rest.

Every command prints JSON. Exit code 0 means the command ran, and `status` carries outcomes such as
`conflict` or `gate_failed`. Exit code 1 means it could not run, with `{ ok: false, error: { kind, message } }`.

## Run data

`inflow` reads `.claude/inflow.yaml` and writes under `.claude/inflow-runs/<run-id>/<ticket>/`:
`ticket.json`, `ticket.md`, `gates.json` (gate records by tree hash), `gates/<gate>-<n>.log`, `setup.log`
and `teardown.log`. Worktrees go under `worktree.root`. Both folders should be gitignored; `inflow check` warns if not.

`inflow git reconcile` reads `state.json` in the run folder, which the mod writes.

## Tests

```bash
npm test
npm run typecheck
```

Tests build throwaway repositories in the system temp folder with git's global config and hooks switched
off, and use a fake tracker (`INFLOW_FAKE_TRACKER=<file>`), so they never call GitLab or GitHub.

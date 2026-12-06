# inflow

A Claude Code plugin that runs a batch of GitLab or GitHub tickets through the stages defined in a
project's `.claude/inflow.yaml`, each ticket in its own branch and worktree, and merges each one into the
session's branch once its gates pass. Nothing is pushed.

## Install

```
claude plugin marketplace add markdlabrecque/inflow
claude plugin install inflow@inflow
```

Requires Node 22.18 or later, and `glab` or `gh` signed in to the project's tracker.

## Use

```
/inflow init          # write .claude/inflow.yaml from what the repository holds
/inflow check
/inflow run 12 15 19
/inflow start
```

Details are in [inflow/README.md](inflow/README.md), and the design is in [docs/PRD-inflow.md](docs/PRD-inflow.md).

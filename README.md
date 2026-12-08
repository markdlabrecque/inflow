# inflow

A Claude Code plugin in two phases:

- **`/inflow:plan`** turns an idea, or one or more GitLab or GitHub tickets, into an approved
  [beads](https://github.com/gastownhall/beads) task graph: one bead per mergeable piece of work, with investigated
  dependencies and the reason for each.
- **`/inflow:make`** runs that graph through the stages in the project's `.claude/inflow.yaml`, each bead in its own
  branch and worktree, and merges each into the session's branch once its gates pass. By default nothing is pushed.
  With `pull_requests` turned on in `.claude/inflow.yaml`, each bead also goes through no-mistakes and a GitHub pull
  request, and the run ends with one final pull request; see
  [inflow/README.md](inflow/README.md#pull-requests).

Make refuses to start without an approved plan, and says to run `/inflow:plan`.

## Install

```
claude plugin marketplace add markdlabrecque/inflow
claude plugin install inflow@inflow
```

Supported hosts: **macOS and Linux, x64 and arm64.** Requires Node 22.18 or later, and `glab` or `gh` signed in
when plans come from tracker tickets. inflow downloads its own pinned copy of `bd` (about 50 MB) into the plugin's
data folder the first time it starts; you don't install beads yourself.

## Use

```
/inflow init                 # write .claude/inflow.yaml from what the repository holds, then commit it
/inflow:plan 12 15 19        # or: /inflow:plan <an idea to shape>
/inflow:make                 # preview the approved plan, then start when you say so
```

Details are in [inflow/README.md](inflow/README.md), and the design is in [docs/PRD-inflow.md](docs/PRD-inflow.md).

## Licence

inflow is licensed under the [Apache License 2.0](LICENSE). beads, which inflow downloads, is MIT-licensed; see
[inflow/THIRD_PARTY.md](inflow/THIRD_PARTY.md).

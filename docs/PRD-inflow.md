# PRD: ticket workflow mod for Claude Code

Status: draft, 2026-12-03

## Summary

A Claude Code mod that takes a batch of tracker tickets and runs each one through a staged workflow defined in the project's `.claude/inflow.yaml`. Every stage has its own mission, model, effort and tool list. The mod is the orchestrator. Code decides which stage runs next, when a ticket may start, and when it may merge. Models only do the work inside a stage.

Each ticket gets its own branch and worktree, cut from the session's current branch. That branch is the integration point. A ticket merges back into it with `--no-ff` once its verification gates pass on the exact content being merged. The run ends when every ticket has merged or been explicitly dropped.

## Goals

- Define a project's development workflow once, in YAML, and run it the same way every time.
- Push every decision that doesn't need judgment into scripts: routing, scheduling, dependency order, gate checks, merging, tracker labels.
- Run tickets in parallel where their dependencies allow, without letting two individually green tickets break the integration branch together.
- Keep the integration branch in a state where every merge commit passed every required gate.
- Survive a crash or a closed session and resume from saved state.

## Non-goals

- Pushing to any remote, or opening MRs and PRs. The run ends with a local integration branch. The person pushes.
- Inferring dependencies with a model.
- Rebase-based merging.
- Batches that span more than one repository.
- Built-in support for DDEV or any other local environment tool. Projects plug those in through the worktree hooks.
- Running in CI or headless mode. The first version targets an interactive session.
- Agents other than Claude, and any design work aimed at supporting them.

## How it's used

1. The person opens Claude Code on the branch they want as the integration point, with a clean working tree.
2. They run `/inflow run 12 15 19` (or `#12`, or full issue URLs). Optional `--after 19:12` adds a dependency edge for this run only.
3. The mod validates the YAML, fetches the tickets, builds the dependency graph and opens the board pane showing it, with the tickets that can start now. The person presses Start.
4. Tickets move through their stages in the background. The board pane shows each ticket's state. The main conversation gets a notice when a ticket merges, blocks or escalates.
5. Escalations come to the main conversation, which resolves them or asks the person. The person can also resolve them, or drop tickets, from buttons in the pane.
6. When every ticket is merged or dropped, the mod posts a final report and unlocks the main checkout.

## Concepts

| Term | Meaning |
|---|---|
| Run | One batch of tickets processed together. Has an ID and a directory under `.claude/inflow-runs/<run-id>/`. |
| Integration point | The folder and branch of the session that started the run. Recorded at start, with its head commit. |
| Ticket branch | `<branch_prefix>/<run-id>/<ticket>`, cut from the integration branch head when the ticket starts. |
| Stage | One step in the workflow. Either an agent stage, which runs a subagent, or a gate stage, which runs shell commands. |
| Outcome | The label a stage ends with. The YAML maps each outcome to the next stage. |
| Gate | A named shell command whose exit code decides pass or fail. |
| Gate record | A saved pass for one gate on one git tree hash. |
| Built-in stages | `merge` and `resolve_conflicts`. The YAML can configure them but not remove or rename them. |
| Ticket states | `waiting`, `active`, `escalated`, `blocked`, `merging`, `merged`, `dropped`. |

## inflow.yaml

### Example

```yaml
version: 1

defaults:
  model: sonnet
  effort: medium
  max_parallel: 3
  stage_timeout: 30m
  max_visits: 5

tracker:
  provider: auto            # auto | gitlab | github
  labels:
    in_progress: "inflow::in-progress"
    done: "inflow::done"

worktree:
  root: .claude/worktrees   # default
  setup: "./scripts/wt-setup.sh"        # optional
  teardown: "./scripts/wt-teardown.sh"  # optional

branch_prefix: inflow

gates:
  test: "npm test"
  lint: "npm run lint"
  types:
    run: "npx tsc --noEmit"
    timeout: 10m

start: plan

stages:
  plan:
    mission: |
      Read {{ticket_file}}. Write an implementation plan to {{handoff_dir}}/plan.md.
    model: opus
    effort: high
    tools: [Read, Grep, Glob, Write]
    next: implement

  implement:
    mission: |
      Implement the plan in {{handoff_dir}}/plan.md. Commit on {{branch}}.
      If {{last_failure}} is set, fix what it describes first.
    tools: [Read, Grep, Glob, Edit, Write, Bash]
    next: verify

  verify:
    gates: [test, lint, types]
    outcomes: { pass: review, fail: implement }
    max_visits: 3
    on_exhausted: escalate

  review:
    mission: Review the diff on {{branch}} against the ticket and the plan.
    model: opus
    effort: high
    tools: [Read, Grep, Glob, Bash]
    outcomes: { approve: merge, changes: implement }

merge:
  required_gates: [test, lint, types]   # default: every gate
  on_gate_fail: implement
  message: "Merge {{ticket.ref}}: {{ticket.title}}"

resolve_conflicts:
  model: sonnet
  effort: high
```

### Schema

Top level:

| Key | Required | Notes |
|---|---|---|
| `version` | yes | `1`. |
| `defaults` | no | `model`, `effort`, `max_parallel`, `stage_timeout`, `max_visits`. Defaults: `sonnet`, `medium`, `3`, `30m`, `5`. |
| `tracker.provider` | no | `auto` reads the `origin` remote. |
| `tracker.labels.in_progress` | yes | Label added when a ticket starts. |
| `tracker.labels.done` | yes | Label added when a ticket merges. |
| `worktree.root` | no | Where worktrees go, relative to the repo root. |
| `worktree.setup`, `worktree.teardown` | no | Shell commands run in the worktree. |
| `branch_prefix` | no | Default `inflow`. |
| `gates` | no | Map of name to command string, or `{ run, timeout }`. |
| `start` | yes | First stage. |
| `stages` | yes | Map of stage name to stage definition. |
| `merge` | no | `required_gates`, `on_gate_fail`, `message`. |
| `resolve_conflicts` | no | `model`, `effort`, `mission` overrides for the built-in stage. |

Agent stage keys: `mission` (required), `model`, `effort`, `tools`, `timeout`, `max_visits`, `on_exhausted`, and exactly one of `next` or `outcomes`.

Gate stage keys: `gates` (required, list of gate names), `outcomes` with exactly the keys `pass` and `fail`, `max_visits`, `on_exhausted`, `timeout`.

`model` accepts `haiku`, `sonnet`, `opus`, `inherit` or a full model ID. `effort` accepts `low`, `medium`, `high`, `xhigh`, `max`. `on_exhausted` names a stage or `escalate`, and defaults to `escalate`.

### Mission templates

The mod renders these variables into each mission before spawning the agent:

| Variable | Value |
|---|---|
| `{{ticket.ref}}`, `{{ticket.title}}`, `{{ticket.url}}` | From the tracker. |
| `{{ticket_file}}` | Path to `ticket.md`, the fetched description, labels and comments. |
| `{{handoff_dir}}` | The ticket's directory in the run folder. Stages write notes here for later stages. |
| `{{branch}}`, `{{worktree}}` | The ticket branch and worktree path. |
| `{{integration_branch}}` | The integration branch name. |
| `{{visit}}` | How many times this ticket has entered this stage, starting at 1. |
| `{{last_failure}}` | Path to the log of the last failed gate or the reason for the last `changes` outcome, empty if none. |

An unknown variable fails validation.

### Validation rules

`inflow check` refuses the file if any of these hold:

- A stage name is reserved: `merge`, `resolve_conflicts`, `escalate`, `blocked`, `dropped`, `merged`.
- An outcome is named `escalate`. Every agent stage gets that outcome automatically.
- `start` or any `next`, outcome target or `on_exhausted` names a stage that doesn't exist and isn't reserved.
- A stage has both or neither of `next` and `outcomes`.
- A gate stage's outcomes aren't exactly `pass` and `fail`.
- A stage or `merge.required_gates` references an undefined gate.
- Some stage can't reach `merge`.
- `model`, `effort` or a duration is invalid.
- The two labels are empty or identical.

## Run lifecycle

### Preflight

A script runs these checks before anything starts. Any failure stops the run with a message.

1. `inflow check` passes.
2. The session's folder is a git repo, on a branch, with a clean working tree. Record the folder, branch and head commit.
3. The tracker provider resolves and its CLI (`glab` or `gh`) is authenticated.
4. Both configured labels exist in the project. The mod doesn't create labels.
5. Every ticket ID resolves to an open issue in the `origin` project.
6. The dependency graph is valid. See the next section.
7. No other run is active in this repo.

The mod then opens the board pane in its preview state, showing the graph and the tickets that can start, with Start and Cancel buttons. The mod writes no labels and creates no branches or worktrees until the person presses Start. `/inflow run --yes` skips the preview.

### Dependency graph

The tracker script builds one graph from three sources:

1. Native blocking links. GitHub's "blocked by" relationships, and GitLab's "is blocked by" links where the tier has them. If the API returns nothing or the feature is unavailable, this source is empty.
2. A line in the issue description that starts with `Blocked by:`, case-insensitive. It lists references separated by commas: `#12`, `group/repo#12` or full issue URLs. Only the description is read, not comments.
3. `--after A:B` flags on the run command, meaning A waits for B.

Validation:

| Case | Result |
|---|---|
| Cycle | Refuse and print the cycle. |
| Dependency on a closed issue | Treated as satisfied. |
| Dependency on an open issue outside the batch | Refuse. Offer to add it to the batch or ignore the edge for this run. |

### Scheduling

- A ticket is `waiting` until all its dependencies are `merged`.
- At most `max_parallel` tickets are `active` at once. Waiting tickets start in the order given on the command line.
- `merging` tickets don't count toward `max_parallel`.

### Starting a ticket

1. Add the `in_progress` label.
2. Create the ticket branch from the integration branch's current head and add a worktree for it.
3. Run `worktree.setup` if set. If it fails, the ticket goes to `escalated`.
4. Enter the `start` stage.

### Agent stages

At session start, and again whenever the YAML changes, the mod registers one agent type per agent stage, named `inflow:<stage>`, with the stage's model, effort and tools. For each visit the mod spawns that agent type with the worktree as its working folder and the rendered mission as its prompt.

The agent ends by calling the `mcp__inflow__report` tool:

```json
{ "outcome": "approve", "summary": "One paragraph for the board and later stages." }
```

`outcome` must be one of the stage's outcome keys or `escalate`. A stage with `next` accepts `done` or `escalate`. The mod writes the summary to the handoff directory. If the agent ends without calling the tool, or with an invalid outcome, the mod resumes it once with a reminder. A second miss escalates the ticket.

Only workflow agents are offered `mcp__inflow__report`.

### Gate stages

The mod runs each listed gate in the worktree, in order, stopping at the first failure. Each pass writes a gate record keyed by the worktree's tree hash. Output goes to `<handoff_dir>/gates/<gate>-<visit>.log`. All pass routes to `pass`. Any failure routes to `fail` and sets `{{last_failure}}`.

### Visit limits and timeouts

Each entry into a stage increments that stage's visit count for the ticket. Entering a stage past its `max_visits` routes to `on_exhausted` instead. A stage that runs past its timeout is stopped and escalated.

### Escalation

An agent can return `escalate` with a reason in its summary. Timeouts, setup failures, missing reports and exhausted visits escalate too. When a ticket escalates:

1. Its state becomes `escalated`. Other tickets keep running.
2. The mod adds a message to the main conversation with the ticket, stage, reason and handoff directory.
3. The main conversation resolves it with the `mcp__inflow__resolve` tool, which only the main conversation is offered. The person can resolve it instead from the board pane or with `/inflow resolve`. All three use the same decisions:

| Decision | Effect |
|---|---|
| `retry` | Re-enter the same stage, with optional guidance appended to the mission. |
| `goto <stage>` | Enter the named stage. |
| `block` | State becomes `blocked`. The run can't finish until the person resolves or drops it. |
| `drop` | Same as `/inflow drop`. |
| `ask_user` | Leaves it escalated, asks the person and sends a push notification. Not offered in the pane, since the person is already the one acting. |

The first decision recorded wins. A later one for the same escalation, from any source, gets "already resolved by <source>" and changes nothing.

### Merge

`merge` is a built-in stage. A merge queue processes one ticket at a time, holding a lock for the whole procedure.

1. In the ticket worktree, merge the integration branch's current head into the ticket branch.
   - On conflict, leave the conflicted state in the worktree, release the lock, and send the ticket to `resolve_conflicts`. That stage commits the resolution and returns to `merge`.
2. Take the tree hash T of the ticket branch head.
3. For each required gate, look for a gate record on T. Run any gate that has none. On any failure, release the lock and route to `merge.on_gate_fail` with `{{last_failure}}` set.
4. In the integration checkout, confirm the branch head still matches the commit merged in step 1 and the tree is clean. If the head moved, go back to step 1.
5. Run `git merge --no-ff <ticket branch>` with the configured message.
6. Confirm the merge commit's tree equals T. Because the ticket branch already contains the integration head, it must. If it doesn't, reset the integration branch to its previous head and escalate.
7. Remove the `in_progress` label and add `done`.
8. Run `worktree.teardown` if set, remove the worktree, and delete the ticket branch with `git branch -d`.
9. Mark the ticket `merged`, release the lock and start any tickets that were waiting on it.

Gate records use the tree hash, not the commit hash, so the merge commit in step 5 matches the content the gates ran on.

### Dropping a ticket

`/inflow drop <ticket>`, or `drop` from `mcp__inflow__resolve`.

- If other tickets in the run depend on it, the command needs `--dependents=drop` to drop them too, or `--dependents=detach` to remove the edges so they continue. Without either it refuses and lists the dependents.
- The mod stops any running agent for the ticket, runs teardown, and removes the worktree. It keeps the branch so no work is lost.
- It removes the `in_progress` label if it was added.
- The ticket becomes `dropped`. The run records who dropped it and why.

### Completion

The run is complete when every ticket is `merged` or `dropped`. The mod then posts a report to the main conversation listing merged tickets with their merge commits, dropped tickets with their kept branches, and any label writes that failed. It unlocks the main checkout and marks the run finished.

### Resume

Run state lives in `.claude/inflow-runs/<run-id>/state.json`, written after every transition. `/inflow resume` reloads it and reconciles it against git before continuing:

- Each active ticket's worktree and branch must exist.
- The integration branch head must equal the last recorded merge, or the start commit if nothing merged yet.

Any mismatch stops the resume and lists what differs. Stages that were running when the session ended restart from the beginning of that stage.

## Tracker integration

- Provider detection reads the `origin` URL. GitLab hosts, including self-hosted ones such as `git.example.org`, use `glab`. `github.com` uses `gh`. `tracker.provider` overrides detection.
- The fetch step writes each ticket's title, description, labels and comments to `<run-dir>/<ticket>/ticket.md`. Agents read that file and don't call the tracker.
- The only writes are the two labels. A failed label write retries three times with backoff. After that the mod records a warning and continues, because the local merge is the source of truth. `/inflow sync-labels` retries failed writes.

## Git guardrails

A `tool.call` hook enforces these for every workflow agent:

- Denied Bash commands: `git push`, `git checkout` or `git switch` to another branch, `git merge`, `git rebase`, `git reset --hard`, `git worktree`, `git branch -D`.
- Edit, Write and NotebookEdit calls outside the agent's worktree are denied.

While a run is active, the same hook denies Edit, Write and NotebookEdit in the main conversation inside the integration checkout, and denies git commands that change the integration branch. The main conversation can still read files and run read-only commands. Only the merge procedure moves the integration branch.

## Board pane

The pane is the main way to watch and steer a run. It opens when `/inflow run` reaches the preview and stays open until the person closes it. `/inflow status` reopens it. It must work on the terminal and desktop surfaces.

### Layout

- A header with the run ID, integration branch, and counts per state.
- One row per ticket: reference and title, state, current stage, visit count for that stage, waiting-on list for waiting tickets, and the last stage summary.
- A row expands to show the ticket's stage history, each gate result with its log, and the handoff notes.
- A merge queue section listing tickets in `merging` order.

### Run actions

| Button | Shown when | Effect |
|---|---|---|
| Start | Preview | Starts the run. |
| Cancel | Preview | Discards the run. Nothing has been written to git or the tracker. |
| Sync labels | Any label write has failed | Same as `/inflow sync-labels`. |
| Resume | The pane opens on an interrupted run | Same as `/inflow resume`. |

### Ticket actions

| Button | Shown when | Effect |
|---|---|---|
| Retry | `escalated`, `blocked` | Re-enter the current stage. |
| Retry with guidance | `escalated`, `blocked` | Opens a text field. The text is appended to the stage mission for this visit. |
| Go to stage | `escalated`, `blocked` | A list of the workflow's stages. Enters the chosen one. |
| Block | `escalated` | State becomes `blocked`. |
| Escalate | `active` | Stops the running agent or gate and marks the ticket `escalated` with reason "stopped by person". |
| Drop | Any state except `merging`, `merged`, `dropped` | Opens a confirmation. If other tickets depend on this one, it asks whether to drop them too or detach them. |
| Open log | An expanded gate result | Opens that gate's log file. |
| Open worktree | `active`, `escalated`, `blocked` | Opens the ticket's worktree folder. |

A ticket in `merging` has no actions. The merge either finishes or sends the ticket back to a stage, and the buttons return then.

### One code path

Pane buttons, `/inflow` commands and the `mcp__inflow__resolve` tool all call the same resolver in the mod. Each action is written to `state.json` with its source (`pane`, `command` or `main`) and time, and the stage history in the pane shows who did what.

## Mod components

| Component | Purpose |
|---|---|
| `/inflow check` | Validate the YAML and print problems. |
| `/inflow run <tickets> [--after A:B] [--ignore-edge A:B] [--yes]` | Preflight and preview. `--yes` starts at once. |
| `/inflow start` | Start the previewed run, the same as the pane's Start button. |
| `/inflow status` | Reopen the board pane, and print the board as text. |
| `/inflow drop <ticket> [--dependents=drop\|detach]` | Drop a ticket. |
| `/inflow resolve <ticket> <decision>` | Resolve an escalation directly, without going through the model. |
| `/inflow resume` | Reconcile and continue a run. |
| `/inflow sync-labels` | Retry failed label writes. |
| `/inflow stop <ticket>` | Stop an active ticket and escalate it with "stopped by person" (the pane's Escalate button). |
| `/inflow cancel` | Discard a previewed run (the pane's Cancel button). |
| `inflow:<stage>` agent types | One per agent stage, plus `inflow:resolve_conflicts`. |
| `mcp__inflow__report` tool | Offered to workflow agents only. |
| `mcp__inflow__resolve` tool | Offered to the main conversation only. |
| `tool.call` hooks | Git guardrails and the main checkout lock. |
| Board pane | Run preview, ticket board and every run and ticket action. See "Board pane". |
| Status line | Run ID, counts of active, waiting, merged, escalated tickets. |
| Notices | Merge, block, escalation and the final report, posted to the main conversation. |

## Scripts

The mod calls one CLI, `inflow`, for everything deterministic. Each command reads arguments, prints JSON on stdout and exits non-zero on failure, so it can be tested without the mod.

| Command | Does |
|---|---|
| `inflow check` | Parse and validate the YAML. Print the normalized config and gitignore warnings. |
| `inflow preflight --tickets 12,15 [--after A:B] [--ignore-edge A:B]` | Run the preflight checks, including the graph. |
| `inflow tracker detect` | Print provider, host and project. |
| `inflow tracker graph --tickets ... [--after A:B] [--ignore-edge A:B]` | Print the graph or its problems. |
| `inflow tracker fetch --run-id ID --ticket 12` | Write `ticket.md` and `ticket.json`. |
| `inflow tracker label --ticket 12 --event start\|merged\|dropped` | Write the labels for that event, with retries. |
| `inflow git start --run-id ID --ticket 12 --integration-branch B` | Create branch and worktree, run setup. |
| `inflow git gate --run-id ID --ticket 12 --gates a,b [--reuse]` | Run gates, write records and logs. |
| `inflow git merge --run-id ID --ticket 12 --integration-branch B` | Run the merge procedure. Print `merged`, `conflict` or `gate_failed` with details. Labels and cleanup are separate calls. |
| `inflow git cleanup --run-id ID --ticket 12 --integration-branch B [--keep-branch] [--force]` | Teardown, remove the worktree, delete the merged branch. |
| `inflow git reconcile --run-id ID` | Compare `state.json` to git for resume. |

Gates ignore untracked files. A gate fails if the worktree has uncommitted changes to tracked files before it runs, or if the gate changes tracked files or HEAD.

Tests run against a throwaway repo and a fake tracker adapter that reads fixtures from a folder, so they never touch GitLab or GitHub.

## Assumptions

- `inflow` needs Node 22.18 or later, which runs its TypeScript directly. Native Claude Code installs don't bundle Node.
- The engine has no call to stop a subagent. The mod stops an agent it no longer waits for (timeout, drop, retry) by calling the TaskStop tool with the agent's id, best effort. If that fails, the run still ignores the agent's completion.
- Reloading the mod (editing it in a `--plugin-dir` session) or restarting the session pauses an active run. `/inflow resume` continues it, relaunching any step that was mid-process.
- Dropping a ticket doesn't force-remove a worktree that has uncommitted changes. The worktree stays and the ticket records a warning, so nothing is lost.

- Subagents run under the session's permission mode, narrowed by each stage's `tools` list. The guardrails apply on top.
- One run per repository at a time.
- Batch tickets all belong to the `origin` project. Dependencies may point at other projects, but only to check whether they're closed.
- Run directories and worktrees live under `.claude/` and should be gitignored. `inflow check` warns if they aren't.
- The mod is installed at user level. Each project carries its own `inflow.yaml`.

## Open decisions

- Whether a `blocked` label should exist alongside `in_progress` and `done`. Left out of the first version.

## Milestones

1. `inflow` scripts with tests: config validation, tracker adapters and graph, git operations and the merge procedure.
2. Mod core: commands, agent registration, scheduler, `mcp__inflow__report`, state file, resume.
3. Escalation and guardrails: `mcp__inflow__resolve`, the `tool.call` hooks, drop with dependents.
4. Board pane with its actions, and the status line.
5. Dogfood on a real project with a small batch, then adjust.

# PRD: inflow, plan then make

Status: draft, 2026-12-06. Replaces the 2026-12-03 ticket-batch design.

## Summary

inflow is a Claude Code plugin in two phases, each a skill:

- **`/inflow:plan`** does everything before implementation. It takes an idea, or one or more tracker tickets, reads the
  code, shapes what is unclear with the person, investigates the dependencies between pieces of work, and writes a
  [beads](https://github.com/gastownhall/beads) task graph: one epic per plan, one bead per mergeable piece of work,
  with the dependencies and the reason for each. The plan is done when the person approves the graph.
- **`/inflow:make`** does implementation and everything after it. It reads the approved graph from beads and runs each
  bead through the stages in `.claude/inflow.yaml`, each in its own branch and worktree, merging into the session's
  branch once its gates pass on the exact content being merged. By default nothing is pushed. With `pull_requests`
  enabled, each bead goes through no-mistakes and a GitHub pull request, and the run ends with one final pull request
  (see "Pull requests").

Make refuses to start without `bd`, a beads database and an approved plan with open work, and says to run
`/inflow:plan`. The check is code (the `inflow` CLI and the mod), so every way of starting a run goes through it.

The mod (hooks/register.ts) is the make orchestrator: code decides which stage runs next, when a bead may start and
when it may merge. Models do the work inside a stage, and in plan they do the investigation and shaping.

## Goals

- Plan: turn an idea or tickets into small, independently mergeable beads that a Sonnet agent can do alone, with
  investigated dependencies, and with every requirement settled before any code is written.
- Make: run an approved graph in dependency order, in parallel where it allows, keeping the integration branch in a
  state where every merge commit passed every required gate. Survive a crash and resume.
- Push every decision that doesn't need judgment into scripts.
- macOS and Linux, x64 and arm64, proven in CI.

## Non-goals

- Pushing or opening pull requests by default: both happen only with `pull_requests` enabled, and only on GitHub.
  GitLab merge requests are the next step: add a host beside `cli/src/pr/github.ts` that implements the
  `PullRequestHost` interface in `cli/src/pr/host.ts`, and teach `cli/src/pr/index.ts` to choose it.
- Rebase-based merging. Batches across repositories.
- Sharing beads between machines. Beads are local by default: not committed, not pushed (see "Beads storage").
- Agents other than Claude. Windows.

## Plugin layout and commands

| Piece | Path | Invoked as |
|---|---|---|
| Plan skill | `inflow/skills/plan/SKILL.md` | `/inflow:plan <idea text, or ticket refs>` |
| Make skill | `inflow/skills/make/SKILL.md` | `/inflow:make [epic id]` |
| Mod | `inflow/hooks/register.ts` | `/inflow <subcommand>`, the board pane, tools for the main conversation |
| CLI | `inflow/cli/bin/inflow.ts` | Called by both skills and the mod; prints JSON |

Plugin skills are namespaced by plugin name (`skills/<name>/SKILL.md` runs as `/<plugin>:<name>`), so the two phases
are `/inflow:plan` and `/inflow:make`. Neither sets `disable-model-invocation`, so an agent may start a phase, but only when the person asked for that phase
(directly, or through a coordinator passing on their request) and never on its own initiative. Ticket permission, plan
approval and the go-ahead to start a run still come from the person: a yes relayed by a coordinator counts only when
it is the person's own answer to that question.

`/inflow:make` is the only way to start a run. It previews the run, and the person starts it by
saying so, which calls the `start_run` tool. Starting re-runs the preflight. `/inflow run` and
`/inflow start`
are gone. The `/inflow` command keeps the controls of a run that exists:

```
/inflow init [--force]    write .claude/inflow.yaml from what the repository holds
/inflow check             validate it
/inflow status            the board, and the run as text
/inflow resume            continue a run after a restart
/inflow resolve <bead> retry [guidance] | approve [reason] | goto <stage> [guidance] | block [reason]
/inflow drop <bead> [--dependents=drop|detach] [reason]
/inflow stop <bead>       stop an active bead and escalate it
/inflow cancel [--yes]    discard a previewed run, or end the active run for good (--yes confirms)
/inflow sync-labels       retry failed tracker label writes
```

`/inflow init` picks gates from the repository root. If the root has none, it searches up to two levels down (skipping
`node_modules`, `vendor`, hidden and git-ignored files, and folders named `example(s)`, `fixture(s)`, `test`, `tests`),
without searching inside a package it found. One package keeps plain gate names and runs in its folder
(`cd web && npm test`); two to five get folder-prefixed names (`web-test`); more than five keep the placeholder gate and
a warning that lists them. It writes `worktree.setup` from lockfiles: `npm ci`, `pnpm install --frozen-lockfile`, yarn
`install --immutable` (with `.yarnrc.yml`) or `--frozen-lockfile`, `bun install --frozen-lockfile`, and
`composer install --no-interaction`, once per lockfile folder for workspaces. No lockfile means no install step and a
warning. DDEV projects keep the commented suggestion; Python, Cargo and Go get no install step. `/inflow init` shows the
gates and the install step it chose.

`worktree.root` is resolved when the file is read: `~` and `~/...` start at the home folder (`~name` is refused), a
relative path starts at the checkout, and an absolute path is kept. Left out, it is `<checkout>-worktrees`, a sibling of
the checkout `inflow` runs in. The checkout itself is refused. Init gitignores only `.claude/inflow-runs/`; `check` and
preflight warn about the worktree root only when it is inside the checkout and not ignored.

### Board

The board pane is a read-only list: the first line is `Integration branch: <branch>`, then one line per bead in run
order, with its state, id and title. The state is always one of three words:

- **in progress**: active and merging beads, plus escalated and blocked ones.
- **queued**: waiting beads.
- **completed**: merged and dropped beads.

Each bead has exactly one line, cut to the pane width rather than wrapped. The board draws no buttons, fields,
links, group headings, counts or second lines. You act through the `/inflow` commands (`/inflow status` shows a
bead's stage, step-ups, why it waits or is blocked, and its block reason) or by telling the main conversation.

Before a run the board is the preview: the integration branch and every bead as queued. The same first line
shows during a run (running or paused). When the run completes the board is closed and draws no beads; `/inflow status`
then returns the result as text and does not open it. A halted run (nothing running, nothing that can start) keeps
the board open.

After `inflow plan approve`, the plan skill calls the `show_plan` tool, and the board shows the approved plan:
`Integration branch: <checked-out branch>` (`none (detached HEAD)` on a detached HEAD), then one line per bead in the
order `inflow plan show` lists them. Open beads are queued, in-progress ones in progress, closed and dropped ones
completed. `show_plan` starts and writes nothing, and refuses when the plan is not approved (or changed since) or a run
is running or paused; only the main conversation is offered it. A make preview
replaces the shown plan, and a started run shows only the run. While the plan is shown, `/inflow status` says the plan
is ready and to run `/inflow:make`.

## bd: shipped with the plugin

The person never installs `bd`. inflow pins one version, **1.3.4**, with the SHA-256 of each release archive committed
in `cli/src/bd/pins.ts`:

| Platform | Archive | Size |
|---|---|---|
| Linux x64 | `beads_1.3.4_linux_amd64.tar.gz` | 53.4 MB |
| Linux arm64 | `beads_1.3.4_linux_arm64.tar.gz` | 49.5 MB |
| macOS x64 | `beads_1.3.4_darwin_amd64.tar.gz` | 53.7 MB |
| macOS arm64 | `beads_1.3.4_darwin_arm64.tar.gz` | 48.6 MB |

Bundling was ruled out: four archives are about 200 MB. Claude Code has no install-time hook (`Setup` fires only with
`--init`/`--init-only`), so the download happens:

1. In the background at the first session start after install: the mod's `session.start` hook launches
   `inflow bd ensure` without waiting for it, so a slow or offline network never delays or breaks the session.
2. As a backstop at the start of `/inflow:plan` and `/inflow:make`, which wait for it.

`inflow bd ensure` downloads the official release archive for the host's OS and architecture from GitHub with Node's
`fetch` (no shell, no `curl | sh`), checks its SHA-256 against the pin, extracts only `bd` with `tar`, and renames it into
`${CLAUDE_PLUGIN_DATA}/bd/1.3.4/bd`. A lock directory makes concurrent sessions download once; the second waits.
A failure leaves nothing behind except `last-error.json`, and the next call retries. Other platforms get a "not
supported" message. Nothing is installed system-wide, no PATH or shell profile changes. The data folder survives plugin
updates. inflow always runs its own copy, never another `bd` on PATH. A download through `fetch` gets no macOS
quarantine attribute, and the binary is not modified, so its signature stays intact and Gatekeeper does not prompt.

beads is MIT-licensed. inflow does not redistribute it; `inflow/THIRD_PARTY.md` names its source and licence.

## Beads storage

- The database is beads' default embedded Dolt in `.beads/` at the root of the repository's **main worktree**. `bd`
  finds it from any linked worktree of the repository, so plan and make sessions in different worktrees share it.
- Local only. `bd init` would commit its files, edit `.gitignore`, install hooks, write agent files and write
  `~/.dolt`. inflow runs `bd init` in an empty temporary folder with `--skip-agents --skip-hooks`, moves `.beads/` into
  place, and adds `.beads/` and `.beads.gate.lock` to `.git/info/exclude`. So nothing is committed, no tracked file
  changes, `AGENTS.md`/`CLAUDE.md` are untouched and no hooks are installed. Every `bd` call gets `DOLT_ROOT_PATH`
  inside the plugin data folder, metrics off, non-interactive, and `beads.role` through `GIT_CONFIG_*` variables, so
  nothing is written to the home folder or git config.
- If `.beads/` exists and was last opened by a `bd` other than 1.3.4 (its `.local_version`), inflow stops and tells
  the person, before reading or writing it.
- **One writer.** Embedded Dolt takes one writer at a time. In make, only the orchestrator writes beads, one call at a
  time. Stage agents never do: the guardrail refuses `bd` and writes under `.beads/` for them. While a run is active,
  `inflow plan write` refuses, and the CLI's `bd` passthrough only allows reads. Agents are told the project's own
  beads are off limits, reading included, whether through `bd`, the inflow CLI or `.beads/`; tests and scripts may use
  `bd` on temporary repositories. Anything else that changes the project's beads during a run is noticed, not blocked:
  every bead write, resume and finish compares the beads with a snapshot kept beside the run marker
  (`beads-seen.json`) and reports, once, each bead changed (with the fields), added or deleted by something other than
  the run. The report goes to the main conversation and the person, and the run keeps going.

## The plan model

| Bead field | Holds |
|---|---|
| epic | One per plan, type `epic`, label `inflow:plan`. Metadata `inflow.approved`, `inflow.approved_hash`. |
| bead | Type `task`, label `inflow`, child of the epic. One mergeable piece of work: its own branch, gates and merge. |
| `description` | Scope. |
| `acceptance_criteria` | Acceptance criteria. |
| `design` | Implementation plan, step by step. |
| `notes` | Relevant files, and why each dependency exists. |
| `external_ref` | The tracker ticket URL, when the bead comes from a ticket. |
| metadata `inflow` | `model` (`haiku`, `sonnet` or `opus`), `model_reason`, `files`, `deps` (reason per edge), `key`. |
| `blocks` edge | A true blocker: the dependent can't merge and pass its gates without the other. |
| `related` edge | Touches the same files or area but doesn't block. Recorded so make expects conflicts, not as an order. |

A bead holds everything make needs. Make has no plan stage.

### Sizing and model

A bead is sized so a Sonnet agent can do it alone from the bead's own text. Split only where a piece can merge by
itself and pass the gates: every bead costs a worktree, gates, a review and a merge. Each bead names the model for its
implement stage, with a one-line reason: `haiku` for mechanical work the gates fully verify, `sonnet` for the normal
case, `opus` for work that can't be split sensibly. The graph shows both, and the person can change them before
approving.

## /inflow:plan

Mostly skill instructions. The CLI does the parts that must be exact: reading tickets, writing tickets, writing the
graph in one step, approval.

1. **Orient.** `inflow plan context` installs `bd` if needed and reports existing open plans, their beads and which
   tickets they cover, and the tracker (if `origin` has one).
2. **Read the input and the code first.** Tickets through `inflow tracker read`: description, comments, state, native
   "blocked by" links, `Blocked by:` lines, and the state of every ticket they point at. Then the code.
3. **Shape.** List the gaps and ambiguities. Ask the person only what the code and tickets can't answer, one decision
   at a time, each with a recommended answer.
4. **Investigate dependencies**, not just copy them: tracker links and "blocked by"/"depends on" text, plus what the
   code shows (shared schema, API or files, data-write ordering, generated files, a registration or migration another
   piece needs first). Record why each edge exists. Separate true blockers from "touches the same files". Check for
   cycles, referenced tickets missing from the input, and tickets already closed. A registration a data change needs
   goes before that data change even if the tickets list it last.
5. **Tickets.**
   - Idea input: offer one ticket for the whole plan, several tickets, or none, with a recommendation. Create tickets
     (`inflow tracker create`) only after the person picks and has seen the drafts. Beads link to them.
   - Ticket input with gaps: show the exact proposed change to each ticket and ask permission. Once granted,
     `inflow tracker update` re-reads the ticket, refuses if it changed since it was read, refuses a body that drops the
     author's text, writes it and records the update. Requirements settled during shaping go into the ticket;
     implementation detail can live only in the bead.
   - **Permission refused for any ticket, or an update that fails: the plan stops.** No beads are written, not even for
     the other tickets, and an existing plan stays as it was. The skill lists the gaps per ticket, says which tickets
     were and weren't updated, and tells the person to update the tickets and run `/inflow:plan` again with the same
     references. There is no "carry on anyway".
   - Tickets with no gaps need no update and no question.
   - The plan file lists the gaps found per ticket (`tickets[].gaps`, required, empty when none), and `inflow plan write`
     refuses a ticket that has gaps and `update: none`. Finding the gaps is the agent's judgement; the code only checks
     that the list is there and that a ticket with gaps was not left as it was.
6. **Write the graph in one step.** `inflow plan write --file plan.json` validates everything before it writes anything:
   every bead complete, model valid, edges known, no cycle, no bead for a closed ticket, and for each ticket marked as
   shaped, an update recorded by `inflow tracker update` whose text is still the ticket's text. Refused tickets, or a
   shaped ticket with no recorded update, refuse the whole write. Then it writes: new beads and their edges in one
   `bd create --graph` call, then updates to existing beads.
   `inflow plan write --dry-run --file plan.json` runs the same checks and returns the text `plan show` would print after
   the write (new beads show their key), `pendingUpdates` (tickets with gaps whose update is still waiting for the
   person's permission, listed rather than refused), `problems`, and for a re-plan what would be added, updated, kept and
   deleted. It writes nothing: no database, no `.git/info/exclude` entry, no bead, no tracker change. Everything else
   stays a problem: refused or failed updates, shape errors, cycles, closed or changed tickets, tickets in another open plan.
7. **Approve.** `inflow plan show` prints the graph: beads in dependency order, each edge with its reason, model and
   reason, ticket links. When the person is reached through a coordinator, the skill may put the ticket updates and
   the graph (the dry run's text) in one message. If the graph written afterwards differs from what they approved,
   it asks again. The skill asks for approval and runs `inflow plan approve` only on a yes. It then calls the `show_plan`
   tool, which puts the approved plan on the board. Approval stores a hash of the graph. Any later write resets
   approval, and make refuses a plan whose graph no longer matches the hash.

### Re-planning

- Running plan again on tickets an open plan already covers updates that plan (`plan.json` names its epic). A write
  with no epic that covers tickets an open plan has is refused, and so is a new bead with the same ticket and title as
  an existing one, so nothing is duplicated.
- Adding a ticket to an existing plan is the same write with more beads.
- Beads a run has started or finished (`in_progress` or `closed`) are never rewritten: the write keeps them as they
  are and says so. Open beads left out of the new plan are deleted. A started or finished bead can't be made to
  depend on a new bead: the write is refused, so remove the dependency or put the work in a new bead.

## /inflow:make

The skill calls the `preview_run` tool. The mod runs `inflow make preflight`; any problem stops it with a message and
changes nothing.

### Preflight

1. `bd` is installed (downloaded now if not), the beads database exists and was made by the pinned version.
   Otherwise: run `/inflow:plan` (or, for a database from another `bd`, the message says what was found).
2. An approved plan with open work exists: an `inflow:plan` epic, approved, hash matching, with open beads. With
   several, the person names one. Unapproved: run `/inflow:plan` to review and approve it.
3. `.claude/inflow.yaml` is valid. The checkout is on a branch, clean, with no unfinished merge.
4. No run is active in the repository (a marker in the git common directory, so linked worktrees see it too).
5. Tracker checks only if some bead has a ticket: the CLI is signed in and both labels exist. A plan with no tickets
   never touches a tracker.
6. Blockers outside the plan must be closed. Beads dropped in an earlier run, and their dependents, are left out and
   listed; re-plan to include them.
7. Only with `pull_requests.enabled`: `origin` is on GitHub, `gh` is signed in with permission to push, `no-mistakes` is
   on PATH and `no-mistakes axi` works in the repository (so `no-mistakes init` was run), and the integration branch
   and origin's have not diverged. The preview says whether starting pushes or fast-forwards the branch, whether a
   final pull request follows, that the beads' text is published, and warns when branch rules may refuse a push.
   A repository with no CI needs `no_ci: true` in its no-mistakes configuration, or beads escalate.

### Run

| Term | Meaning |
|---|---|
| Run | One go at an approved plan. State in `.claude/inflow-runs/<run-id>/state.json`. |
| Integration point | The folder and branch of the session that started the run. |
| Bead branch | `<branch_prefix>/<run-id>/<bead-id>`, cut from the integration head when the bead starts. |
| Stage | An agent stage (a subagent) or a gate stage (shell commands), from `inflow.yaml`. |
| Built-in stages | `merge` and `resolve_conflicts`. |
| States | `waiting`, `active`, `escalated`, `blocked`, `merging`, `merged`, `dropped`. |

- A bead waits until every bead it depends on (`blocks`) has merged. At most `max_parallel` are active.
- Starting a bead: write `bead.md` (scope, acceptance criteria, plan, files, ticket link) into the run folder, claim it
  in beads (`in_progress`), add the tracker's in-progress label if it has a ticket, create its branch and worktree, run
  `worktree.setup`, enter the `start` stage.
- Stages, gates, visit limits, timeouts, escalation and its decisions, the merge procedure (gates on the exact tree
  being merged, one merge at a time, `--no-ff`, tree check after), conflict handling and the guardrails are as before.
- Merged: close the bead with the merge commit. When every bead of a ticket is closed, the ticket gets the done label.
  When the run completes, the epic closes if all its beads are closed.
- Waking the main conversation: an escalation while other work continues, a halt (running, nothing active or merging,
  no step in progress, not complete) and completion each send the main conversation one prompt of their own, which
  starts a turn once the session is idle. The escalation prompt names the bead, stage, reason and handoff notes; the
  halted and complete prompts hold the summary and ask Claude to post it to the person. An escalation that halts the
  run sends only the halted prompt, and a run that stays halted sends nothing more. Sending never holds up the run;
  if it fails the text goes out as a model-only note, and its first line as a toast if that fails too.
- Dropped: the bead goes back to `open` with label `inflow:dropped` and a note, and its branch is kept. Because it isn't
  closed, it keeps blocking its dependents in beads. `--dependents=detach` removes the edges in beads too, with a note.
  The in-progress label comes off its ticket unless another bead of that ticket is in progress.

**Gate runs.** A gate run (a verify visit, or the gates at merge) runs every gate, not just up to the first failure. One
visit that fails several gates counts as one failed attempt, and the next implement visit gets one combined log: each
failed gate, its reason, its full log path and the last 40 lines. A gate that changes tracked files or HEAD, uncommitted
changes and an unfinished merge still stop the run at once. Gates that already passed on the same tree are not re-run.
The prompt inflow adds to the `implement` stage lists the bead's gates and their commands (gates in gate stages and
`merge.required_gates`, in config order, without duplicates) and asks the agent to run them and fix failures before
reporting done. With no gates the section is left out.
After a gate stage passes, the prompt of every later agent stage (custom missions included) names the gates that passed
and the commit they ran on, and tells the agent not to rerun them without a specific reason; a targeted command to check
a concern is still allowed. The note is cleared when a gate run fails and when the bead goes back to `implement` or into
conflict resolution. Just before each agent is spawned, inflow reads the worktree's HEAD (`git rev-parse HEAD`); the
note is shown only when that is the commit the gates passed on, so a stage that commits and hands on to another agent
stage leaves no note for it. If HEAD can't be read the note is left out and the agent still starts. A gate command of
several lines is shown as an indented block under its gate's name, in both this note and the `implement` list; a
one-line command stays on the gate's line. The passed gates are kept in the run state, so they survive a resume.

### Pull requests

Off unless `pull_requests.enabled: true` (`replaces`, default `review`; `ci_timeout`, default 30 minutes). With it off,
every behaviour, prompt and message above is unchanged. The block is commented out in the file `/inflow init` writes
and in `examples/inflow.yaml`.

**The `pull_request` stage.** It is built in and takes the place of the stage named by `replaces` (an agent stage other
than the start stage and `implement`); the name is reserved. A bead entering it, or reaching `merge` without a ready
pull request, runs `inflow pr drive`: no-mistakes is started in the bead's worktree (or rejoined) with the bead's text
as its intent. Its steps run in the order intent, rebase, review, test, document, lint, push, pull request, CI: review and
test run locally, then it pushes the bead's branch and opens a pull request into the integration branch, then CI runs. `pr drive` polls and
returns `ready`, `gate` (no-mistakes stopped for a decision), `recheck`, `failed` or `timed_out`. A run that watches a
green pull request has no outcome yet: `pr drive` ends it with `axi handoff`, tried again until `ci_timeout` runs out. `ci_timeout` counts from when the
pull request's current head was first seen; one call lasts at most 3 hours. A bead may enter the stage ten times
without a person before it escalates.

**Turns.** Beads in the stage queue (`prQueue` in the run state, kept by a resume; a run saved without one gets it from
its beads in the stage). Only the first runs no-mistakes, waits for CI and merges; the others keep being built. It counts
towards `max_parallel` until its merge is pushed, and beads waiting for a turn don't. Escalating, being blocked or dropped,
or going to another stage gives up the turn. After the person's answer the bead goes behind the current one and any
answered earlier. `/inflow status` shows who a bead waits behind.

**Findings.** On `gate`, an agent in the stage (run like the replaced stage) answers with `no-mistakes axi respond`
(`fix`, or `approve` where allowed) or `answer`. Findings marked ask-user that need a person are reported with `ask_person`; the
main conversation asks, and passes the answer on. A ready pull request with ask-user findings approved or declined
without a person's decision escalates instead of merging.

**Failed steps.** A step other than review that did not pass is accepted only by `/inflow resolve <bead> approve [reason]`,
or the resolve tool after `ask_user`, and only for that step, no-mistakes run and commit. `retry` never accepts one. Before
the merge inflow reads no-mistakes' override reasons and each step's last round, whatever the outcome says; any failed
step without such an approval escalates, and so does an override whose step can't be told. Approving never replaces CI:
failing or missing checks on GitHub fail the bead even when the ci step was approved. Once they pass on that commit, a
retry rejoins the same no-mistakes run and the approval still counts. The merge reads the checks again before and after the
gates; if one no longer passes the bead goes back to the stage, which counts as a recheck.

**Evidence and visual beads.** `inflow pr evidence` writes one inflow comment on the pull request (gates, rounds,
findings needing a decision, exceptions approved, with each failed step's commit, approver and reason, also for earlier
commits) and, after the merge, adds the merge commit and the gates that passed
on it. The description is never edited. A bead marked `visual` (`screenshot` or `video`) in the plan is told to include
one, and before the merge `pr evidence` returns `media_missing` until the description or a comment by someone else has it.

**The merge.** Gates on combined code are not enough: the merged commit itself must have been checked by everything.
`inflow git merge --pull-request` merges the commit `pr drive` reported ready only if it is still the pull request's
latest, contains origin's integration branch, and passed no-mistakes, CI and the gates. The `--no-ff` merge then has
exactly that commit's files, and is pushed, never by force. inflow never merges the integration branch into a bead here.
If either branch moves, also during the gates or at the push, a new no-mistakes run checks the bead again (a recheck),
and so does a CI repair with no test round after it. The bead keeps its turn. A fourth recheck escalates; the count resets
when the person decides or the bead goes back to a stage that changes code. If the push is refused for another reason the
local merge is undone and the bead escalates. Running it again after a crash pushes if
needed and returns the merge already made.

**Completed and worktree cleanup.** A merged bead is completed when its merge is on origin, GitHub shows the pull
request as merged and the no-mistakes run has ended (`inflow pr complete`, which waits 60 seconds at most). Only then
are its worktree and local branch removed, its branch on GitHub deleted and `refs/inflow/<run>/<bead>/` dropped. Until
then the worktree is kept and retried; dependents do not wait for this. A worktree with uncommitted changes is never
forced out.

**End of the run.** `inflow pr finish` pushes the integration branch if origin lacks commits. On a branch other than the
default it opens the final pull request into the default branch, or adds the run's marked section to the one that is
open, and changes nothing else in its description. The section links each bead's pull request, lists dropped beads and
has a `Closes` line for each ticket whose beads all merged. On the default branch it comments on each finished ticket
and closes it. Each GitHub step is tried three times; on failure the summary says what was not done and where the title
and text are saved. With no merged bead it does nothing.

**What stays local.** no-mistakes keeps its own run records, logs and evidence on the machine. Commits replaced by a
no-mistakes rebase are kept under `refs/inflow/<run>/<bead>/` until the bead completes. A dropped bead keeps its branch,
here and on GitHub, and `inflow pr drop` closes its open pull request with the reason. What is published to GitHub: the
beads' text, the evidence comment (with the note of each decision, which for a person is the guidance text typed at
resolve), the plan and bead titles and drop reasons in the final pull request and closing comments, and what
no-mistakes writes in each pull request.

### Mission variables

`{{bead.id}}`, `{{bead.title}}`, `{{bead.url}}` (ticket link, may be empty), `{{bead_file}}`, `{{handoff_dir}}`,
`{{branch}}`, `{{worktree}}`, `{{integration_branch}}`, `{{visit}}`, `{{last_failure}}`. Merge messages take
`{{bead.id}}`, `{{bead.title}}`, `{{bead.url}}`, `{{branch}}`, `{{integration_branch}}`. There, ticket references and
@names in `{{bead.title}}` are broken with a zero-width space, so a title can't close a ticket or notify anyone. The
rest of the message is used as written.

### Implementer model

The bead's model applies only to the stage named `implement`. Precedence there: `stages.implement.model` if the file
sets it (any value, `inherit` included), then the bead's model, then `defaults.model`. Every other stage follows
`inflow.yaml`. A config with no `implement` stage gets a `check` warning that bead models won't be used. The template
leaves `stages.implement.model` unset.

**Step-up.** When the bead's model is in use, two failed attempts on one model (gates failed, or review asked for
changes, sending the bead back to implement) move the next implement attempt to the next model up: haiku, sonnet, opus.
A timeout, a crashed agent or a person's retry is not a failed attempt. A model set in `inflow.yaml` never changes. The
current model is in run state, so resume keeps it, and `/inflow status` shows step-ups. The template's `max_visits: 6` lets a
haiku bead get two attempts on each model before it escalates.

**Stale plan.** The prompt inflow adds to every stage says: if the bead's instructions no longer fit the code, stop and
escalate with what differs; small differences such as moved lines or renamed files are fine to follow.

**Report summary.** Agents do not write files into the handoff folder. The report summary an agent gives with its
outcome is saved there as the note for later stages, so it can be as long as they need. The system prompt says so, and
the task prompt lists those saved notes under "Notes from earlier stages" (the folder itself is not given as a place to
write). `{{handoff_dir}}` still points at the folder.

**Missing report.** An agent that ends its turn without calling the report tool is sent one reminder, which resumes it
with its work in context, so nothing is redone. If it still ends without reporting, one fresh agent retries the stage
(this is not a visit), with a reminder of its own; if that one doesn't report either, the bead escalates.

### Resume

Run state is the authority. On `/inflow resume` the run is reconciled against git as before; then `inflow beads sync`
sets each bead's status in beads to match the run (claimed for active, escalated and merging; closed once merged, also
while its finish step runs; open and labelled for dropped), and reports what it corrected. A crash between a merge and
the bead's close is repaired this way, and the state file is written after every transition, so it is never behind git.

**A failed save pauses the run.** A save that fails is tried 3 times (waits of 1 and 3 seconds). If all fail, the run is
paused: the person gets one message with the reason and "/inflow resume" (in the reply when a command or the resolve
tool made the change; after an agent's report, when its turn ends), nothing new is started, a bead that was about to
start waits again, and a bead between steps shows as "not started, run paused". Work already running keeps going and
its result is used; `/inflow resume` does not start it a second time, also when typed while the run is running. In the
same session `/inflow resume` saves first and says why if that still fails. In a new session it continues when the failed
save was the one right after a merge with pull requests off: the merge is found on the integration branch and not made
twice. A bead that has merged is never escalated by a later error; the error becomes a warning and its worktree is kept
for a later cleanup. If the first save of a new run fails, nothing is started and the repository is not left marked as
having an active run. A save that fails after a run has completed leaves it complete and only shows the reason. Every
process the plugin starts has its own working folder, so deleting the session's folder does not stop a run.

**Agents after a crash.** Resume asks the engine which agents of this session are alive (pending, running, waiting or
idle). A live one is kept, with the rest of its stage's time limit (at least a second); one whose id was never saved is
recognised by its description (bead, stage and visit). For a dead one its saved report is used; without a report a new
agent starts in the same worktree, stage and visit, with the full time limit and the same guidance. Its prompt says an
earlier agent was interrupted and the worktree may hold its unfinished work. A merge lock whose process died is removed;
a live one, or one without a process number, is respected. A half-finished git merge in the integration checkout needs a
person.

**`state.json` is replaced in one step**: written to `state.json.tmp`, then renamed over the old file. The mod API has no
fsync, so after a power loss this relies on the filesystem's replace-by-rename.

**One session owns a run**: the one that started it or last resumed it (a decision made in a session that loaded the run
as paused also takes it). `owner.json` in the run folder holds its process number, session id and the time of writing.
The owner is live while that process exists and started before that time (60 seconds of slack), so a number reused after
a reboot does not count; without a usable `ps` only its existence is checked. While the owner is live, another session
writes no file of the run: status says the run is live elsewhere, and resume, resolve, drop, stop and sync-labels refuse
and say so. Once it is gone, a new session shows the run as paused without saving, and the first command that changes the
run claims `owner.json` (only if it is unchanged since it was read, so two sessions can't both win) and reads the state
from disk.

With pull requests on, the
pull request step and the merge are relaunched: `pr drive` rejoins the no-mistakes run the bead already has, a merge that
was made but not pushed is pushed, and worktrees kept while waiting for a pull request to show as merged are retried.

## Tracker integration

- Provider from the `origin` remote: `github.com` uses `gh`, any other host `glab`. `tracker.provider` overrides it.
- Plan reads tickets, and with permission updates or creates them. Make writes only the two labels, retried three
  times; failures are warnings and `/inflow sync-labels` retries them.
- `tracker` in `inflow.yaml` is optional. Its labels default to `inflow::in-progress` and `inflow::done`.

## Git guardrails

Unchanged, plus: workflow agents may not run `bd` directly or write under `.beads/`. The run's worktrees folder
(`<worktree.root>/<run-id>`) is guarded like the checkout wherever it is: the main conversation may not write in it, and
an agent may write only in its own worktree there. A second session watching a run that is live elsewhere does not know
the folder and guards only the checkout.

A second session opened in the checkout of a run that is live elsewhere gets the main conversation's guardrails, until
the checkout's `active` file no longer names that run.

The text of `bash -c "..."` is read as commands. When a shell runs text the guard can't fully read (a script file, a
variable, piped input, `eval`), all quoted text in the line is checked as if it were commands. During a run the main
conversation may still `git push`; agents may not. Agents never push. With `pull_requests` on, an agent outside the
`pull_request` stage may not call `no-mistakes` at all; in that stage it may read status, logs and rounds, answer, and
respond with `fix`, or with `approve` at the review step or a gate the person approved; `--yes` is never allowed.

Exception: `git checkout`, `git switch` and `git reset` are allowed in another repository, for agents and the main
conversation. A refused line is read again strictly: optional `cd /absolute/path` and `git fetch` steps joined all by `&&`
or all by `;`, then one such call, with `git -C /absolute/path` as the preferred form. The call is replaced by `true`
and the line is judged again, so whatever follows it is checked as before. The guard asks git (`rev-parse`) which
repository the folders lead to, and allows only one whose git directory and working tree are apart from the run's checkout,
its worktrees, and anything inside or above them. The main conversation may name no folder when its session folder is in
the clone; an agent must name an absolute one. Any doubt (a variable, `~`, a missing folder, a git option other than `-C`,
an environment assignment, a failed lookup) keeps the refusal. The refusal message gives the `git -C` form.

## CLI

Every command prints JSON; exit 0 means it ran, exit 1 `{ ok: false, error }`.

| Command | Used by |
|---|---|
| `inflow bd ensure` / `inflow bd status` | mod at session start, both skills |
| `inflow bd -- <read-only bd args>` | plan skill, for reading beads |
| `inflow plan context \| show \| write \| approve` | plan skill |
| `inflow tracker detect \| read \| update \| create` | plan skill |
| `inflow make preflight \| start \| finish` | mod |
| `inflow beads fetch \| claim \| close \| drop \| detach \| sync` | mod |
| `inflow tracker label` | mod |
| `inflow git start \| gate \| merge \| cleanup \| reconcile` | mod |
| `inflow pr drive \| adopt \| complete \| evidence \| finish \| drop` | mod, with `pull_requests` on |
| `inflow git merge --pull-request` | mod, with `pull_requests` on |
| `inflow init`, `inflow check` | `/inflow init`, `/inflow check` |

## Platforms and tests

Linux and macOS, x64 and arm64. Code uses Node rather than shell tools; the only external programs are `git`, `tar`,
`gh`/`glab` and `bd`. Paths are compared after `realpath`, since `/tmp` and `/var` are symlinks on macOS.

- Unit and integration tests (`npm test`): config, the state machine with model routing, guardrails, git operations,
  the `bd` installer against a local server (fresh install, second start, bad checksum, offline, two at once), plan
  write validation and the ticket-refusal path.
- End-to-end with the real pinned `bd` (`npm run test:e2e`): make refused without a plan and with an unapproved plan,
  a graph of four beads run in dependency order through real git merges, a dropped blocker, resume after a crash, and
  a run from a linked worktree.
- Pull requests: tests never reach the network, GitHub or the real no-mistakes. They use temporary repositories, a local
  bare repository as origin, and stand-in `gh` and `no-mistakes` scripts first on PATH.
- Mod tests (`claude plugin test`): commands, tools, board, preview and start.
- GitHub Actions runs all of them on Linux x64 and arm64 runners for every pull request and every push to main, and also on macOS x64 and arm64 runners for a pull request from this repository's `develop` into `main`.

## Assumptions

- Node 22.18 or later. One run per repository at a time. The mod is installed at user level; each project has its own
  `inflow.yaml`. Subagents run under the session's permission mode, narrowed by each stage's tools.
- Mod reloads and session restarts pause a run; `/inflow resume` continues it.

## Open decisions

- Whether beads should optionally be committed or synced (a Dolt remote) for teams.
- Whether a `blocked` tracker label should exist.

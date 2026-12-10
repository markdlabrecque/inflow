# inflow

A Claude Code plugin in two phases, each a skill:

- **`/inflow:plan <idea | ticket refs>`** reads the input and the code, asks only what they can't answer, settles
  gaps in the tickets (updating a ticket only with your permission), investigates dependencies, sizes the work into
  beads with an implementer model each, and writes the whole graph to beads in one step. The plan is done when you
  approve it. If you refuse an update to a ticket that has gaps, planning stops and no beads are written.
- **`/inflow:make [epic id]`** checks for `bd`, a beads database and an approved plan with open work, and refuses,
  changing nothing, if any is missing. Otherwise it previews the run; you tell the main conversation to start.
  Each bead gets its own branch and worktree cut from the session's branch, runs through the stages in
  `.claude/inflow.yaml` (subagents with their own mission, model and tools, or shell gates), and merges back with
  `--no-ff` once its gates pass on the exact content being merged. By default nothing is pushed; the
  `pull_requests` setting (see [Pull requests](#pull-requests)) changes that.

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
- For `pull_requests` only: a GitHub repository, `gh` signed in with permission to push, and
  no-mistakes installed and set up in the repository with
  `no-mistakes init`. See [Pull requests](#pull-requests).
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

## Pull requests

Off by default: with no `pull_requests` setting, inflow never pushes, and a run only updates the session's branch
locally. The rest of this section describes what changes when it is on.

### Turning it on

Uncomment and edit the block at the end of `.claude/inflow.yaml` (`/inflow init` and `examples/inflow.yaml` both
carry it commented out):

```yaml
pull_requests:
  enabled: true
  replaces: review      # the agent stage no-mistakes stands in for; default review, when the file has one
  ci_timeout: 30m       # how long to wait for CI on a pull request's current head; default 30m
```

It needs:

- A GitHub repository whose `origin` is on github.com (or on a GitHub Enterprise host, when `tracker.provider` is
  `github`). GitLab is not supported yet.
- `gh` signed in, with permission to push to the repository.
- `no-mistakes` on your PATH, and `no-mistakes init` run once in the repository. The preview refuses to start the run,
  and says what is missing, if any of this is not so.
- A repository with no CI needs `no_ci: true` in its no-mistakes configuration. Without it, beads escalate.

`replaces` must name one of your agent stages, and not the start stage or `implement`. The name `pull_request` is
reserved while the setting is on. Beads still run `implement` and the gates in `verify` first. If `replaces` is not
set and the file has no `review` stage, the pull request step runs just before the merge.

### What happens

1. **Starting.** The preview tells you what starting does to the session's branch: nothing if it matches origin,
   otherwise it pushes the new commits (or the whole branch if origin lacks it), or fast-forwards it. If origin and
   the local branch have each gained different commits, the run does not start. The preview also says whether a final
   pull request follows, and warns when GitHub's branch rules may refuse a direct push.
2. **Each bead.** When a bead reaches the stage named by `replaces`, inflow starts no-mistakes in the bead's worktree
   (or rejoins the run it already has). no-mistakes works through its steps in this order: intent, rebase, review,
   test, document, lint, push, pull request, CI. Review and test run locally first; only then is the bead's branch
   pushed and a pull request opened into the session's branch, and CI runs last.

   Beads take turns at this: only the first in the queue runs no-mistakes, waits for CI and merges. The others are still
   built meanwhile, and `/inflow status` shows who a bead waits behind. The bead whose turn it is counts towards
   `max_parallel` until its merge is pushed; beads waiting for a turn don't. A bead that escalates, is blocked or dropped, or
   goes back to another stage gives up its turn. After your answer it goes next, behind the current bead and any answered
   earlier.
3. **Findings.** When no-mistakes stops for a decision, an agent answers the ones it can: fix, or leave. Findings
   marked ask-user are different: the agent may fix one itself when the fix is clear, has low impact and follows from
   the bead. The others, and any left unfixed, are reported as a question, the main conversation asks you, and the
   answer is passed on. A bead whose ask-user findings were approved
   or declined without a fix does not merge unless you decided each of them; otherwise it escalates. The agent never uses `no-mistakes --yes`.

   A step other than review that did not pass (a failing test or lint command, say) is accepted only by
   `/inflow resolve <bead> approve [reason]`, or by telling the main conversation after it asked you. That counts for that
   step, no-mistakes run and commit only: after a new run or commit you are asked again. `retry` never accepts one. If
   inflow can't tell what was overridden, it asks you too. Approving never replaces CI: the checks on GitHub have to be
   green. If you approved a failed ci step, get the checks to pass on that commit (rerun them, say) and then retry.
4. **CI.** inflow waits for the checks on the pull request's current head. `ci_timeout` counts from when that head
   was first seen, and starts again when the head changes or a check runs again after CI passed. When it runs out the bead escalates. A single wait never
   lasts more than 3 hours. Once the checks pass, inflow takes the pull request over with `no-mistakes axi handoff`. If
   that is refused it tries again until `ci_timeout` runs out.
5. **Merge.** Only a commit that was checked as a whole merges. It must be the pull request's latest, contain origin's
   copy of the session's branch, and have passed no-mistakes, CI and inflow's gates. inflow merges it with `--no-ff`, so
   the merge has exactly that commit's files, and pushes the session's branch (never by force). It never merges the
   session's branch into a bead. If either branch moves, even while the gates run or at the push, a new no-mistakes run
   checks the bead again. So does a CI repair that no-mistakes did not review and test afterwards. If a check on GitHub no
   longer passes, the bead goes back to waiting for CI, or to a new run when the check failed, and that counts as a recheck
   too. A fourth recheck
   escalates instead; the count starts over when you decide or the bead goes back to a stage that changes code. If the
   push is refused for another reason, the local merge is undone and the bead escalates.
6. **Completed.** A bead counts as completed when its merge is on origin, GitHub shows its pull request as merged and
   the no-mistakes run has ended. Only then is its worktree removed, its branch on GitHub deleted and the commits
   inflow kept for it under `refs/inflow/<run>/<bead>/` dropped. Until then the worktree stays, and `/inflow status`
   shows why. Beads that depend on it can start once the merge is pushed, without waiting for this.

### What is published

Everything below goes to GitHub, so the repository's readers can see it:

- The plan's title and the titles of dropped or merged beads, in the final pull request, and a dropped bead's reason in
  the comment that closes its pull request.
- The beads' text: each bead's title, scope and acceptance criteria are given to no-mistakes and appear in its pull
  request. A closing keyword in that text ("fixes #12") is turned into "see", and the bead's ticket link is put in as a
  plain line, so a bead pull request never closes a ticket.
- One inflow comment on each pull request: the gates and where they passed, the no-mistakes rounds, the findings that
  needed a decision and who decided them, and the exceptions approved, each with the note of the decision. Every step
  that did not pass is listed with its commit, who approved it and why, approvals for earlier commits included. When you
  decide a finding or approve a step, the text you type at resolve is that note, so your words are published. After the merge it also names the merge commit
  and the gates that passed on it. inflow never edits the pull request's description, because no-mistakes rewrites it.
- The test evidence and findings no-mistakes itself writes into the pull request.

### Visual beads

A bead that `/inflow:plan` marked `screenshot` or `video` changes how something looks. no-mistakes is told to put
one in the pull request. Before the merge inflow looks for an image or video in the description, or in a comment by
someone other than inflow, and the bead escalates with a message saying what is missing until there is one. A video bead
needs a video; a screenshot bead accepts an image or a video.

### What stays on your machine

no-mistakes keeps its own run records, logs and evidence in its own data folder, and inflow does not delete them. Commits
that a no-mistakes rebase replaced are kept under `refs/inflow/<run>/<bead>/` in the
repository until the bead completes. A dropped bead keeps its branch, here and on GitHub, and its open pull request is
closed with the reason as a comment. The beads database and `.claude/inflow-runs/` never leave the machine.

### The final pull request

When the run completes, inflow pushes the session's branch if origin lacks anything, then:

- On a branch other than the default, opens one pull request into the default branch, titled with the plan, or adds
  this run's section to the one already open and changes nothing else in its description. The section links each
  merged bead's pull request, lists dropped beads with the reason, and has a `Closes` line for each ticket whose beads
  all merged. A person merges it.
- On the default branch there is nothing to open. inflow comments on each finished ticket, linking its pull
  requests, and closes it.
- With no bead merged, it does nothing.

Each GitHub step is tried three times. If one still fails, the run's summary says what was not done and where the title
and text were saved to use by hand.

### On the default branch

With the integration branch the default branch, the preview says there is no final pull request. The bead pull
requests merge into the default branch itself, so a protected default branch can refuse the pushes: the preview
warns when it can tell. Tickets are closed by inflow at the end, not by a closing keyword.

### Resuming and guardrails

If the run's state cannot be saved (3 tries), the run pauses: you get one message with the reason, nothing new starts,
and work already running keeps going. Fix the cause and run `/inflow resume`. In the same session it saves first and
says why if it still cannot. In a new session it continues from the last saved state, and a merge already made (pull
requests off) is not made twice. A bead that has merged is never escalated by a later error.

After a crash or reboot, `/inflow resume` starts a new agent for each bead whose agent died, in the same worktree and
stage, with the stage's full time limit. It does not count as a visit, and the agent is told that the worktree may hold
unfinished work. If the dead agent had already reported, its report is used. After a plugin reload, agents still running
are kept and get the rest of their time. A git merge left half finished in the integration checkout needs you.

A run belongs to the session that started or last resumed it. While that session is open, another session in the same
checkout changes nothing: `/inflow status` there says the run is live elsewhere, `resume`, `resolve`, `drop`, `stop` and
`sync-labels` refuse, and the git guardrails apply. Once the first session has closed or crashed, run `/inflow resume` in
any session in that checkout.

`/inflow resume` keeps the queue, rejoins the no-mistakes run of the bead whose turn it is and continues; a crash between a merge and its cleanup is repaired.
Agents never run `git push`. With `pull_requests` on, agents outside the pull request stage may not call no-mistakes at
all. In that stage an agent may read its status, logs and rounds, answer, and respond with `fix`. `approve` is allowed at the
review step, and at another step only once you approved that gate.

`git checkout`, `git switch` and `git reset` are allowed in a different repository (a separate clone), for agents and for
the main conversation. Write it as `git -C /absolute/path checkout --detach <commit>`, or `cd /absolute/path && git ...`.
The main conversation may also leave out the folder when its session folder is in the clone; an agent may not. The guard
asks git which repository the folder is, and still refuses the run's checkout, its worktrees, anything inside them or
linked to them, and any folder it cannot read (a variable, `~`, a missing folder). Every other git command is judged as before.

## Implementer model

Each bead names a model (`haiku`, `sonnet` or `opus`) for the `implement` stage. `stages.implement.model` in
`inflow.yaml`, if set, overrides every bead's. After two failed attempts (gates failed, or review asked for changes; one run that fails several gates is one attempt)
the next attempt steps up a model; `/inflow status` shows step-ups.

## Board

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

## Commands

```
/inflow:plan <idea | ticket refs>
/inflow:make [epic id]
/inflow init [--force]
/inflow check
/inflow status
/inflow resume
/inflow resolve <bead> retry [guidance] | approve [reason] | goto <stage> [guidance] | block [reason]
/inflow drop <bead> [--dependents=drop|detach] [reason]
/inflow stop <bead>
/inflow cancel [--yes]
/inflow sync-labels
```

`/inflow cancel` discards a previewed run. On a running or paused run it first says what it would do and changes
nothing; `/inflow cancel --yes` then ends the run for good. It stops every agent, and for a bead with a pull request
it stops the no-mistakes run and closes the pull request. Beads that started but have not merged lose their work: their
worktrees are removed even with uncommitted changes, and their branches are deleted, merged or not. Their beads go
back to open and unassigned, and their tickets lose the in-progress label. Beads that never started are cancelled
as well. Merged and dropped beads, and the integration branch, are not touched. A cancelled run cannot be resumed;
a later `/inflow:make` runs the plan's open beads again. It refuses while a bead is merging or being dropped. Gate
commands already running are not killed: their worktree is removed under them and their result is ignored.

`/inflow init` writes `.claude/inflow.yaml` from what the repository holds: it picks gates from `package.json`,
`composer.json`, phpunit, phpcs, phpstan, Cargo, Go, pytest, ruff or a Makefile, notes a DDEV project, and gitignores
`.claude/inflow-runs/`. With no test command found, it writes a placeholder gate that fails until you replace it.

Worktrees go in `<worktree.root>/<run-id>/<bead>`. Without `worktree.root` they go next to the checkout you run from, in
a folder named after it: a run in `~/code/app` puts them in `~/code/app-worktrees/`. `worktree.root` can be any path:
`~` or `~/...` starts at your home folder, a relative path starts at the checkout, and an absolute path is used as it is.
A root inside the checkout should be gitignored; `/inflow check` warns if it is not. During a run, the main conversation
may not change files in the run's worktrees, and an agent may change only its own.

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
- `hooks/register.ts`: the mod: `/inflow` controls, the `preview_run`/`show_plan`/`start_run`/`resolve`/`report` tools, guardrails.
- `hooks/owner.ts`: which session a run belongs to (`owner.json`).
- `hooks/runtime.ts`: calls `inflow`, spawns agents, saves `state.json`, serializes bead writes, posts notices.
- `hooks/core/`: the run's state machine, model routing and prompts, pure and tested with Node.
- `cli/`: the deterministic CLI, `inflow`: bd install, plans, tickets, make preflight, beads, worktrees, gates, merging,
  and with `pull_requests` on, `inflow pr drive | adopt | complete | evidence | finish | drop` and
  `inflow git merge --pull-request` (see [cli/README.md](cli/README.md)).

## Tests

```bash
npm test              # unit and integration
npm run typecheck
npm run test:e2e      # plan, approval and a run against the real pinned bd (downloads it once)
claude plugin test    # the mod
```

CI runs all four on Linux x64 and arm64 for every pull request and every push to main. It adds macOS x64 and arm64 only for a pull request from this repository's `develop` into `main` (`.github/workflows/test.yml`).

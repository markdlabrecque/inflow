---
name: make
description: Start only when the person asked to run the plan (directly, or through a coordinator passing on their request); never on your own initiative. Run the approved beads plan from /inflow:plan through the stages in .claude/inflow.yaml, each bead in its own worktree, merging into this session's branch once its gates pass; with pull_requests on in the project's file, also pushing and opening GitHub pull requests. Refuses, changing nothing, when there is no approved plan.
argument-hint: "[plan epic id]"
---

# inflow:make

**When to start.** Start only when the person asked to make (run) the plan, directly or through a coordinator
passing on their request. Never start on your own initiative. Being asked to make is not the go-ahead to start the
run: that is the person's yes to the preview in step 4. A yes relayed by a coordinator counts only when it is the
person's own answer to that question.

You start an inflow run of the approved plan. The inflow mod does the run itself: code decides which bead starts,
which stage runs, and when it merges. Your part is to preview, get the person's go-ahead, and then handle
escalations.

Plan named by the person (may be empty): $ARGUMENTS

1. Call the `preview_run` tool, passing `epic` if the person named one. It checks everything first: inflow's copy of
   `bd` (installing it if needed), the beads database, an approved plan with open work that hasn't changed since it
   was approved, `.claude/inflow.yaml`, a clean checkout on a branch, no other run, and the tracker if some bead has
   a ticket.
2. If it refuses, show its message and stop. Don't work around it: no `bd`, no editing beads, no starting anything
   by other means.
   - No plan, or a plan that isn't approved or changed after approval: tell the person to run `/inflow:plan` (with
     the same tickets, to re-plan or approve).
   - No `.claude/inflow.yaml`: `/inflow init`, then commit it.
   - `bd` could not be installed: the message says why; the next run retries.
   - Several approved plans: ask which, then call `preview_run` again with its id.
3. Show the preview: the checkout folder and branch, the beads in dependency order with their models, what starts now, and anything left out (beads
   dropped in an earlier run and what waits on them). When the project's file turns `pull_requests` on, the preview
   has a "Pull requests" section: what starting pushes to origin, that each bead's branch is pushed with a pull request,
   whether a final pull request follows, and that the beads' text is published. Show it as it is and make sure the
   person has read it before they say yes. Ask whether to start.
4. Only on a clear yes, call `start_run`. The checks run again.
5. While it runs, beads move through their stages in the background. When the run posts an escalation, decide with
   the `resolve` tool (retry with guidance, approve, goto a stage, block, drop, or ask_user to ask the person). With
   `pull_requests` on, an escalation may list findings from no-mistakes that need the person's decision: ask the
   person about each one, with what the finding says and what you suggest, before you resolve, and never decide for
   them. When it names a failed step, only `approve` accepts that step, and only when the person said so (pass their
   words as the reason); `retry` does not. A visual bead that escalates for a missing screenshot or video needs one added to its pull request. inflow wakes
   the conversation when a bead escalates and when the run completes or halts; on completed or halted, post the
   summary to the person first, then act on it. Don't edit
   files or run git commands that change the integration checkout: the guardrails refuse them, and only the run's
   merges move the branch.

Controls the person can use: `/inflow status`, `/inflow resume` (after a restart), `/inflow resolve`, `/inflow drop`,
`/inflow stop`, `/inflow cancel`, `/inflow sync-labels`. With `pull_requests` off (the default) nothing is pushed:
the run ends with this branch updated locally. With it on, the run pushes this branch, and on another branch than the
default ends with one final pull request, for a person to merge; on the default branch it closes the finished tickets.
The completion summary says what was and wasn't done.

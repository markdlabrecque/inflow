# inflow

The deterministic half of inflow: the pinned `bd` install, plans and tickets for `/inflow:plan`, the make preflight
and bead writes for `/inflow:make`, worktrees, gates and the gated `--no-ff` merge. The skills and the mod call it;
you can also run it by hand. The design is in [docs/PRD-inflow.md](../../docs/PRD-inflow.md).

Requires Node 22.18 or later (it runs the TypeScript directly), git, and `glab` or `gh` signed in when tickets are
involved. With `pull_requests` on in `inflow.yaml`, the commands under "Pull requests" also need `gh` signed in
and `no-mistakes`; without it nothing here pushes. Commands that need `bd` read `CLAUDE_PLUGIN_DATA`, the plugin's
data folder, which Claude Code provides.

```bash
npm install   # from the inflow folder, one level up
./bin/inflow.ts --help
```

Every command prints JSON. Exit code 0 means the command ran, and `status` carries outcomes such as
`conflict` or `gate_failed`. Exit code 1 means it could not run, with `{ ok: false, error: { kind, message } }`.

## Plan dry run

`inflow plan write --dry-run --file plan.json` runs every check a real write runs and prints the same text as
`plan show` would after the write (new beads show their key where an id will be), without writing beads, making a
database, touching `.git/info/exclude` or changing the tracker. It prints `{ ok, dryRun: true, epic, text,
pendingUpdates, problems, changes }`. A ticket with gaps whose update is still waiting for permission is listed in
`pendingUpdates` with its gaps; a real write refuses it. Refused or failed tickets, shape errors, cycles, closed or
changed tickets and tickets already in another open plan are `problems` (exit code 1, `text` empty). With `epic` set,
`changes` lists what would be added, updated, kept and deleted. The order matches `plan show` after the write: each
bead's position in the plan file is saved with it.

## Bead writes during a run

`beads claim | close | drop | detach | release | sync` and `make finish` print `{ ok: true, ... }`. When something other than the
run changed the project's beads since the run's last bead write, the output also has
`changedOutside: [{ id, change: 'added' | 'deleted' | 'changed', fields }]`, reported once. If the check itself fails,
the write still counts and the output has `outsideCheckError`, next to any changes found before the write. Beads the run wrote are left out of the next check. The run's own writes are never reported.

`beads release` is for a cancelled run: the bead goes back to open and unassigned, with the reason as a note, and
loses the dropped label if it had one. A closed bead stays closed. `git cleanup --discard-branch` deletes the bead's
branch even when it is not merged into the integration branch; with `--force` the worktree goes even with uncommitted
changes. Only `/inflow cancel --yes` uses them.

## Pull requests

`inflow pr drive` starts no-mistakes on a bead, or rejoins the run or pull request it already has, and polls until one
`status`: `ready` (`number`, `url`, `head`), `gate` (`step`, `findings`, `head`), `recheck` (`reason`), `failed`
(`reason`) or `timed_out` (`waitingFor`, `url`). While no-mistakes watches a pull request whose checks pass, it runs
`no-mistakes axi handoff`, again at each poll if that is refused; `ready` follows only once the run has ended on the pull
request's head. `recheck` means the ended run did not check what would be merged: the pull request's branch moved, the
commit lacks the latest integration branch, or CI was repaired with no test round after it. The next call then starts a
new run. `--ci-timeout-ms` (default 30 minutes) counts from when the pull request's current head was
first seen; a call never lasts more than 3 hours. `unfixed` lists the ask-user findings that were approved or declined
without a fix; the run merges only when a person decided each of them. `overrides` lists the steps that did not pass and
were let through (`step`, `round`, `runId`, `head`, `reason`); each needs the person's approval for that run and commit. A bead has one `pr drive` at a time: a new one,
`pr adopt --end-run` and `pr drop` stop the earlier one, which prints `stopped`.

`inflow pr adopt` brings the pushed commits into the bead's worktree and prints `current`, `fast_forwarded` or
`moved`. After a rebase it moves the branch and keeps the old commit under `refs/inflow/<run>/<bead>/`. It fails with
`unseen_work`, changing nothing, when uncommitted changes or commits no-mistakes never saw would be lost. `--end-run`
stops an active no-mistakes run first and takes back its unpushed commits. Those stay when the pull request is still on
a commit the worktree had before.

`inflow git merge --pull-request` merges exactly the commit `pr drive` reported ready and pushes the integration branch,
never by force. The commit must still be the pull request's latest and contain origin's integration branch, and the
gates must pass on it; the integration branch is never merged into the bead. Besides `merged` and `gate_failed` it
prints `pr_changed` (`reason`) when either branch moved, also during the gates or at the push, or a check no longer passes.
Nothing is merged then, and the bead goes back to `pr drive`. It fails with `unseen_work`, `integration_diverged`, or `push_refused` after
undoing the local merge. Run it again after a crash: it pushes if needed and returns the merge that is already there.

`inflow pr complete` prints `completed` once the merge is on origin, GitHub shows the pull request as merged and the
no-mistakes run has ended. It then deletes the bead's branch on GitHub (`branchKept` says why if it could not) and
`refs/inflow/<run>/<bead>/`. After 60 seconds, or at once with `--no-wait`, it prints `waiting` with the `reason`
and removes nothing.

`inflow pr finish --run-id ID` runs when the run completes. It prints `nothing` when no bead merged, and otherwise pushes
the integration branch if origin lacks commits (never by force). On another branch than the default it opens the one
final pull request, titled with the plan, or adds the run's marked section to the open one and changes nothing else in
its description (`pull_request`). The section links each merged bead's pull request, lists dropped beads with the
reason and has a `Closes` line for each ticket whose beads all merged. On the default branch it comments on each
finished ticket, linking its pull requests, and closes it (`closed`). Each GitHub step is tried three times. It prints
`failed` (`notDone`, `file` holding the title and text to use by hand, `retried`, and `pushed`, which is null when
origin could not be checked) and exits 0; it exits 1 only when it cannot run.

`inflow pr evidence --run-id ID --bead ID [--merge-commit SHA]` writes the bead's one inflow comment on its pull request,
or updates it: the gates, the no-mistakes rounds, the findings that needed a decision, and the exceptions approved,
with every step that did not pass, its commit, and who approved it and why. With
`--merge-commit` it adds the merge commit and the gates that passed on it, and leaves the rest of the comment as it was. Before the merge it prints `media_missing`
(`needed`, `message`) when a bead marked `screenshot` or `video` has none in the description or in a comment by someone
other than inflow; it writes nothing then. It fails, so the bead escalates, if the comment can't be written or, before
the merge, the no-mistakes run or its rounds can't be read.

`inflow pr drop --reason TEXT` stops the bead's no-mistakes run, brings its commits into the bead's branch when that is
safe, and closes an open pull request with the reason as a comment. The branch stays, here and on GitHub. What could not
be done is in `warnings`.

## Data

- `${CLAUDE_PLUGIN_DATA}/bd/1.3.4/bd`: inflow's copy of `bd`; `dolt-root/` holds Dolt's config, so nothing goes to `~`.
- `<main worktree>/.beads/`: the beads database, excluded through `.git/info/exclude`.
- `<git common dir>/inflow/`: `tickets.json` (what plan read and wrote on each ticket), `active-run.json`, and `beads-seen.json` (the beads the run last saw, removed with the marker).
- `.claude/inflow-runs/<run-id>/<bead>/`: `bead.json`, `bead.md`, `gates.json` (gate records by tree hash),
  `gates/<gate>-<n>.log` (plus `gates/failed-<n>.log`, the combined log when several gates fail in one run), `setup.log`, `teardown.log`, with pull requests `intent.md` (what no-mistakes is told) and `pr.json` (the pull request and every commit no-mistakes has seen) and, while `pr drive` runs, `drive.pid`, and the mod's `state.json` and `owner.json` (the process the run belongs to) in the run folder. Worktrees go in `<worktree.root>/<run-id>/<bead>`; the root defaults to `<checkout>-worktrees` next to the checkout, and `~` is the home folder.
  The runs folder should be gitignored, and so should the worktree root when it is inside the checkout; `inflow check` warns if not.

## Tests

```bash
npm test
npm run typecheck
```

Tests build throwaway repositories in the system temp folder with git's global config and hooks switched
off, and use a fake tracker (`INFLOW_FAKE_TRACKER=<file>`), so they never call GitLab or GitHub. The bd installer is
tested against a local HTTP server; `npm run test:e2e` uses the real release.

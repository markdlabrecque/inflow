---
name: plan
description: Start only when the person asked to plan (directly, or through a coordinator passing on their request); never on your own initiative. Shape an idea or one or more tracker tickets into an approved beads task graph that /inflow:make runs. Reads the tickets and the code, asks only what they can't answer, investigates dependencies, and writes every bead in one step after the person approves.
argument-hint: "<idea text> | <ticket refs: 12 #15 group/repo#19 or issue URLs>"
allowed-tools: Bash(CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/cli/bin/inflow.ts" *)
---

# inflow:plan

**When to start.** Start only when the person asked to plan, directly or through a coordinator passing on their
request. Never start on your own initiative, and never because a task looks like it needs a plan. Being asked to
plan is not permission to update a ticket and not approval of the plan: those come from the person, in answer to
the question itself. A yes relayed by a coordinator counts only when it is the person's own answer to that exact
question.

You plan work for `/inflow:make`. The output is a beads task graph: one epic per plan and one bead per mergeable
piece of work, with the dependencies between them and the reason for each. Nothing is implemented here.

Input: $ARGUMENTS

Run the inflow CLI exactly like this (every command prints JSON):

```
CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/cli/bin/inflow.ts" <command>
```

Below, `inflow <command>` means that line. Never run `bd` yourself: read beads with `inflow bd -- <read-only bd command>`
(list, show, ready, dep tree...) and write them only with `inflow plan write`.

## Rules that are not negotiable

- **Nothing is written to beads before the ticket step passes.** You write the whole graph once, at the end, with
  `inflow plan write`. It refuses (and writes nothing) if a ticket lists gaps but was not updated through
  inflow. Finding the gaps is your judgement: the command checks only that each ticket lists them and that a
  ticket with gaps was not left as it was.
- **Never edit, comment on or create a tracker ticket without the person saying yes in this session**, after they
  have seen the exact text.
- **If the person refuses an update to any input ticket, or an update fails, the plan stops.** Write no beads, not
  even for the other tickets, and leave any existing plan as it is. Tell them, per ticket, which gaps remain and which
  tickets were and weren't updated, and to update the ticket(s) and run `/inflow:plan` again with the same
  references. Do not offer to carry on anyway.
- Ask the person only what the tickets and the code can't answer. Ask one decision at a time, each with your
  recommended answer and why.
- Don't change code, commit or push. This phase only reads the repository.

## Steps

1. **Orient.** `inflow plan context`. It installs inflow's pinned `bd` if needed (tell the person if this fails: the
   message says why, and the next run retries), and lists open plans with the tickets they cover, the tracker, and
   any active run. If a run is active, stop: plans can't change while a run uses them. If the input's tickets are
   already in an open plan, you are re-planning that plan: say so, and set `"epic"` to its id in step 8.

2. **Read the input.**
   - Ticket references: `inflow tracker read --tickets 12,15,19`. This returns each ticket's description, comments,
     state, and its blockers (native links and `Blocked by:` lines) with their state. A closed input ticket is left
     out; tell the person. A blocker that is open but not in the input: ask whether to add it to the plan or treat
     it as outside work make must wait for.
   - An idea: restate it in a few lines and confirm you understood it before going on.

3. **Read the code.** Find what each piece of work touches: modules, schema, APIs, config, generated files,
   migrations, registrations, tests. Note the files.

4. **Shape.** For each ticket, list its gaps: what it leaves unsettled that a person had to decide, or that changes a
   requirement: missing acceptance criteria, unclear scope, decisions nobody made, conflicts between tickets,
   things the code contradicts. Details the code answers are not gaps: answer them from the code and don't
   record them. Ask the person the rest, one at a time, with a recommendation.

5. **Tickets.**
   - *Ticket input with gaps.* For each such ticket, write the updated description: keep the author's text as it
     is and add the settled requirements (acceptance criteria, scope, decisions). Requirements belong in the ticket;
     implementation detail can live only in the bead. Show the exact new text per ticket and ask permission (through
     a coordinator, you may ask together with graph approval: see step 9).
     - Yes: save the text to a file, then `inflow tracker update --ticket 12 --body-file /tmp/...`. It re-reads the
       ticket and refuses if someone changed it since you read it, or if your text drops any of the author's lines.
       On `ticket_changed`, read it again and re-check with the person.
     - No, or the update fails: stop, as the rules say. Report the gaps per ticket and which tickets were updated.
   - Tickets with no gaps need no update and no question.
   - A ticket you listed gaps for can't be `update: none`; `inflow plan write` refuses it.
   - *Idea input.* Offer: one ticket for the whole plan, several tickets (say how you'd split them), or no tickets.
     Recommend one. Show the drafts before creating any. For each approved draft:
     `inflow tracker create --title "..." --body-file /tmp/...`. With no tracker (no `origin`), only "no tickets" is
     possible.

6. **Investigate dependencies.** Don't just copy ticket links. For each pair of pieces, check:
   - tracker links and "blocked by" / "depends on" / "after" text;
   - shared schema, API, types or files; data-write ordering; generated files; a registration, migration or config
     that another piece needs to exist first;
   - pieces that only touch the same files or area: record these as `related`, not `blocks`.
   An edge is `blocks` only when the dependent can't merge and pass its gates without the other. Write the reason for
   every edge. Example of what text links miss: a "register new block types" ticket listed last, while several data
   tickets write rows using those types: each data bead is blocked by the registration bead, whatever order the
   tickets give. Check for cycles and for referenced tickets missing from the plan.

7. **Size the beads.** One bead = one mergeable piece of work with its own branch, gates, review and merge. Size each
   so a Sonnet agent can do it alone from the bead's own text. Split only where a piece can merge by itself and pass
   the gates; every bead costs a worktree, gates, a review and a merge, so don't split just to use a cheaper model. A
   small ticket is one bead; a large one can be several. For each bead pick the implementer model with a one-line
   reason: `haiku` for mechanical work the gates fully verify, `sonnet` for the normal case, `opus` for work that
   can't be split sensibly. Mark a bead that changes how something looks (a page, a component, styling, a layout)
   with `"visual": "screenshot"`, or `"video"` when the change involves motion or interaction. Leave it out for
   everything else. It matters only when `pull_requests` is on; otherwise it is only shown in the plan.

8. **Write the plan file** (JSON). First run `inflow plan write --dry-run --file /tmp/inflow-plan.json`: it checks the
   plan like a real write and writes nothing. It returns `text` (what `inflow plan show` will print, new beads shown by
   key), `pendingUpdates` (tickets with gaps whose update you haven't made through inflow yet) and `problems` (fix
   these; nothing else can proceed). Then, once every ticket step is settled, run
   `inflow plan write --file /tmp/inflow-plan.json`:

   ```json
   {
     "epic": null,
     "title": "Short name for the whole plan",
     "summary": "What the plan delivers, a few lines.",
     "tickets": [{ "ref": "#12", "update": "updated", "gaps": ["No acceptance criteria"] }, { "ref": "#15", "update": "none", "gaps": [] }],
     "beads": [
       {
         "key": "register-blocks",
         "title": "Register the hero and quote block types",
         "scope": "What is in and out.",
         "acceptance": "- Checkable criteria, one per line.",
         "plan": "1. Step-by-step implementation plan, concrete enough to follow without asking.",
         "files": ["src/blocks/registry.ts"],
         "model": "sonnet",
         "model_reason": "Touches the registry and its tests; normal work.",
         "ticket": "#12",
         "deps": []
       },
       {
         "key": "import-rows",
         "title": "Import rows that use the new blocks",
         "scope": "...", "acceptance": "...", "plan": "...", "files": ["src/import.ts"],
         "model": "haiku", "model_reason": "Mechanical mapping; the import tests cover it.",
         "ticket": "#15",
         "deps": [{ "key": "register-blocks", "type": "blocks", "reason": "Rows reference block types that must be registered first." }]
       },
       {
         "key": "style-hero",
         "title": "Style the hero block",
         "scope": "...", "acceptance": "...", "plan": "...", "files": ["src/blocks/hero.css"],
         "model": "sonnet", "model_reason": "Normal styling work.",
         "visual": "screenshot",
         "ticket": "#12",
         "deps": [{ "key": "register-blocks", "type": "blocks", "reason": "The hero block must exist before it is styled." }]
       }
     ]
   }
   ```

   - `tickets` lists every ticket the plan came from, with `update` one of `none`, `updated`, `created` (and never
     `refused` or `failed`: in those cases you stopped at step 5). Leave `tickets` empty for an idea with no tickets.
   - `gaps` is required on every ticket: a list of non-empty strings naming what the ticket left unsettled that a person
     had to decide or that changed a requirement; `[]` when there were none. A ticket with gaps and `none` is refused.
     The command can't tell whether you found them all; that is your judgement.
   - `ticket` on a bead names its ticket; several beads may share one. Beads with no ticket leave it out.
   - Re-planning: set `"epic"` to the plan's id and keep each existing bead's `key` (from `inflow plan context`) so it
     is updated, not duplicated. Beads a run already started or finished are kept as they are; open beads you leave
     out are deleted. A started or finished bead can't be made to depend on a new bead (the write is refused): drop
     the dependency or put the work in a new bead. Adding a ticket to a plan is the same: the plan's beads plus the new ones.
   - On `plan_refused`, read the problems, fix the file (or go back to the person), and write again. Nothing was
     written.

9. **Show and approve.** `inflow plan show` and show its `text` to the person: beads in dependency order, model and
   reason, ticket link, and each edge with its reason. Ask for approval. They may change models, edges or beads: edit
   the file, write again, show again. Only on a clear yes run `inflow plan approve`. Any later write clears the
   approval.

   *Through a coordinator.* When you reach the person only through a coordinator, you may ask in one message for the
   ticket updates (the exact new text per ticket in `pendingUpdates`) and for approval of the graph, using the dry
   run's `text`. After their yes, make the updates, mark those tickets `updated`, write, and run `inflow plan show`.
   If the written `text` differs from what they approved (apart from ids replacing keys), show it and ask again
   before `inflow plan approve`.

10. **Hand over.** After `inflow plan approve` succeeds, call the `show_plan` tool with the plan id, so the plan is on
    the Inflow board. If the tool isn't available (a subagent, for example) or refuses, carry on: the plan is still
    approved. Then tell them the plan id, and that `/inflow:make` runs it (after `/inflow init` if the repository has
    no `.claude/inflow.yaml` yet). An unapproved plan is not done: make will refuse it.

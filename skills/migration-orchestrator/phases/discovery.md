# Phase: discovery

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### discovery
Delegate to `scout` with `task: "full-discovery"`. Merge result into state.

**Find the source repo before anything else — HARD GATE.** A migration that runs
`live-only` reconstructs every component from screenshots and a computed-style
subset. Doing that while the original implementation is on disk is the most
expensive mistake available in this whole flow, and it is invisible: the plan
just reads "Live site only (no source code)" and the run proceeds cheerfully.

1. Dispatch `scout` with `task: "find-source"` and `prod_url`. It sweeps sibling
   directories, tries `gh search repos` in the known orgs, and reads the live
   page's own tells.
2. **A candidate found → put it in the contract, do not assume.** `[ask:contract]`
   The path and what it was detected as are the source item of the run contract
   (section "Run contract" at the end of this file), not a question of their own:

   > Source: found `<dir>` (detected `deco-fresh`, 137 sections, 1217 CMS blocks).
   > `[use it / wrong repo / live-only]`

   On "use it": set `state.source.repo` and pass `--source <dir>` to
   `parity migrate` in `reconcile`.

   **Then record the cut commit — before any porting, in the same turn.** The
   store keeps shipping while the migration runs, often for weeks, and at the
   end its changes have to be brought over (`source-drift`). That is only
   possible if we know which commit we started from. Via `runner`:

   ```
   git -C <dir> fetch --quiet
   git -C <dir> rev-parse HEAD
   git -C <dir> rev-parse --abbrev-ref HEAD
   git -C <dir> rev-list --count HEAD..@{upstream}
   git -C <dir> status --porcelain
   ```

   Write `state.source.snapshot = { sha, branch, recordedAt, dirty }`.
   - **Already set? Leave it.** A resume that finds a newer HEAD must not
     "refresh" it — that silently discards everything between the real cut
     and now. `snapshot` is written exactly once per migration.
   - **Behind upstream** (count > 0): `[ask:judgement]` record the local HEAD with
     `behind: <count>` and put the count in the contract message. Recording the
     older commit is the conservative cut: `source-drift` diffs from it, so the
     commits in between are caught later instead of being skipped. Never `pull` or
     merge in the user's source checkout to "fix" it.
   - **Dirty**: record `dirty: true` and say so in the contract message — uncommitted
     changes in the source are not captured by a SHA, so they cannot be reconciled
     later.
   - **`live-only`**: there is no commit to record. Say it out loud: drift for
     this migration can only be caught by re-capturing prod, never by diff.
3. **Nothing found → say what was searched, then continue.** `live-only` is a
   legitimate answer — plenty of migrations genuinely have no source. It is only
   a failure when nobody looked. The plan records `source.searched` so the
   decision is auditable later.
4. `state.source.repo` is what every later `porter` dispatch passes as
   `source_dir`. Leaving it null when a repo exists silently downgrades every
   port in the run.
`[ask:contract]` The output target — `tanstack-deco` / `faststore-v4` — is the target
item of the contract. State the tradeoff in the contract message: **`tanstack-deco` renders standalone from props/loaders (a blind live-only
migration is viewable end-to-end); `faststore-v4` builds AND runs locally from code
(`faststore dev`), but real page CONTENT is coupled to the client's VTEX account —
uploaded via the Content Platform (`vtex content` / `yarn cms:content`; Headless CMS
`cms-sync` is legacy) + a `faststore` custom app on the orderForm. Preview real
content locally via `/api/preview` against a CP branch.** For a no-account/live-only
migration, faststore-v4 yields buildable, locally-runnable code but no real content.
See `skills/target-faststore-v4/SKILL.md`. Set `source.prodUrl` if not found automatically. `[ask:contract]` `target.dir`, when it does
not resolve from `cwd` and `--target-dir` was not passed, is asked in the contract
message — guessing the candidate
repo writes work into the wrong tree. **If the candidate repo does not exist yet,
that is normal and NOT a question for the user here** — leave `target.dir`/
`target.repo` null and let `repo-setup` create the repo (step 0 there). Never
invent a bare local dir to move on: a tree with no remote scaffolds fine and then
dies at the first `gh pr create`, six phases later.

**Source repo — HARD GATE. Do not leave `discovery` with `source.confirmed: null`.**
Run the source ladder in `skills/migration-discovery/SKILL.md` all the way to the
end, rung 5 included: fingerprint the live site, check `target_repo_dir`, check
`--source`, scan the siblings of `target.dir` via `runner`, search the remote, and
then ASK — `[ask:contract]`, in the contract message. `live-only` is a DEGRADED MODE the user opts into in writing, never a
fallthrough — in it every component is reconstructed from screenshots and computed
styles, so spacing, grid, breakpoints and class names are all guesses, and the
`triage → fix` loop converges on "close" instead of correct.

If the fingerprint says `deco-fresh` / `vtex-io` / `faststore`, **say so LOUDLY
before offering live-only**: the code exists, and proceeding without it is a choice
someone is making, not a fact about the world. Quote the evidence (`island-*.js`,
`_frsh`, `__RUNTIME__`) so the user can see why you are sure.

**FastStore v4 prod.** `#__next` + `data-fs-*` attributes + `/_next/data/…json`
requests + VTEX Intelligent Search GraphQL (`ClientProductGalleryQuery`,
`ValidateCartMutation`) is a FastStore v4 storefront. Record it as its kind —
`source.liveKind: "faststore"` with that evidence — even when the repo is never
found and the user confirms `live-only`: `source.kind` says what is on DISK,
`liveKind` says what the store IS, and a run that only wrote `live-only` lost
the second. Then load `skills/source-faststore-v4/SKILL.md` and name it in every
`porter`/`fixer` dispatch next to the target playbook. The CLI has no `faststore-v4` source kind: do not pass
`--source-kind faststore-v4` to `parity migrate` (it exits 2); the bundle's
`stack.frontend: "faststore"` is the CLI-side record.

If the user does not confirm the contract, STOP the migration and say why: no
contract, no run. Advancing on silence
is the exact failure this gate exists to prevent: a full session spent
reverse-engineering geometry from screenshots while the source repo sat one
directory up from the target.

**Board destination.** `[ask:contract]` Where the per-page kanban goes is a contract item — `terminal` (default)
or `studio`, which mirrors one card per page into the client's deco Studio task
board so they can watch progress without reading a terminal. Set
`state.board.destination`.

Choosing `studio` needs a Studio login, and nobody has to mint or export a token.
`parity` reads the session the Studio CLI saves, so the user runs **once per
machine**, in their own terminal:

> `bunx decocms auth login`

(`decocms`, not a bare `deco`: that is often the legacy `deco-cli`, whose session
Studio rejects.) **The org comes from the URL path**: the task board tools take no
org parameter. When the login belongs to exactly one org, nothing else is needed.
With several, set `PARITY_STUDIO_ORG=<slug>` for the runner's commands. If a deco
Studio MCP connector is available in the session, `ORGANIZATION_LIST` gives the
slugs to offer; with several and none named, `[ask:judgement]`: continue in `terminal`
and park the org question. Record it as `state.board.org`.
`PARITY_STUDIO_URL` + `PARITY_STUDIO_TOKEN` still override the session (CI, or
another org's token). Never ask the user to paste a token into the chat. If there is
no session, `[ask:hard-stop]` (a login only a person can do) park it as a `credential`
question, continue in `terminal` and nothing else is blocked: a board is reporting, never a
prerequisite.

**PR mode.** `[ask:contract]` Merge vs stack is a contract item. If the user asked to stack fixes, review one combined preview, or
not auto-merge, set `budget.stackPrs: true` (see `fix` / `stack-review`).
Otherwise leave it `false` (merge mode). When unsure and the user mentioned
"preview with all fixes" or "don't merge", pick stack.

**PR size.** `budget.maxPrFiles` (25) and `maxPrLines` (800) cap a PR, generated
files excluded. Set them to `null` only if the user asks. The fixer reports
`oversize` instead of opening a PR past the cap, and a fix round never appends
to an open PR of another topic.

### Run contract — the one confirmation

The last step of `discovery`, and the only time an autonomous migration asks the
user anything. Skip it, and ask nothing, when `state.autonomy.confirmedAt` is already
set (a resume): the contract holds. The full table, the `autonomy` block and the
meaning of `delegated` / `owner` are in the skill, "Run contract"; this is the
procedure.

1. **Gather before asking.** Everything above has run: the source ladder, the
   fingerprint, the target candidate, `parity migrate`'s inventory when it is cheap
   to get (or its absence). Do not send the contract with a hole that one more
   `scout` dispatch would fill.
2. **One message**, in the user's language, each line with its default, ending with
   the one thing to answer:

   > Run contract for `<host>` → `<target>` (`<commerce>`):
   > - Source: `<dir>` (`deco-fresh`, cut at `<sha7>`, `behind: N`, `dirty: false`) — or `live-only`
   > - Target repo: `<owner>/<slug>` private, created from `<template>` (authorised: `create-repo:<owner>/<slug>`)
   > - Scope: stage `pages`, starting at `/`; fixes merge into `main` after review + QA + security; fixer: `plugin`
   > - Done = parity ≥ `<target>`, no benchmark regression, `qa-sweep` run, `source-drift` reconciled. I never run a deploy (a merge to `main` triggers the control plane's own build, as before).
   > - Budgets: `<fixRounds>` fix rounds, `<maxParallel>` agents at once, PRs ≤ `<files>` files / `<lines>` lines
   > - Measured at: candidate `<dev server | PR preview>`, prod `<prodUrl>`
   > - Out of bounds: deploys, publishing CMS content to production, domains, deleting anything, `<anything you name>`
   > - Judgement calls (`as-is` / `upgrade`, spec vs prod): `[delegate to me, conservative | I decide, park them for me]`
   >
   > Reply `ok` to start and I will run until done (questions I cannot settle are
   > parked in `.parity/questions.jsonl`; answer them any time with `/parity:decide`),
   > or change any line.

3. **On the reply**, write the answers into the fields the skill's table names and set
   `autonomy.confirmedAt` to now. `ok` accepts every default. A changed line replaces
   its default; "supervised" or "ask me at each step" sets `mode: "supervised"`
   (and the run is today's: no loop, questions asked inline).
4. **Authorised actions are literal.** `create-repo:<owner>/<slug>` covers exactly that
   repo; a different name, org or visibility is a hard stop again. A hard stop the
   user did not pre-approve is parked when it comes up, never asked on the spot.
5. Emit `phase-change` to `reconcile` and continue in the same turn.

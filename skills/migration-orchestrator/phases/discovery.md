# Phase: discovery

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### discovery
Delegate to `scout` with `task: "full-discovery"`. Merge result into state.
Ask the user: "What is the output target? (tanstack-deco / faststore-v4)" — and state
the tradeoff: **`tanstack-deco` renders standalone from props/loaders (a blind live-only
migration is viewable end-to-end); `faststore-v4` builds AND runs locally from code
(`faststore dev`), but real page CONTENT is coupled to the client's VTEX account —
uploaded via the Content Platform (`vtex content` / `yarn cms:content`; Headless CMS
`cms-sync` is legacy) + a `faststore` custom app on the orderForm. Preview real
content locally via `/api/preview` against a CP branch.** For a no-account/live-only
migration, faststore-v4 yields buildable, locally-runnable code but no real content.
See `skills/target-faststore-v4/SKILL.md`. Set `source.prodUrl` if not found automatically. Ask for `target.dir` when it does
not resolve from `cwd` and `--target-dir` was not passed — guessing the candidate
repo writes work into the wrong tree. **If the candidate repo does not exist yet,
that is normal and NOT a question for the user here** — leave `target.dir`/
`target.repo` null and let `repo-setup` create the repo (step 0 there). Never
invent a bare local dir to move on: a tree with no remote scaffolds fine and then
dies at the first `gh pr create`, six phases later.

**Source repo — HARD GATE. Do not leave `discovery` with `source.confirmed: null`.**
Run the source ladder in `skills/migration-discovery/SKILL.md` all the way to the
end, rung 5 included: fingerprint the live site, check `target_repo_dir`, check
`--source`, scan the siblings of `target.dir` via `runner`, search the remote, and
then ASK. `live-only` is a DEGRADED MODE the user opts into in writing, never a
fallthrough — in it every component is reconstructed from screenshots and computed
styles, so spacing, grid, breakpoints and class names are all guesses, and the
`triage → fix` loop converges on "close" instead of correct.

If the fingerprint says `deco-fresh` / `vtex-io` / `faststore`, **say so LOUDLY
before offering live-only**: the code exists, and proceeding without it is a choice
someone is making, not a fact about the world. Quote the evidence (`island-*.js`,
`_frsh`, `__RUNTIME__`) so the user can see why you are sure.

If the user gives no answer, STOP the migration and say why. Advancing on silence
is the exact failure this gate exists to prevent: a full session spent
reverse-engineering geometry from screenshots while the source repo sat one
directory up from the target.

**Board destination.** Ask where the per-page kanban should go — `terminal` (default)
or `studio`, which mirrors one card per page into the client's deco Studio task
board so they can watch progress without reading a terminal. Set
`state.board.destination`.

Choosing `studio` needs `PARITY_STUDIO_URL` and `PARITY_STUDIO_TOKEN` in the
environment. **The token decides the organization** — the task board tools take no
org parameter and resolve it from the caller's auth, so pointing at another org
means using that org's token. Do not ask the user to paste a token into the chat;
tell them to export the two vars and re-run. If they are unset, say so once and
continue in `terminal` — a board is reporting, never a prerequisite.

**PR mode.** If the user asked to stack fixes, review one combined preview, or
not auto-merge, set `budget.stackPrs: true` (see `fix` / `stack-review`).
Otherwise leave it `false` (merge mode). When unsure and the user mentioned
"preview with all fixes" or "don't merge", pick stack.

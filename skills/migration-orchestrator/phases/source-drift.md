# Phase: source-drift

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

**Not the same as `reconcile`.** That phase asks "does the *target* already
exist, so we must not re-scaffold it?". This one asks "what did the *source*
ship while we were porting, and is it in the target?". Different question,
different repo, different time in the run.

### Why it exists

A migration takes weeks, and the store does not freeze for it. The source team
keeps merging while the target is being built, so a target that reaches parity
with the source *as it was at the cut* is not done — it is parity with a store
that no longer exists. Go-live on that ships a regression for every change the
source made in between, and nobody sees it, because every gate compared the
target against the snapshot it was built from.

### When

- **Always, before `done`.** This phase sits between `benchmark` and `done` in
  the router and cannot be skipped by reaching the score.
- **On demand**, any time: `/parity:reconcile`, or the user saying "reconcile",
  "bring over the source changes", "the Deno repo moved". On a long migration,
  run it mid-way too — one large reconciliation at the end is the expensive
  version of several small ones.

### Step 1 — is there a base to diff from?

The base is `state.source.reconciledTo.sha ?? state.source.snapshot.sha`.

- **`snapshot` is null but `source.repo` exists** — the cut was never recorded.
  Record the current HEAD now as a *floor*, and **say plainly** in the final report
  that every source change between the real start of the migration and today is
  unaccounted for and cannot be recovered by diff. Do not paper over this.
- **`live-only`** — there is no source commit. Re-run `parity run` against prod
  and treat new deltas as drift; say that this is the weaker check.

### Step 2 — how much moved?

Via `runner`:

```
parity drift --json
```

It reads `source.repo` and the base (`reconciledTo.sha ?? snapshot.sha`) from
`.parity/migration.json`, fetches, and prints one JSON object. It never writes
the state file. Pass `--source`/`--base` only to override what the file says.
`.deco/` is excluded on purpose: published CMS content has its own sync and is
not ported by hand — the command applies that exclusion itself.

Read the exit code **and** the JSON:

- **exit 2 / `{ "error": { code, message } }`** — it could not tell (no base,
  not a git repo, unknown base, no upstream, fetch failed, history rewritten).
  `[ask:judgement]` **Park the `message`** (`blocks`: the drift step and `done`). This is not zero drift; never
  record `reconciledTo` or move on from an exit 2. Fix the cause you can fix (set an
  upstream, retry the fetch once); one you cannot (history rewritten, no network)
  stays parked.
- **exit 0, `commits: 0`** → record
  `reconciledTo = { sha: <head.sha>, at, report: null }`, say so, move on.
- **exit 1** → put `commits`, `commitList` (sha, subject, date) and
  `groups` (changed files per path group) in the round file before doing anything — it
  is their store, and the size decides the plan. `files[]` has the per-file status
  (renames carry `oldPath`). `head.sha` is the source head for Step 4.

### Step 3 — reconcile

**`deco-fresh` source, with a `deco-migrate` target** — generate the work list
via `runner`:

```
npx -p @decocms/blocks-cli deco-reconcile \
  --source <source.repo> --target <target.dir> --snapshot <base> --verbose
```

It writes `<target.dir>/.reconcile/<sourceHead:7>/manifest.json`. Then apply
the gate from `skills/tools-reconcile-snapshot/SKILL.md` **before dispatching
anything**: count entries with `collision.length > 0`. More than fits in one
human review sitting → `[ask:hard-stop]` **stop and park** "convergence date with the
client" and report. That is a missing convergence date with the client, not a technical
problem.

Otherwise dispatch **`reconciler`** — one per manifest entry, in manifest
order, never two on the same file. Pass: `source_dir`, `target_dir`, `base`,
the manifest entry, the path `skills/tools-reconcile-snapshot/SKILL.md`, and the
target's `conventions.rules` + `conventions.gates`. Mark `done: true` in the
manifest as each returns; that is what makes a resume pick up where it stopped.

**Any other source kind** (`vtex-io`, or no `deco-migrate` history) — there is
no codemod pair to learn translation rules from, so there is no
`deco-reconcile` run. `[ask:judgement]` Which commits to port is the owner's
scope call: `delegated` → port every commit that touches rendered output, defer the
rest by name (CI, docs, tests, config) in the report; `owner` → park the list and
port nothing until answered. Each ported change goes to `porter` as an
ordinary component port.

### Step 4 — close the round

When every entry is `done` (or the list has been ruled on — by the user or as a delegated decision):

- Run the target's gates, then `parity run` against the pages the changed files
  render — a reconciliation that nobody measured is a claim, not a result.
- Write the report the skill describes (source head, translation rules,
  collisions and who won, what needs a human) to
  `<target.dir>/.parity/source-drift-<sourceHead:7>.md`.
- Set `state.source.reconciledTo = { sha: <sourceHead>, at, report: <path> }`.

**Never touch `state.source.snapshot`.** It is the original cut, and it stays
the original cut. Advancing it is how a migration loses the ability to answer
"what has changed since we started".

### Rules

- **A rebase, not a re-migration.** Running the codemod over the whole tree
  overwrites every manual fix the porting phase made.
- **Parity is the acceptance criterion.** A bug the source shipped is ported as
  is; fixing it is the product owner's call.
- **Deferred is said out loud.** A change not ported goes in the report as deferred,
  with who decided (the user, or the run contract's delegate) — never dropped silently.
- `[ask:contract]` Pushing to the target remote is covered only as far as the contract
  says (merge mode merges reviewed fix PRs); any other push is `[ask:hard-stop]`.

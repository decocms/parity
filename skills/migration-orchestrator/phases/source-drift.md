# Source: source-drift (a finding source of the round's verification)

Loaded by explicit path from `phases/parity.md`, when a round's verification runs this source.
Not a registered skill — no always-on cost.

**Not the same as `reconcile`.** That phase asks "does the *target* already
exist, so we must not re-scaffold it?". This one asks "what did the *source*
ship while we were porting, and is it in the target?". Different question,
different repo, different time in the run. It is a *source*: its output is cards for the next
round's `triage`, not a detour.

### Why it exists

A migration takes weeks, and the store does not freeze for it. The source team
keeps merging while the target is being built, so a target that reaches parity
with the source *as it was at the cut* is not done — it is parity with a store
that no longer exists. Go-live on that ships a regression for every change the
source made in between, and nobody sees it, because every gate compared the
target against the snapshot it was built from.

### When

- **Every round `parity drift --json` is read** (Step 2: a cheap fetch and diff); the rest runs when
  it reports commits.
- **Always in a pre-go-live verification**, so the cut is reconciled before `go-live`; reaching the
  score does not skip it.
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
- **`source.kind` is `figma`** — there is no commit either; the source moves when a person hands
  over a new file. `parity design changes --dir <target.dir>/.parity --json` is the diff: exit 1
  lists the nodes that changed since the version the sections were built from, exit 0 says the
  frames were read and are the same, exit 2 says there is no earlier version to compare (say so;
  it is not "no drift"). Each changed node is a `drift_findings` entry for the section that
  draws it. `skills/source-figma/SKILL.md` has the steps.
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
  `[ask:judgement]` **Park the `message`** (`blocks`: the drift source and `go-live`). This is not zero drift; never
  record `reconciledTo` or move on from an exit 2. Fix the cause you can fix (set an
  upstream, retry the fetch once); one you cannot (history rewritten, no network)
  stays parked.
- **exit 0, `commits: 0`** → record
  `reconciledTo = { sha: <head.sha>, at, report: null }`, `found: 0`, say so, move on.
- **exit 1** → put `commits`, `commitList` (sha, subject, date) and
  `groups` (changed files per path group) in the round file before doing anything — it
  is their store, and the size decides the plan. `files[]` has the per-file status
  (renames carry `oldPath`). `head.sha` is the source head for Step 4.

### Step 3 — the work list becomes findings

This source finds and plans; it does not port. Each unit of work below is a finding: a card
`drift:<sourceHead:7>:<entry or commit>` in the next round's `triage` (as `drift_findings`),
ported by `fix` (`reconciler` / `porter`). `found` is how many.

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

Otherwise each manifest entry is a card; `fix` dispatches **`reconciler`** per card, in manifest
order, never two on the same file. Pass: `source_dir`, `target_dir`, `base`,
the manifest entry, the path `skills/tools-reconcile-snapshot/SKILL.md`, and the
target's `conventions.rules` + `conventions.gates`. Mark `done: true` in the
manifest as each card closes; that is what makes a resume pick up where it stopped.

**Any other source kind** (`vtex-io`, or no `deco-migrate` history) — there is
no codemod pair to learn translation rules from, so there is no
`deco-reconcile` run. `[ask:judgement]` Which commits to port is the owner's
scope call: `delegated` → port every commit that touches rendered output, defer the
rest by name (CI, docs, tests, config) in the report; `owner` → park the list and
port nothing until answered. Each change to port is a card routed to `porter` as an
ordinary component port.

### Step 4 — account for the round

Once every manifest entry or commit is a card, or has been ruled on (by the user or as a
delegated decision, then listed as deferred):

- Write the report the skill describes (source head, translation rules, collisions and who
  won, the card of each entry, what needs a human) to
  `<target.dir>/.parity/source-drift-<sourceHead:7>.md`.
- Set `state.source.reconciledTo = { sha: <sourceHead>, at, report: <path> }`: everything up
  to that head is now accounted for, ported or carded, so the next round diffs from here and
  does not re-file it. The cards carry the work; the round that closes them measures the pages
  their files render (a reconciliation nobody measured is a claim, not a result), and the target's
  gates run in each card's `fix` as always.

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

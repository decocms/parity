---
name: tools-reconcile-snapshot
description: Reconcile a migrated TanStack repo against changes that landed on the Fresh/Deno source repo after the migration cut. Runs `deco-reconcile` to produce one diff per changed source file, then ports each by hand -- a rebase, not a re-migration. Needs the source commit the migration was cut from. Use when a migration has run for weeks while the store kept shipping, before go-live, or when someone says "reconcile", "bring over source changes", "the Deno repo moved since the cut", "snapshot diff" or "sync with the source".
---

# Snapshot reconciliation

You are reconciling a migrated repository against new changes in its source.

Between the cut commit and today, two things happened in parallel: the source
team kept developing, and the migration team hand-fixed what the codemod got
wrong. Your job is to bring over the first without destroying the second.

It is a **rebase**, not a re-migration. Running the codemod over the whole tree
is always the wrong answer: it overwrites manual fixes and reintroduces defects
that were already fixed.

## Why the cut commit is the whole game

Everything here is computed from one SHA: the source commit the migration
started from. Without it there is no "what changed since", only a guess — and a
guess that is too recent silently drops every source change older than it,
while one that is too old re-applies work already ported. **Record it at the
start of the migration, never overwrite it, and advance it only when a
reconcile round finishes** (step "Output", item 1).

## Step 0 — produce the input

```bash
npx -p @decocms/blocks-cli deco-reconcile \
  --source <Fresh/Deno clone> --target <TanStack clone> \
  --snapshot <cut SHA> --verbose
```

One hash. `--target-snapshot` is optional: by default the script finds the
migration commit through the `MIGRATION_REPORT.md` that `deco-migrate` left
behind, and prints which one it picked. Pass it explicitly if the migration
arrived by squash or rebase and the marker does not match — everything after
that commit counts as a manual fix, so a wrong value empties the collision list
silently.

Output in `<target>/.reconcile/<sourceHead:7>/`:

- `manifest.json` — the work list **and** the resume state
- `INDEX.md` — the same table, for a human
- `patches/NNN-<slug>.patch` — one diff per file

The script writes nothing into the target and passes no judgement.
`targetCandidates` is a guess (basename + convention), not a mapping — confirm it.

If `--snapshot` is unknown: it is the `SOURCE_HEAD` from the previous round's
report. On the first round, it is the source commit the migration was made from.

## The loop

One file at a time, in manifest order. Delegate one subagent per file — the
patch, the candidates and the collision log fit in one prompt. When a file is
done, mark `done: true` in `manifest.json`; that is how a session resumes.

**Gate, before applying anything:** count the entries with
`collision.length > 0`. If it is more than fits in one human review sitting,
**stop and report**. A reconciliation too large to review is a sign that a
convergence date was never agreed with the client — that is a conversation, not
a problem to solve here.

For each file, in order:

**1. Where does it land in the target?** The layout changed during migration.
Check `targetCandidates` against the target tree; if they do not match, find the
mapping by comparing the snapshot commit with the target's migration commit — do
not assume a convention. An empty list usually means a new file: migrate it whole.

**2. Has anyone touched it already?** `collision` already answers this (`git log`
of the target, from the migration commit to now). Empty, the path is clear.
Non-empty, you are in a collision and need to understand why before applying a
single line.

**3. Translate.** No line of the old stack reaches the target raw.

**4. Apply.** In a collision, hunk by hunk.

## Learn the translation rules before using them

Do not start from a memorised list. Compare the cut commit with the target's
migration commit: the pair shows how **this project** converted each idiom.
Extract the rules from there and state them in the report before applying.

Classes that usually show up — confirm each one in the pair before assuming it:

- reactivity and shared state, including whether reading a value during render still subscribes the component
- side effects in the render phase, legal in the old stack and illegal in the new
- `key` on the element returned by `.map()`
- browser detection, framework types, CDN imports, runtime APIs
- the Tailwind version jump: removed utilities, configuration that became CSS-first
- old-framework APIs that became no-ops in the new one — a silent failure mode, so look for the ones the target has already rewritten and treat them the same

Rules already catalogued: the `knowledge-known-issues` skill in this repo, and
`deco-to-tanstack-migration`. Use them as hints, not truth — this project's
commit pair decides.

## Collision

This is where the time goes. For each hunk, answer before applying:

> Does the local fix exist because of the new stack, or because of a defect the
> upstream change already resolves?

First case, the local fix wins. Second, the upstream change wins. Read the
message of the commit that made the fix — it is in `collision` precisely because
it usually says which one it is.

## Verify the translation, do not trust it

A codemod has already deleted CSS selector tokens in a previous migration: 40
fragments, a single word vanishing from `#id`, `label[for=""]` and combinators,
producing invalid rules that dropped the whole declaration. Nobody had touched
the file since the migration and the defect survived for weeks.

After applying, sweep what came in for ids or classes starting with a hyphen,
attributes with empty values, combinators with no target, empty classes, and
selectors that match nothing.

Run the target's checks — typecheck, tests, build.

## Non-negotiable rules

**Parity is the acceptance criterion.** If the upstream change carries a bug, it
is ported as is. Fixing it is the product owner's decision. That holds even for
a bug you are certain is a bug.

**Migration is not refactoring.** Code that looks dead gets migrated. Proving it
dead costs analysis, approval and risk; migrating it costs close to nothing. The
one exception: what prevents compiling — and then the answer is to make it
compile, not to remove it.

**CMS content does not come through here.** Published blocks arrive through
their own sync (`deco-reconcile` already filters `.deco/`). A file removed
upstream that a block still references: do not remove it, flag it.

**Do not invent scope.** You apply what changed between the two commits. An
improvement you notice becomes a note, not a commit.

## Output

A report, before any commit:

1. `SOURCE_HEAD` — becomes the `--snapshot` of the next round
2. The translation rules you extracted from the commit pair
3. Files applied without collision: source → target → rules used
4. **One section per collision**: upstream hunk, local fix, which won, and why
5. What needs a human decision — a removed file with a CMS reference, a change that depends on a new endpoint, a conflict you did not resolve with confidence
6. Checks run, and their results

Never push to the target's remote without explicit confirmation from the user.

## Where this came from

Moved from `decocms/blocks` (`.agents/skills/deco-reconcile-snapshot/`),
translated from pt-BR. The `deco-reconcile` CLI itself stays in
`@decocms/blocks-cli` — this is the playbook for using it, not the tool.

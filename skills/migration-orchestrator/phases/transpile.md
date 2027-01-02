# Phase: transpile

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

## What this phase is for

Between `reconcile` and `porting`: when the source is code rather than a live
capture, translate it mechanically before asking any agent to write anything.

A mechanical transform is not a better port, it is a different kind of thing. It
does not interpret, so it does not drift — every section comes out the same way,
and what it cannot do it leaves alone and says so. Dispatching a `porter` at a
component a codemod could have rewritten is slower AND less faithful.

## Is there a path for this pair?

| source → target | Path |
|---|---|
| `deco-fresh` → `tanstack-deco` | **`deco-migrate`.** Full transpiler + scaffold. Run it. |
| `deco-fresh` → `faststore-v4` / `faststore-deco-file` | **Partial.** No transpiler exists. See "the partial path" below. |
| `vtex-io` → anything | **None, by design.** VTEX IO has no per-component React source: blocks are implemented by platform apps and the repo holds a declarative tree plus token configs. There is nothing to transpile. Skip to `porting`. |
| `wake` → anything | **None, by design.** The source is Scriban templates that Wake renders; no Scriban → JSX transpiler exists, and a template's markup is half of the component (the other half is a vanilla script in `Assets/JS`). Skip to `porting`: each porter translates its row's `file`. |
| `live-only` → anything | **None.** There is no source. Skip to `porting`. |

Say which row applies, in one line, before doing anything. "No mechanical path"
is a legitimate outcome and it is not the same as "we did not look".

## Order

A pair **without** a transpiler runs the phase machine as written: `workflows`,
then this phase (which records that the pair has none), then `porting`.

A pair **with** one cannot: `workflows` sets the worker's identity in
`wrangler.jsonc`, and that file is the transpiler's output. So for
`deco-fresh` → `tanstack-deco` the order is `workflows` (nothing to do yet) →
`transpile` (the pick) → `migrate-script`: the transpiler, then `scaffold`
(the "Post-`deco-migrate` checklist" of `phases/porting.md`, one `decision`
per item), then `conventions` (the template step skipped it, since the branch
had no code), then `workflows`, then `build-green`. The hub's run router follows this order
(`src/hub/run-router.ts`, `BY_STEPS`). The transpiler runs once per migration:
coming back to `migrate-script` never runs it again, nor the `scaffold` step
once it went through.

## `deco-fresh` → `tanstack-deco`

`deco-migrate` transforms the tree it runs in, so never run it in the source
repository: the source is the cut `source.snapshot` names. Run it on the
migration branch of the target, over the source's tree at that commit
(`git archive` of `source.snapshot.sha`, no history, no `.env*`), committed on
its own first. The hub's step does exactly this (`src/hub/transpile.ts`). By
hand, via `runner`, in that checkout:

```
npx -p @decocms/blocks-cli deco-migrate --verbose 2>&1 | tail -100
bun run generate 2>&1 | tail -20
```

`generate` is not optional: it refreshes `.deco/sections.gen.ts` and
`.deco/meta.gen.json`, and typecheck fails against stale generated files in a
way that reads like a transform bug.

deco-fresh sites have no `package.json`, so skip `bun run predev` — the
Bootstrap phase inside `deco-migrate` creates it and installs.

It also scaffolds the CI workflows (`ci`, `parity`, `perf`, `playwright`,
`react-doctor`, `lockfile-check`, `main-push-guard`), so the `workflows` phase
only VERIFIES them afterwards rather than creating them.

Then `build-green`.

## The partial path (`deco-fresh` → FastStore)

There is no transpiler for this pair. Do **not** improvise one, and do not run
`deco-migrate` at a FastStore target — it emits a TanStack/blocks scaffold and
would produce a repo that is neither stack.

What is available:

1. **The scaffold is already handled.** `repo-setup` copies
   `deco-sites/storefront-faststore`.
2. **The transforms are reusable and must not be re-derived.**
   `@decocms/blocks-cli` publishes them under `scripts/migrate/transforms/` —
   JSX, imports, Deno-isms, HTMX `on*` events, `useScript` handlers, timer
   types, dead code, `<Picture>`. These are about the SOURCE, so they apply
   whatever the target is. Two divergent copies of "Preact JSX → React JSX" is a
   bug that only appears on the migration that hits the case one copy fixed.
   Tailwind transforms do **not** apply: FastStore v4 styles with SCSS and
   `--fs-*` tokens, so that becomes a token map instead.
3. **Everything else is `porting`**, with the porter reading the source file
   under its precedence rules — which is a translation, not a redraw.

Report this honestly in the round file: the pair is partially mechanical, and the
missing transpiler is tracked in `docs/deco-migrate-boundary.md`.

## Why the transpiler lives in another repo

Short version: its scaffold half emits files that call `@decocms/blocks` and
`@decocms/tanstack` APIs, so it has to version-lock to them. Moving it here
would let those templates rot silently against a blocks release, and the symptom
would be a scaffolded repo that does not build. Full reasoning, and the
inventory of which transforms are reusable:
`docs/deco-migrate-boundary.md`.

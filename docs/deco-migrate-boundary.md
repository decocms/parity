# Where `deco-migrate` lives, and why not here

**Decision:** `deco-migrate` stays in `decocms/blocks`. parity gets a `transpile`
phase that drives it, and the second source×target pair reuses its transforms by
importing them rather than by copying them.

**Date:** 2026-09-09. **Status:** decided.

## The question

parity orchestrates the migration lifecycle, and `deco-migrate` is the one
mechanical transpiler that exists (deco on Fresh → TanStack). It sits in another
repo, which the orchestrator invokes as a shell command in the `migrate-script`
phase. Should it move here, so the migration tooling is in one place?

## What `deco-migrate` actually is

Measured on `decocms/blocks@main`, 2026-09-09: 103 files,
**17.8k LOC excluding tests** (24.7k with them), under
`packages/blocks-cli/scripts/migrate/`. Runtime dependencies are `node:fs`,
`node:path`, `node:os`, `node:child_process` and `ts-morph` — the
`@decocms/*` and `@tanstack/*` imports in the tree are inside emitted template
strings, not imports of the migrate code. So it is technically portable.

It is two halves with different gravity:

| Half | What | Varies with |
| --- | --- | --- |
| `transforms/` — 15 modules, ~4.5k LOC with tests | Preact→React JSX, signal rewrites, import rewriting, Deno-isms, HTMX `on*` events, Tailwind v3→v4 + DaisyUI renames, raw CSS, `<Picture>` API, `useScript` handlers, timer types, dead code, `ctx` compat, oklch colors, section conventions | the **source** |
| `templates/` + `phase-scaffold` — the bulk | emits `setup.ts`, `vite-config.ts`, `server-entry.ts`, `routes.ts`, `sdk-gen.ts`, commerce loaders, CI workflows | the **target framework** |

## Why it stays

**The scaffold half must version-lock to the framework it emits.** Those
templates generate files that call `@decocms/blocks`, `@decocms/tanstack` and
`@decocms/start` APIs. When one of those APIs changes, the template changes with
it — in the same repo, in the same PR, against the same test suite. Move it here
and that stops being one change: blocks ships a release, parity's templates rot
silently, and the failure surfaces as a migration that scaffolds a repo which
does not build. Nobody notices in between, because parity has no reason to run a
TanStack build in CI.

**The reusable half does not need to move, because it is already importable.**
`@decocms/blocks-cli` is published (7.64.3), and its package has no `files`
field, so the tarball ships all 103 `scripts/migrate/**` files — transforms
included, as TS source. A second pair can import them.

**Copying the transforms would be the worst of the three options.** Two
divergent implementations of "Preact JSX → React JSX" is a bug that only shows
up on the migration that happens to hit the case one copy fixed.

## What parity owns instead

- **The lifecycle.** Which phase runs when, what the gates are, what the plan
  records. Already here.
- **Source reading.** `src/migrate/sources/` plus `source-project.ts`: the
  inventory, the `Props` blocks, the import graph, the token files, the CMS page
  compositions. This is the input every transpiler needs and it is
  target-independent.
- **The oracle.** `parity section --box-tree`, `parity states`, `parity bench` —
  whether the translation held. A transpiler cannot grade itself.
- **The `transpile` phase**, which picks the path per source×target pair and
  says plainly when there is no mechanical path for one.

## The second pair: deco/Fresh → FastStore

No transpiler exists. When it is built, the split above says where each piece
goes:

- **Transforms:** import from `@decocms/blocks-cli`. Of the 15 modules, these
  apply unchanged because they are about the SOURCE, not the target — `jsx`,
  `imports` (with a different target map), `deno-isms`, `htmx-on-events`,
  `use-script-handlers`, `timer-types`, `dead-code`, `picture`, `css`,
  `tailwind` + `tailwind-renames` (only if the target is Tailwind — FastStore v4
  is SCSS with `--fs-*` tokens, so for that target these are replaced by a token
  map, not reused).
- **Scaffold:** already handled. `repo-setup` copies
  `deco-sites/storefront-faststore`, which is where FastStore's version-locking
  lives — the same argument as above, pointed at a different framework.
- **Schema:** the source `Props` interface → the target's CMS schema. parity's
  own, because `source-project.json` is where the `Props` block comes from.

## The one ask on `blocks`

Add the transforms to `packages/blocks-cli/package.json`'s `exports`:

```json
"./migrate/transforms/*": "./scripts/migrate/transforms/*.ts"
```

They ship today, so an importer works either way; a declared subpath just makes
it a supported surface instead of a deep path into an unexported directory that
a future `files` field would break without warning. Not blocking.

## What would change this decision

If FastStore, TanStack and a third target all ended up needing the same scaffold
emitter, the emitter would stop being framework-specific and the version-locking
argument would dissolve. That is not the situation: the two targets share
approximately nothing at the scaffold level.

---
name: source-deco-fresh
description: Source-side playbook for Deco on Fresh/Deno storefronts. Load when porting FROM deco-fresh to any target. Covers what to expect in the repo and what the deco-migrate script handles automatically.
---

# Source: Deco on Fresh/Deno

## What the code looks like

- **Sections** in `sections/*.tsx` — each is a Preact component + exported `Props`
  interface (the CMS schema). The component IS the section — no separate schema file.
- **Islands** in `islands/` — client-interactive pieces. These need to be React
  components on TanStack, or inlined as client-only if they're small.
- **Loaders** in `loaders/` — server-data functions. Become TanStack route loaders
  or `@decocms/apps` loaders.
- **`deno.json`** has the import map. Every `https://` or `jsr:` import is Deno-only.
- **`fresh.gen.ts`** and `manifest.gen.ts` are GENERATED — never edit them.

## What `deco-migrate` handles automatically

The `@decocms/blocks-cli deco-migrate` script handles:
- Package.json rewrite (Deno → Node, @decocms/*)
- JSX transform (Preact → React)
- Signal rewrites (@preact/signals → @tanstack/store)
- Island elimination (move to React components)
- Import URL rewriting

## What it does NOT handle (manual work)

- **HTMX/useSection partials** → must be rewritten as React components with
  state, or TanStack route transitions.
- **`useDevice` SSR/CSR split** — the Preact version is a signal; the TanStack
  version is `import { useDevice } from "@decocms/start/sdk/device"`.
- **`invoke` calls** — Fresh used a Preact proxy; TanStack uses generated `invoke.gen.ts`.
- **Commerce hooks** — `useCart`, `useUser`: import from `@decocms/apps-vtex/hooks`.

## Moving one CMS page

Never write a throwaway script to move a page's content. `parity deco port-page <block> --into <target>`
(`--source <v7 repo>` when `<block>` is a saved block's name) does the mechanical part, deterministically:
unwraps `Lazy` / `SingleDeferred` / `Deferred`, applies the legacy `__resolveType` renames, rejoins strings
spread into numeric keys, copies the saved blocks the page references under the same name, and removes
what `deco check` calls `unknown field`. Run `deco schema` in the target first. Its report is the
hand-off: every `ids: [null]` (decide, or `--drop-null-ids` / `--keep-null-ids`), a `date` matcher
(v8 has no such block), a wrapper it could not unwrap, a conflict with a file the target already has.
Exit 0 means written and checked clean; anything else is a decision, never a pass.

## References (load only what you need)

Load via explicit path — do not load all at once:
- `skills/knowledge/tanstack/hydration-fixes.md` — hydration mismatches
- `skills/knowledge/tanstack/navigation.md` — useNavigate, Link, SPA nav
- `skills/knowledge/tanstack/react-hooks-patterns.md` — signals → React state
- `skills/knowledge/tanstack/jsx-migration.md` — Preact → React JSX patterns

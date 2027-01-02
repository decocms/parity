---
name: target-faststore-deco-file
description: Target playbook for FastStore on Next.js with Deco decofiles — Next.js App Router on @faststore/api/sdk/ui (no @faststore/cli/core), content authored as decofiles. Load when porting TO faststore-deco-file from any source, or when a VTEX target's client wants the Deco CMS as their content source instead of the VTEX Headless CMS.
---

# Target: FastStore on Next.js + Deco decofiles

Source of truth: `CLAUDE.md` in the target repo (ALWAYS read it first if
present — it overrides everything here). This skill fills the gap when absent.

## Two FastStore targets exist by design — pick one at discovery, not mid-migration

`faststore-v4` (`skills/target-faststore-v4/SKILL.md`) and `faststore-deco-file`
(this skill) are **not** a legacy/current pair or competing defaults. Which
one a client gets is a decision made once, at discovery, based on who owns
content:

| | `faststore-v4` | `faststore-deco-file` (this skill) |
|---|---|---|
| Build tool | `@faststore/cli` (`.faststore/` merge layer) | Plain Next.js — no CLI/core |
| Content source | VTEX Headless CMS (`cms/faststore/*.jsonc`) | Deco CMS/Studio (`.deco/blocks/*.json`) |
| Styling | SCSS, `--fs-*` tokens | Tailwind v4 utilities, no SCSS |
| Rendering | `core` fetches CMS content by documentId at runtime — **needs the client's VTEX account to render** | Renders standalone; VTEX/Synerise are data sources, not the CMS |
| Pick when | Client wants the VTEX-native CMS/WebOps editing flow | Client wants Deco Studio as the editing surface (this is Deco's core product) |

If a migration was scaffolded on one and the client later wants the other,
that is a **new migration project**, not a "flip" — the CMS content-authoring
model is a different repo shape, not a config flag. See the ADR in
`decocms/context` for the standing decision record; don't let this get
re-litigated per-migration.

> **One id: `faststore-deco-file`.** The CLI (`--target`), the intake, the
> hub's `target.platform` and the triager's `platform` all use it.
> `faststore-next` is its deprecated spelling, kept resolving so a run that
> recorded it still resumes; a new run records `faststore-deco-file`.

## The package that makes this target work

**`@decocms/nextjs`** — "Deco framework binding for Next.js App Router", in
`decocms/blocks` at `packages/nextjs`. This is what makes decofiles render
under Next; without it you have FastStore on Next.js and no Deco CMS, which
is the other target.

Four surfaces, composed: `/config` (`withDeco(nextConfig)` — the rewrites and
`transpilePackages` the admin protocol needs), `/routeHandlers`
(`createDecoRouteHandlers` — one catch-all for decofile read/reload, meta
schema, invoke, live previews), the root export (`createDecoPreviewPage` —
RSC live previews, including `"use client"` sections), and `/setup`
(`createNextSetup` — the Next analogue of `createSiteSetup` +
`createAdminSetup` + `import.meta.glob`).

Its README in `decocms/blocks` is the wiring recipe and is meant to be copied
verbatim, not paraphrased — read it there rather than trusting a summary
here, which is how the two drift.

It is the Next.js sibling of `@decocms/tanstack`, which is the equivalent for
the `tanstack-deco` target. Same idea, different framework — if you know one,
you can read the other.

## Bootstrapping

Scaffolding the repo and seeding its CMS content is a procedure, not a
decision — it lives in [`references/bootstrapping.md`](./references/bootstrapping.md).
Read it before creating the target repo.

## The porting checklist for EVERY section (this target's equivalent of the 3-point invariant)

Unlike `faststore-v4`'s CMS-schema-file model, a Deco CMS section in the
template needs, all of them, or the CMS silently drops it:

1. **The component** in `src/components/sections/<Name>.tsx`, flat as the
   template's own (`Hero.tsx`), with an exported, typed `<Name>Props` — that
   type IS the CMS schema (no separate `.jsonc` to hand-write).
2. **Its block** in `.deco/index.ts`:
   `"site/sections/<Name>.tsx": section<<Name>Props>("site/sections/<Name>.tsx")`.
   That key is what a decofile's `__resolveType` names.
3. **Its view** in `src/sdk/deco/sections.ts` (`SECTIONS`), under the same key.
4. **`yarn generate`** (the template's package manager; it regenerates
   `.deco/schema.gen.json`, which is committed, and `.deco/blocks.gen.ts`,
   which is not). Does not watch: rerun and restart dev after a new section or
   a changed `Props`.

**Editability gate — check this for every ported section, it's what
`parity`'s visual/functional checks structurally cannot see:** does the
section actually read from its decofile, or did the port hardcode the
captured content into JSX? A section with trivial/empty `Props` or literal
strings > ~25 chars in the component body is a section a merchant can't
edit in Studio — visually identical to prod, but a CMS regression. Check
each `site/sections/<Name>.tsx` key of `.deco/index.ts` maps 1:1 to a real
component with real `Props`, not a static re-skin of the capture.

## Hard rules (carried from a production record — see the template's CLAUDE.md for the full, load-bearing versions)

- **Rendering golden rule: CMS data renders SSR; product/search data renders
  CSR.** Product cells never appear in server HTML when Synerise search is in
  use (its requests are shopper-`clientUUID`-dependent and browser-only).
  This is an architecture decision made once, up front — a site that starts
  SSR-ing product data and adds Synerise later needs its rendering split
  reworked, not patched. Decide this before porting the first section, not
  after `parity` flags SSR/CSR deltas as false-positive regressions.
- **No SCSS.** Tailwind v4 utilities only, tokens as concrete values in
  `src/styles/tailwind.css` — do not reintroduce a `--fs-*` bridge (that's
  the other target's model).
- **`discovery.config.js` is public** (client-bundled) — never put secrets
  there. Real secrets go in `.env.local` (gitignored) / the deploy
  platform's env UI.
- **WebOps deploy accommodations are load-bearing, not cleanup targets**:
  build-time tooling (`tsx`, `@decocms/blocks-cli`, `@graphql-codegen/cli`,
  `prettier`, `@types/react`) sits in `dependencies`, not `devDependencies`,
  because WebOps production installs skip devDependencies — moving them
  "for hygiene" breaks the deploy silently (build succeeds locally, fails on
  WebOps). Branch names must not contain a second `/` (WebOps naming
  constraint) — dashes only past the first segment.
- Never edit `node_modules` or generated files (`@generated/`, `.deco/*.gen.*`).

## Gates (run before signaling done)

```bash
yarn generate      # schema + content: .deco/schema.gen.json, .deco/blocks.gen.ts
yarn typecheck     # next typegen && tsc --noEmit
yarn check:deco    # schema current + every decofile valid
yarn build         # generate, then next build --webpack
```

The template's scripts are the gates: read `package.json` of the target, a
migration may add `jest`/`knip` later. A migration repo has no CI/CD and no
`.github/` workflows (the template's `CLAUDE.md`).

## CLI commands

```bash
yarn dev                # generate, then next dev on localhost:3000
yarn build              # prod build
yarn generate           # after adding/changing a section — restart dev after
yarn deco <args>        # the deco CLI; never a bare `deco`
```

## Deploy

WebOps builds this repo directly from `discovery.config.js` + `package.json`
scripts — there is no Cloudflare Workers Builds app and no deploy workflow
to create (that rule is `tanstack-deco`-specific). Do not add a `deploy.yml`.
Staging validation happens on the WebOps-provisioned preview domain before
DNS cutover; use the `proxy.ts` gradual-cutover pattern (see
[`references/bootstrapping.md`](./references/bootstrapping.md)) for a
route-by-route rollout instead of an all-or-nothing switch.

## The bench harness route

`/__parity/bench` lets `parity bench` mount a single component in isolation and
compare it without the page as a confounder. The hub adds it once, on the batch's
branch, before the first port (porting's bench step), and tells each porter its
file as `bench_route`: a porter uses it and never writes it, or parallel ports
conflict there. A repository that already has it is left alone. Contract, guard
and a reference implementation for this target:
`skills/knowledge/parity/bench-harness.md`.

## Knowledge references — load by explicit path, when the phase needs them

| Path | When |
|---|---|
| `skills/knowledge/faststore/rendering-split.md` | Porting a page/route; a listing page that hangs on first byte; an SSR/CSR delta you need to classify |
| `skills/knowledge/faststore/bundle-and-sections.md` | Registering a ported section; a route's initial JS too large |
| `skills/knowledge/faststore/graphql-extensions.md` | Adding an API field; codegen errors pointing at files you did not touch |
| `skills/knowledge/faststore/seo-metadata.md` | `generateMetadata`, a double-branded `<title>`, JSON-LD, sitemap/robots |
| `skills/knowledge/analytics/gtm-porting.md` | Carrying the tag container and the cookie banner across |
| `skills/knowledge/cms/props.md` | Writing the `Props` a merchant will edit |
| `skills/knowledge/security/cms-html.md` | A section rendering CMS-authored HTML |

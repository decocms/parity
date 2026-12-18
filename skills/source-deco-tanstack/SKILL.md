---
name: source-deco-tanstack
description: Source-side playbook for a Deco storefront already on TanStack Start (@decocms/blocks 7 or 8). Load when porting FROM deco TanStack to any target (FastStore, Next, another commerce), or reading a v7/v8 site to inventory it. Says where sections, loaders, invoke, content and cache live in each major.
---

# Source: deco on TanStack Start (v7 and v8)

Detect the major first: `package.json` with `@decocms/blocks` `^7` (and `@decocms/tanstack`,
`@decocms/blocks-admin`, `@decocms/apps-*` v7) is **v7**; `@decocms/blocks` `^8` with
`.deco/index.ts` and `"blocksMajor": 8` in `.deco/schema.gen.json` is **v8**. Use the CLI's
`source.frameworkMajor` when the capture recorded it. Component names, props and saved
content are the same in both: the **seams** move.

The truth is the code on disk. A section's `Props` type is its editor form; its JSX and class
strings are what the target ports. The framework wiring below is what you do **not** port.

## Where things live

| Concern | v7 (packages hold the framework) | v8 (site code holds it) |
|---|---|---|
| Section registry | `.deco/sections.gen.ts` / `manifest.gen.ts` (generated), `src/setup.ts` `registerSectionLoaders` | `.deco/index.ts` block map (each block under its v7 name, `site/sections/....tsx`) and `src/views.ts` name → module |
| Section source | `src/sections/**` | `src/sections/**` (unchanged) |
| Loaders | `src/loaders/**`, app loaders from `@decocms/apps-*` | `src/loaders/**`; app loaders **vendored** into `src/vendor/**` or calls over `src/clients/<app>.ts` |
| Invoke (browser → server) | `/deco/invoke` endpoint, `invoke.gen.ts`, `invoke.a.b(props)` | one `createServerFn` per key in `src/server/*.functions.ts`; cart/user/wishlist are site flows |
| Page rendering | `cmsRouteConfig` in `routes/$.tsx`, `@decocms/tanstack` | `src/cms.ts` (`createCMS`), `src/open-page.server.ts`, `src/page.functions.ts`, `routes/$.tsx` |
| Saved content | `.deco/blocks/*.json` (or `/.decofile`) | `.deco/blocks/*.json`, or Studio's hosted CMS |
| Editor schema | `meta.gen.json` | `.deco/schema.gen.json` (`blocksMajor: 8`) |
| Async rendering | `Lazy` / `Deferred` / `SingleDeferred` wrappers in content | **none**: everything renders in the first SSR HTML |
| Worker and edge cache | `createDecoWorkerEntry` in the package | the site's own `worker-entry` (page cache, purge, cache segment `buildSegment`) |
| Images | `Image` from the package | `src/imageUrl.ts` (platform `/image` URL builder) |
| Device | `ctx.device` in loaders, `useDevice` | `requestDevice` in `open-page.server.ts`, or CSS |
| Redirects, settings | `redirect` blocks, `.deco/blocks` settings | folded into `.deco/blocks` and `CMS.json` |

## What to read, in order

1. `.deco/blocks/*.json` — the pages and what each section's props actually are (the content
   is the specification of what is on screen).
2. the section file the plan row names, and the files it imports.
3. the page's loader chain: v7 `src/loaders/**` + the app loader it calls; v8 the vendored copy.
4. the cart/checkout code: v7 `useCart` from `@decocms/apps-vtex` and `invoke.vtex.actions.*`; v8
   the site's server functions and `src/clients/vtex.ts`. VTEX specifics (sales channel, cookies,
   `regionId` from `vtex_segment`) are in `skills/target-tanstack-deco/SKILL.md`.
5. the worker entry: cache profiles and cache keys are **behaviour** to keep, not code to copy.

## Porting to another target

- Port the section's markup, classes and props. Do not carry `ctx`, `RequestContext`, `invoke`,
  `useCart` or the worker with it: express the behaviour in the target's own mechanism.
- A `Lazy`-wrapped section (v7) is deferred in the source but an ordinary section in the
  content; port it as a section and decide deferral by the target's rules.
- Moving a page's saved content is `parity deco port-page <block> --into <target>`, not a script of
  your own: it unwraps the async wrappers and prunes what `deco check` rejects, and lists what needs
  a decision (see `skills/source-deco-fresh/SKILL.md`, "Moving one CMS page").
- Saved type names (`site/sections/X.tsx`, aliases) are what the content stores. If the target
  reads that content, never rename them.
- Per-visitor data (cart, user, wishlist, regional price) is private in both majors; keep it out
  of any cache the target adds.

# Lazy sections, entry-bundle leaks, payload and edge cache — field notes

Locally written. The canonical files for these topics
(`skills/knowledge/perf/*.md`, `skills/knowledge/known-issues/references/*.md`)
are vendorized from `decocms/migrations` and are not edited here; these notes
add what a FastStore v4 → TanStack/Nuvemshop migration measured on top of
them. Read the canonical file first, then this section.

## 1. What a `Rendering/Lazy` section costs

Complements `skills/knowledge/known-issues/references/async-ssr-hydration.md`.

- **A Lazy section resolves once per page PATH and is cached.** It never
  re-resolves on a query change, so on a PDP a `?variant=` switch keeps showing
  the first variant's data. Anything that reads the variant (ProductDetails,
  price, buy box) must be eager.
- **A Lazy section that renders `null`** (an SEO-only section such as a PLP SEO
  block) still shows its skeleton first — ~62 px — then collapses: CLS on every
  PLP. Make it eager, or give it no fallback.
- **`content-visibility: auto` on Lazy wrappers should be opt-in**, per section
  whose placeholder height is known — not a default for every Lazy section.

## 2. `sections.gen.ts` pulls every `LoadingFallback` into the entry chunk

Complements `skills/knowledge/perf/head-priority-and-hydration.md` (the eager
bundle). The generated `sections.gen.ts` statically imports `LoadingFallback`
from every async section module — which drags each whole section module into
the entry chunk, defeating the async split. Measured: `vendor-router` 491 →
381 KB after the fix.

Fix until the generator changes (decocms/blocks#661): move each fallback to its
own file under `src/fallbacks/` and re-export it from the section, so the static
import only reaches the fallback.

## 3. Client-bundle leaks from `@decocms/*`

Check the client build for each of these; all were present at once:

- Importing from the `cms` barrel brings the server resolver into the client.
  Use `@decocms/blocks/cms/client` in client code.
- Neither `@decocms` package declares `sideEffects: false`, so the bundler
  cannot drop unused re-exports.
- Admin route handlers ship to the client unless they live behind a server-only
  module.
- `DraftPreviewBadge` carries a ~21 KB base64 image into every page.
- One `setup.ts` imported by both sides: split it into `setup.ts` (shared) and
  `setup.server.ts` (resolvers, loaders, secrets).

Analytics view triggers that never fire are a separate bug —
`skills/knowledge/analytics/gtm-porting.md`.

## 4. Payload trim — a worked example

Complements `skills/knowledge/perf/payload-trim.md`. The SSR state carried:

- the full listing TWICE — once for the SEO JSON-LD section, once for
  SearchResult;
- on every variant, the whole product graph again.

Carrying the listing once (JSON-LD built from the same trimmed data) and
stripping the repeated product graph from each variant took PLP HTML from
4.0 → 0.45 MB and the bot-variant PDP shelves from 9.26 → 0.70 MB.

## 5. Edge cache facts that change how you validate

Complements `skills/knowledge/perf/edge-caching.md`.

- **The Workers Cache API does nothing on `*.workers.dev`**, and preview
  deployments do not cache. Caching can only be validated after merge, on the
  custom domain — a green preview says nothing about it.
- **The cache is per colo.** PageSpeed Insights runs from US colos, which a
  Brazilian store's traffic rarely warms, so PSI almost always measures a MISS.
  A `region` segment in the cache key multiplies the cold keys again.
- **SWR serves `X-Cache: STALE-HIT`** while it revalidates — a hit, not a miss.
- **Warm from navigation, not a hand-written list:** read the URLs a warmup
  workflow hits from the site's `Header.json` (the menu block), so the menu and
  the warmup cannot drift apart.
- PSI also receives the bot variant on current `@decocms/blocks` — see the
  `Chrome-Lighthouse` note in `skills/knowledge/analytics/gtm-porting.md`.

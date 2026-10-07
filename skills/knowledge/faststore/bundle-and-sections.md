# FastStore Next — section shims and what enters the client bundle

Load when registering a ported section on FastStore Next, when a route's initial
JS is too large, or when a Lighthouse `unused-javascript` opportunity points at
the app's own chunks.

## The section shim is a performance decision, not boilerplate

`src/sections/<Name>.tsx` is not imported by app code. It exists so the schema
step (`@decocms/blocks-cli`, ts-morph) can find the block key — the file's
**path** — and extract the `Props` type. It has three forms, and picking the
wrong one costs real performance without breaking the build.

**1. `sync`** — static bundle, loaded on first render. Above-the-fold or
hydration-critical:

```tsx
export { default } from 'src/components/sections/HeroSlideshow'
export const sync = true
```

**2. `sync + layout`** — same, plus sections that render on **every** page
(Header, Footer). The runtime reuses the resolved block between navigations
instead of re-resolving per render:

```tsx
export { default } from 'src/components/sections/Footer'
export const sync = true
export const layout = true
```

**3. Lazy (type-only re-export)** — no `sync`; the section's JS becomes an async
chunk fetched only where it renders. Below-the-fold or heavy (shelves, big
carousels, campaign pages):

```tsx
// Type-only re-export (erased at runtime) so the schema step still walks
// through to the real component's Props.
export type { default as _SchemaProps } from 'src/components/sections/TabbedProductShelf'

// The runtime default is the next/dynamic wrapper.
export { TabbedProductShelf as default } from 'src/components/templates/LazySections'
```

A heavy below-fold section marked `sync` fattens every route's initial bundle; a
critical section marked lazy can produce layout shift on first paint.

## `next/dynamic` MUST be declared inside a `'use client'` module

This is the single highest-leverage bundle rule on this target, and it is
counter-intuitive enough that ports get it wrong by default.

Every client component reachable from a route's **server** graph — including
through a dynamic `import()` in a generated section-registry map — becomes an RSC
client-reference **entry**, and entry modules get packed into the shared initial
chunks that every page script-tags. That is how 872 KB (parsed) of a 3D library
plus an animation library ended up in Home, PDP, PLP and login's initial JS.

`next/dynamic` declared **inside** a `'use client'` module behaves differently:
the import target is not a client-reference entry, it is an ordinary async chunk
of the client compilation, tracked in the react-loadable manifest and fetched
only when the wrapper renders. SSR still works (`ssr: true` is the default), so
campaign pages keep their server-rendered first paint.

So: one `'use client'` module holds every lazy section wrapper, the shims
re-export those wrappers, and the CMS registry resolves a section key to the tiny
wrapper instead of the huge component.

Verify with the bundle analyzer, and attribute before refactoring — decode the
chunk's `.js.map` **`mappings`**, never `sourcesContent` (the latter measures the
original file and overstates a package by up to 5×).

## Server Components are a TBT lever

A section with no hooks, no state and no handlers should have **no**
`'use client'`. A footer that renders on every page and stays a Server Component
drops its whole subtree from client hydration — its interactive leaf children
still hydrate on their own. Measured as a real TBT win under CPU throttling.

When porting, the default is server; `'use client'` is a decision that needs a
reason (a hook, an event handler, a browser API).

## The gate ladder

Four gates, each with a different release signal. Using the wrong one is why an
obvious fix measures worse:

| Gate | Releases on | For |
|---|---|---|
| near-viewport | `IntersectionObserver`, ~400 px margin | below-the-fold sections |
| after-LCP | first `largest-contentful-paint` entry + 2 rAF, or a ~2.5 s fallback | images and work that must not compete with the hero paint |
| first engagement | pointerdown / pointermove / touchstart / keydown / scroll, or a long fallback | analytics and tags nobody is waiting for |
| idle prefetch | `load` **and** `requestIdleCallback({ timeout })` | a chunk the *next* interaction will need |

Three constraints that are load-bearing:

- The near-viewport gate is the **wrong tool** for "keep this out of the pre-LCP
  window". Tightening its margin below the browser's own threshold makes a
  shopper on a slow connection wait longer. Move the trigger later in the page's
  lifecycle instead. Measured: an after-LCP gate cut images loaded before the
  observed LCP from ~280 KB to 106 KB.
- Gate state must start **false on the server and on the client alike**. Seeding
  it from `typeof IntersectionObserver` is a guaranteed hydration mismatch, and
  React then re-creates every server-only node in that subtree — including inert
  `<script>` tags.
- **Release crawlers synchronously.** A gated shelf that never opens for an
  indexer means every product link in it is absent from the DOM the crawler
  reads.

For idle prefetch: pass the **same import expression** the `dynamic()` call uses,
webpack magic comment included. Webpack keys chunks by name, so a bare `import()`
emits two chunks holding the same module and prefetches the one nothing asks for.
It is also only useful for components not yet mounted — prefetching an
already-mounted-but-hidden overlay was measured to fetch nothing.

## Images, fonts and the build config

- The image config pins `deviceSizes`, `imageSizes` and `qualities`, plus a
  platform thumbor loader; an image `quality` outside the allowlist is a build
  error. Tune the ladder by measurement — adding a 1440 rung turned a 1440-wide
  laptop's 1920 fetch into a 1.07× fetch with no quality change.
- **One eager image per co-equal LCP candidate row.** A hero slide 0 and a PDP
  gallery image 0 are each a single eager image; a 3-column PLP grid's first row
  has three co-equal candidates, so `index < 3` is correct there. Keep new grids
  to "exactly the first visual row" rather than letting it creep.
- Fonts: `preload: false` + `font-display: optional` on every self-hosted face. A
  font that finishes before first paint is charged into the simulated LCP for the
  hero heading, and `optional` means the first-ever view paints the fallback and
  never swaps mid-view. Do not "fix" this by preloading.
- Do not deprive the build of tooling it needs: on the WebOps deploy path,
  build-time packages live in `dependencies`, not `devDependencies`, because
  production installs skip devDependencies. Moving them "for hygiene" breaks the
  deploy silently — the build succeeds locally and fails on WebOps.

## Tailwind preflight

Preflight is disabled (split-import form) on this line of repos, and
`@layer base` zeroes heading and paragraph **margin and padding** but not
`font-size` or `font-weight`. A bare `<h1>` still inherits the UA bold and 2em
size — never swap a `<p>` to an `<h1>` "for SEO" expecting zero visual change.
Use a visually-hidden heading instead.

## CI gates worth porting with the code

```js
'resource-summary:script:size':  ['error', { maxNumericValue: 220 * 1024 }],
'resource-summary:script:count': ['warn',  { maxNumericValue: 20 }],
'categories:best-practices':     ['error', { minScore: 0.9 }],
```

Shipping this advisory first is the right call — one repo landed the gate
non-blocking because the live value (39 scripts) was above the budget (20), then
tightened it. `knip` as a merge gate is what keeps a migration's dead template
code from accumulating.

## Related

`skills/knowledge/faststore/rendering-split.md`,
`agents/perf-optimizer.md` (the transform catalog),
`skills/knowledge/perf/head-priority-and-hydration.md` (when LCP will not move
despite correct markup priority).

---
name: source-faststore-v4
description: Source-side playbook for a FastStore v4 (Next.js on VTEX) production storefront. Load when porting FROM faststore-v4 to any target — including when the only thing you have is the live site. Covers how to recognise it, and the behaviours (local-first cart, client-side navigation, Intelligent Search redirects, legacy URLs, browser defaults) that a port silently drops.
---

# Source: FastStore v4 (Next.js on VTEX)

Measured on a FastStore v4 → TanStack/Nuvemshop migration (usereserva.com).
Every item below is a behaviour of the RUNNING store that its source tree does
not state outright, so it is read from prod, not from the repo.

## When to load

- The live fingerprint (`scout` → `fingerprint-live`) says `faststore`, or the
  HTML shows the corroborating set below. Load it even when no source repo was
  found: the store's behaviour is still FastStore's, and `live-only` only means
  the code is not on disk.
- A FastStore v4 repo on disk is the SOURCE when prod is that repo's site.
  `scout detect-source` reports it as `faststore-v4` with `isTarget: true`,
  because the same stack is also an output target — check prod's host before
  treating it as the candidate.

## Recognising it

All of these together, not one alone:

- `<div id="__next">` and `/_next/static/` chunks — Next.js.
- `data-fs-*` attributes throughout the DOM (`data-fs-product-card`,
  `data-fs-navbar`, …) — FastStore UI. `classifyLiveStack` keys on this.
- `/_next/data/<buildId>/…json` requests on navigation — pages router data.
- GraphQL calls to the store's `/api/graphql` with VTEX Intelligent Search
  operations (`ClientProductGalleryQuery`, `ClientProductsQuery`) and
  `ValidateCartMutation`.
- `vtexassets.com` image hosts — the commerce backend is VTEX.

Record it as `state.source.liveKind: "faststore"` (see `phases/discovery.md`).
The CLI has no `faststore-v4` SOURCE kind, so with no repo the plan's
`source.kind` stays `live-only` and `stack.frontend` carries `faststore` — never
pass `--source-kind faststore-v4` to `parity migrate` (it is rejected).

## What to expect — behaviours to reproduce

### 1. Cart is local-first

- The cart lives in IndexedDB (`keyval-store` / `keyval`, key `fs::cart`), not
  in a server orderForm the page reads on load.
- `ValidateCartMutation` sends the WHOLE local cart on every validation: page
  load, quantity change, removal. Subtotals come back from the server.
- A failed add stays in the badge and the bag after a reload, and is re-sent
  with the next successful add. A permanent rejection clamps or drops the line.
- Add-to-cart feedback is optimistic; there is no error UI.

Whether to replicate the optimistic behaviour is an owner decision — record it,
with a date, in the migration state.

### 2. Navigation is client-side everywhere

- Logo, drawer rows, "view all" links all navigate client-side. Next `Link`
  prefetches `/_next/data` for links as they become visible.
- A link inside a drawer closes the drawer at click time, before the route
  changes — not after the new page renders.
- An authored `#` href resolves against the current path AND query
  (`/x?a=b#`) and is a same-page no-op. TanStack `Link` drops an empty hash, so
  a literal port navigates instead.

### 3. Search redirects come from Intelligent Search

- They are not in a redirects block. `ClientProductGalleryQuery` returns
  `data.redirect.url` and the client redirects AFTER a 200 HTML response.
- Matching is exact-term, case-insensitive, accent-sensitive.
- Non-redirect terms get
  `fuzzy=0&operator=and&facets=fuzzy,operator&sort=score_desc&page=0`.
- There is no list to export: inventory the redirects by probing terms
  (menu labels, category names, brand names) against prod.

### 4. Hover CSS that matches nothing

Prod CSS gated behind `@media (hover:hover)` is often FastStore's default CSS
matching 0 elements (`[data-fs-product-card]`, `[data-fs-toggle]` on a theme
that does not use them). Check the selector against the live DOM before treating
a rule as behaviour. The theme's own CSS uses plain `:hover`, so hover sticks
after a tap on touch devices — that is prod behaviour too.

### 5. Browser defaults Tailwind preflight removes

FastStore keeps UA defaults (button padding, tap highlight, iOS input sizing)
that a Tailwind target resets, which shows up as sub-pixel label offsets and
touch feedback differences. Fixes and how to measure them:
`skills/knowledge/ui/preflight-ua-defaults.md`.

### 6. VTEX legacy URLs behind FastStore

- PDP slug: `<name>-<7-digit product id>-<3-digit colour>[-<skuId>]/p`; kits are
  `kit` + 7 digits. The canonical drops the skuId.
- Unknown slugs 404 with no extra hop.
- Serve legacy shapes IN PLACE with a router rewrite. A 301 adds a hop and
  changes the canonical — a parity regression even when the page renders.

### 7. HTTP behaviour

- Trailing slash → `308`. The TanStack router hard-codes `307`, so do it at the
  worker, not in a route.
- Category paths are case-insensitive: served `200` in place, canonical
  lowercase.
- 404s carry `s-maxage=300, stale-while-revalidate`.
- `/offline` and `/sw.js` → 404 (no service worker).
- Sitemap is VTEX's layout: `brand-0`, `category-0`, `custom-apps-routes-1`,
  `custom-user-routes-N`, `product-N`; the category sitemap lists only the
  nested tree.

### 8. Analytics

GTM ecommerce shape: `{event, ecommerce: {…}}`, each preceded by an
`{ecommerce: null}` reset. `view_item_list` fires per visible row/slide, not
once per list. Measure the shape on prod before porting — see
`skills/knowledge/analytics/gtm-porting.md`.

### 9. Dead pages

Some prod pages are dead VTEX artifacts: a facet that returns 0 products and is
not linked from navigation (headless fetches return 0 too). Decide "do not
replicate" with the owner and record it, instead of porting an empty page.

## References

Load via explicit path:
- `skills/knowledge/ui/preflight-ua-defaults.md` — UA defaults vs Tailwind preflight
- `skills/knowledge/analytics/gtm-porting.md` — tag container, `dataLayer` shape
- `skills/knowledge/tanstack/search.md` — Intelligent Search on a TanStack target
- `skills/knowledge/tanstack/navigation.md` — `Link`, prefetch, SPA nav

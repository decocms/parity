# Nuvemshop as the commerce backend of a tanstack-deco target

`skills/target-tanstack-deco/SKILL.md` assumes VTEX (`@decocms/apps-vtex`). When
the target's commerce backend is Nuvemshop (Tiendanube) — typically a replatform,
where prod runs on VTEX and the new store does not — the platform's API shapes and
gaps decide half the port. Measured on a FastStore v4 → TanStack/Nuvemshop
migration; each item is a failure that shipped or nearly shipped.

## 1. Every server-side store request needs a User-Agent

The store host sits behind Cloudflare bot rules. A server-side request with no
`User-Agent` gets `403` with `cf-mitigated: challenge` — this broke login in prod.
In the transport: keep a UA the caller set, else forward the buyer's, else a
fixed fallback. The classic theme endpoint `/comprar/` IP-blocks server-side
callers outright; do not build on it.

## 2. Listing API limits

- `per_page` ≤ 200 and no facets. Totals are in the body's `pagination`, not in
  `x-total-count`.
- `/search/products` ignores `page`, has no sort, and returns `504` after >10 s at
  `per_page` ≥ 150.
- Fix for search: fetch ranked ids only (`fields=id`, ~1 s) → hydrate via
  `/products?ids=` (≤ 30 ids per call, chunks in parallel) → restore the ranked
  order.
- `/categories` paginates. A store with 335 categories that loads only the first
  200 404s the rest — page through all of them.

## 3. Never cache a partial listing window

When a page fetch fails or the time budget runs out mid-listing, serve what you
have, but with a non-2xx cache status (or `no-store`) and a `degraded` marker.
Otherwise SWR caches the partial set and totals drift across pages for a whole
TTL.

## 4. `@decocms/apps-nuvemshop` in-memory listing

- `applyListing` has no `best-selling` sorter, so a `defaultSort` silently
  overrides the API's order. Set the sort explicitly.
- Drop fully out-of-stock products BEFORE paging, or pages come out short.
- "One card per colour" means expanding products into colour cards BEFORE sort
  and filter, not after.

## 5. Handles and category paths

- Handles are unique store-wide and single-segment; a child whose handle
  collides becomes `<parent>-<handle>`.
- Resolve a full category path against the ancestor chain, never by the last
  segment alone — that rendered the wrong category.
- Category tree unavailable → empty state, not a guess.
- Raw prefixed handles (`<parent>-<handle>` typed directly) → 404, not a 301.

## 6. Catalogue model gaps

- Colour is not an image dimension: a variant has ONE `image_id`, and the CDN
  renames files to hashes. Per-colour galleries depend on a filename convention
  set at import time — agree it before importing.
- No primary category, no swatch hex, no "also bought" (best-sellers stand in).
- Shipping quote shows a placeholder until carriers are configured in the store.

## 7. Account and auth — there is no customer API

- Login posts the theme form `/account/login/`; the session is read by scraping
  `LS.customer` from `/account/`.
- POSTs need the trailing slash — without it they get a silent `302`.
- The theme form needs the numeric country id (`30` for Brazil) and rejects
  `"BR"`.
- Admin `PUT /customers` with an address `id` DUPLICATES the address. Addresses
  cannot be deleted or set as default. `password` on PUT → `422`.
- Password reset needs a reCAPTCHA bound to the store domain.
- Orders are Admin-API only. An empty list → `404 "Last page is 0"` (treat as
  empty). Dates come as `+0000` (Safari's `Date` rejects it — normalise to
  `+00:00`). `quantity` is a string. Strip `owner_note` before it reaches the
  client.

## 8. Security

The theme forms have no CSRF token and the Admin API is all-powerful, so the
account layer is where a port leaks. The rules are enforced by `agents/security.md`:

- Server functions that touch the account are POST-only — a GET server function
  is edge-cacheable and loses cookies.
- `Sec-Fetch-Site` / `Origin` guard on every account call.
- Forward only the store's `store_*` cookies upstream, never the whole header.
- Ownership check on every id; the customer id comes from the session, never
  from the client.
- `checkout-api` was seen reflecting arbitrary `Origin` in CORS — flag it, do not
  build on it.

## 9. Checkout

Two options, decide in writing:

- **Redirect to the hosted checkout.** Branding is limited to Nube SDK slots
  (`after_header`, `before_main_content`, `after_order_number`); no custom CSS or
  fonts.
- **Same-domain `/checkout/v3/*` proxy.** Open problems: egress IPs vs bot
  management, payment-gateway return URLs on the store domain, cookie
  re-scoping, absolute URLs inside the API JSON, PCI scope.

## 10. Missing features are stubs decided in writing

Record each one as an owner decision with a date: wishlist in a cookie
(customer metafields work as storage if it must persist), newsletter
cookie-backed, "Avise-me" (back-in-stock) UI-only, matching prod.

## 11. Catalogue import via the Admin API

- `/products/{id}/variants` and `/products/{id}/images` default to 30 per page.
  An importer that reads only that first page re-creates variants that already
  exist and gets `422 Variants cannot be repeated` — always page.
- ~4 requests/s rate limit.
- Sold-out colour siblings are not returned with the product; pull them
  explicitly.
- A 0/0-priced SKU borrows a sibling's price — check before import.

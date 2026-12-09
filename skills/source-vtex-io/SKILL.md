---
name: source-vtex-io
description: Source-side playbook for VTEX IO Store Framework. Load when porting FROM vtex-io to any target. Covers what to expect in the repo, how to interpret block trees, how to capture the content the merchant actually edited (not the block defaults), what to do while the old IO store and the new storefront share a domain (PDP link format), and the custom IO apps that are hidden dependencies of the target.
---

# Source: VTEX IO Store Framework

## What the code looks like

- **No per-component React source** — the store is DECLARATIVE. Blocks like
  `vtex.store-components@3.x:product-summary` are implemented by VTEX apps
  (npm packages), not in this repo.
- **`store/blocks/**/*.{json,jsonc}`** — block tree: each top-level key is a block
  id (`store.home`, `flex-layout.row#deals`). The value is `{blocks: [...], props: {...}}`.
- **`manifest.json`** — lists all VTEX app dependencies. These resolve the block
  components.
- **`styles/configs/*.json`** — CSS tokens (the VTEX equivalent of design tokens).

## Interpreting block trees for porting

| VTEX IO block | FastStore equivalent | TanStack equivalent |
|---|---|---|
| `vtex.store-header@2.x:header-layout` | `NavbarCustom` section | `Navbar` section |
| `vtex.store-footer@2.x:footer-layout` | `FooterCustom` section | `Footer` section |
| `vtex.slider-layout@0.x:slider-layout` | `HeroSwiper` | carousel component |
| `vtex.product-summary@2.x:product-summary` | `ProductCard` | `ProductCard` |
| `vtex.rich-text@0.x:rich-text` | `BannerText` section | `RichText` section |
| `vtex.search-result@3.x:search-result-layout` | `ProductGallery` | `ProductGallery` |
| `vtex.product-details@1.x:product-details` | `ProductDetailCustom` | `ProductDetail` |

## Using the live capture

The `parity capture --url <prod>` capture extracts `window.__RUNTIME__` (the
block tree with real content) from the live site — far more reliable than the
static JSON files for knowing the actual content. Prefer the bundle's
`blocks.json` + `component-map.json` over the static `store/blocks/`.

## Extracting content

The block tree is complete for **structure** and wrong for **content**. Treat it
as a map and the rendered page as the authority.

- **Read the Site Editor content with `parity cms io`** (read-only, logged into
  the IO account): `io pages` lists the routes, `io media <page>` the images per
  block, `io show <page>` the edited blocks, `io pull <page…>` writes the JSON a
  port maps onto the target's sections. It reads each block's `content` from
  `?__pickRuntime=extensions`, never `props`: `props` are the theme's
  `blocks.json` defaults (placeholder banners), `content` is what renders and
  matches `vtex.pages-graphql`. The page HTML's `__RUNTIME__` arrives with
  `extensions` empty. It gives the variant that is live now, not scheduled ones.
  Use the rendered DOM to verify, not as the source.
- **App content is not in the Site Editor.** App settings (feature flags, SKU
  lists, redirect maps, kit groups) and custom admin apps with their own editor
  (mega menu, FAQ, badges) hold the rest: `parity cms io apps ls`, then
  `io apps settings` / `io apps data <app>`, or all of it with `io apps pull`.
  Read-only; only GraphQL queries run. Settings that drive behaviour become
  config or code on the target, not CMS entries: hand them to the porter.
- **Circular carousels clone the last slide to the front.** Rotate the captured
  array back to its natural order and drop the fallback hrefs the clones carry
  (they are not real links).
- **Shelves and collections are not in the runtime.** Discover the collections
  separately and remap IO collection links (`/<id>?map=productclusterids`) to the
  target's search facet.
- **Images inside rich text (Lexical) are invisible to a media scan.** They need
  their own extraction pass over the rich-text HTML.
- **A screenshot that looks blank is usually a scroll-reveal animation**, not
  missing content: scroll through the page (or disable the animation) before
  concluding something did not render.
- **The region/market selector falls back to the first market's hard-coded
  options** when the CMS has none for the current market. Check it per market.
- **Pages that are not in the sitemap exist.** Find them by crawling the menu and
  footer links. Campaign pages are the largest payloads (over 1 MB of runtime
  each), policy pages the smallest.
- **The home template can be conditional** (event mode vs standard) and its
  definition may be unreadable without Site Editor API permission. Decide which
  template is primary before porting, and ask for the permission early.

Verify each migrated entry on three layers: the stored shape in the target CMS,
the rendered volume (text, image and link counts) against the live IO page, and
that the target's admin editor opens the entry.

## Coexistence: both storefronts live on one domain

While part of the traffic still reaches IO, anything the new storefront emits
that IO later has to resolve must use the IO format.

- **PDP link format.** FastStore builds `<linkText>-<skuId>/p`; IO resolves only
  `<linkText>/p`. Visitors routed to IO from a FastStore link got a 404, and
  ads and organic results learned the bad URLs. GA4 under-counted the loss,
  because a 404 registers no session. Fix: append the SKU only for multi-variant
  products, in every link builder (PDP selector, minicart, product card). The
  canonical tag already used the IO format. Recovery is slow: Google relearns by
  canonical recrawl, and the ads team has to repoint final URLs.
- **Rule.** Before any shared-traffic phase, diff the internal link format of
  source and target (PDP, PLP, search, account, checkout) and emit the source's.
  A catalogue that is 100% single-SKU needs no suffix at all.
- **Verify.** Click every link type on the new storefront and follow it on the
  IO side; crawl the new pages and request each internal `/p` link against IO.

## Custom IO apps are features to port

Wishlist, coupon tags, "my products" and similar features were often **custom IO
apps**, not storefront features, so a port that only reads `store/blocks` never
sees them. List the account's installed apps in discovery, before estimating.

- **Reach them through the BFF with persisted queries.** Wrap the app's private
  GraphQL, authenticate per shopper with the session cookie, and degrade
  gracefully (return an empty state on a 500; do not break the page). A 400 on
  `{__typename}` is normal for a persisted-operation-only endpoint.
- **Match the app's major version on every account and workspace** before opening
  a market. The client hard-codes the major: `@2.x` installed on one account
  while another has `@1.x` breaks mutations. Upgrade the code and the app
  together.
- **Two dependencies exposing `appSettings`** make the field ambiguous; select
  the provider with `@context(provider: "<app>")`.

## References

Load via explicit path:
- `skills/knowledge/vtex/apps-porting.md` — how VTEX app blocks map to components
- `skills/knowledge/vtex/fetch-cache.md` — SWR cache for VTEX API calls

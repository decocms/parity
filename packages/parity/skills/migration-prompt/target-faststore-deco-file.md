## Target: FastStore + decofile (`faststore-deco-file`)

Next.js App Router with `@decocms/blocks` + `@decocms/nextjs`, content
authored as decofiles in `.deco/blocks/`. This is a DIFFERENT target from
`faststore-v4` (`@faststore/cli` + the VTEX Headless CMS): it renders without
the client's VTEX account, which is why a store whose repository and VTEX IO
configuration we cannot read comes here. Don't mix their playbooks. Load
`skills/target-faststore-deco-file/SKILL.md` for the full picture; this is the
condensed version. The target repo's `CLAUDE.md` overrides both.

### Bootstrap
- Scaffolded by copying `deco-sites/faststore-next-template` (the hub's
  template step does it). It ships the shell only: the CMS wiring, a catch-all
  route, `Header`/`Footer`/`Hero`/`RichText` sections, UI atoms, i18n, robots,
  sitemap. It does NOT ship commerce (no PLP/PDP/search/cart, no GraphQL BFF):
  those are ported per migration.
- The package manager is the template's lockfile's (`yarn.lock` → yarn).
  `yarn dev` (runs `generate`, then `next dev` on port 3000) ·
  `yarn generate` (schema + content) · `yarn build` · `yarn typecheck` ·
  `yarn check:deco`. Never a bare `deco`: `yarn deco <args>`.
- `discovery.config.js` is public (client-bundled): `api.storeId` is the
  source VTEX account the detection found. No secret goes there.

### Styling — Tailwind v4, not SCSS
No `--fs-*` token contract (that's the other target). A starter `@theme`
block was generated from the extracted brand tokens and sits at
`src/styles/starter-theme.css`, imported by nothing — merge it into the
template's own `src/styles/tailwind.css` rather than adding a second token
layer. Token map used: primary/secondary/text/background colors, body/heading
fonts, one mid-scale radius, first shadow, and the four nearest-canonical
breakpoint tiers (phone/tablet/notebook/desktop).

### Brand assets
Logo/favicon downloaded to `assets/` in this snapshot; content images the
capture downloaded are under `assets/content/`. In the target they go under
`public/` and are referenced by a site-relative path.

### Where components go — this target's 3-point-invariant equivalent
Every section needs all of these or the CMS silently drops it:
1. The component in `src/components/sections/<Name>.tsx`, with a typed,
   exported `<Name>Props` — that type IS the CMS schema.
2. Its entry in `.deco/index.ts`: `"site/sections/<Name>.tsx":
   section<<Name>Props>("site/sections/<Name>.tsx")`. That key is what a
   decofile's `__resolveType` names.
3. Its view in `src/sdk/deco/sections.ts` (`SECTIONS`), under the same key.
Then `yarn generate`, and commit `.deco/schema.gen.json`. Doc comments in
`.deco/index.ts` and in `Props` become Studio form copy; code notes are line
comments.

### Content
Pages are `.deco/blocks/pages-<slug>.json` (`__resolveType: "page"`, `name`,
`path`, `seo`, `sections`); the header and the footer are their own blocks
(`Header.json`, `Footer.json`). On a run with no source repository the hub
writes the pages: never create or edit a `pages-*.json`. Unless the brief gives
`register_as`, save the section's content as a block of its own,
`.deco/blocks/<Section>.json` (`<Section>` = the section file's base name,
`__resolveType` = its key), and `.deco/blocks/<Section>-<page slug>.json` only
for a page whose content differs; the hub's content step composes each page from
these, in the plan's order. With `register_as`, that step writes the content
too, from the capture: port the section under that key, and keep its fields'
names.

### Editability gate (check every ported section)
Does it read from its decofile, or did the port hardcode the captured
content into JSX? Trivial/empty `Props` or literal strings >~25 chars in
the component body means a merchant can't edit it in Studio — visually
identical to prod, but a CMS regression `parity`'s screenshot/HTML diff
cannot see.

### Commerce — the store's public VTEX APIs, no secret
Product, listing, search and cart read the store's public endpoints with the
account name the detection found, which the template step sets as
`api.storeId` in `discovery.config.js`: the catalog search
(`/api/catalog_system/pub/products/search`, by slug, category path,
`fq=productClusterIds:<collection>` or `ft=<term>`) and the checkout
`orderForm` (`/api/checkout/pub/orderForm`) on
`<account>.vtexcommercestable.com.br`. Call them from the server (a route
handler). Nothing here asks for an app key. What needs a shopper's or the
store's credential (login, order history) is an open item, and does not stop
the journey up to the cart: link to the store's own login and account pages.

### Rendering — decide this BEFORE porting the first section
CMS data renders SSR; product/search data renders CSR when the site uses a
third-party search provider (its requests are shopper-session-dependent and
browser-only). Do not let `parity` flag the resulting SSR/CSR delta as a
regression against a source that server-rendered products.

### Deploy
No deploy workflow and no `.github/` in a migration repo. The candidate is
wherever the branch is deployed; until then the page loop measures a dev
server, and the go-live asks for a deployed URL.

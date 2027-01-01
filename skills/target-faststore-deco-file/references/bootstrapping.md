# Bootstrapping a faststore-deco-file target

Split out of `SKILL.md` to keep the index loadable; this is the procedure,
not the routing.

## Bootstrapping the target repo

Scaffold by **copying the code** from **`deco-sites/faststore-next-template`**
(the hub's template step does it: clone, copy the tree without its history,
commit on the migration branch). It is the shell only: Next.js App Router +
React + Tailwind v4, the Deco CMS wiring (`.deco/index.ts` block map,
`.deco/blocks/*.json`, `src/sdk/deco/`), a catch-all CMS route, `Header`,
`Footer`, `Hero` and `RichText` sections, UI atoms, i18n, robots, sitemap and
health probes, with yarn as its package manager. It does **not** ship commerce
(PLP/PDP/search/cart, a GraphQL BFF), a reverse proxy, search integrations or
deploy config: each is added per migration. See `TEMPLATE.md` in that repo
for its own adoption list.

The repo itself (does it exist? create it private?) is `repo-setup` step 0 in
`skills/migration-orchestrator/SKILL.md` — check before copying anything.

Do NOT start from the bare `vtex-sites/starter.store` — it has none of the
above, and re-deriving the PLP pagination/ISR mechanics or the WebOps
accommodations from scratch is exactly the work this template exists to
short-circuit (they took a production incident history to get right).

**Config the store**: recover the source VTEX account (the `*.vtexassets.com`
subdomain in `blocks.json`, or the account id from `window.__RUNTIME__` on a
live vtex-io source) and set `discovery.config.js`'s `api.storeId` — this
value is PUBLIC (client-bundled), not secret. Fill in `storeUrl`/
`checkoutUrl`/`loginUrl`/`accountUrl` from the source's real domains.

**Rendering does NOT need the client's VTEX account for CMS content** — that
is the structural difference from `faststore-v4`. Page/section content comes
from `.deco/blocks/*.json` (Deco CMS), read at build/request time by this
app's own runtime; VTEX and Synerise are commerce/search data sources, not
the CMS. A build is green with just code AND renders correctly with just
code — decofiles are what turn it into a real site (see "Bootstrapping a
site's content" below).

**Gradual cutover via `proxy.ts`** (not in the template; a migration that
needs it adds it): this target's reverse-proxy pattern lets
the new site go live on the client's domain one route at a time instead of
an all-or-nothing switch — `resolveProxyOrigin(pathname)` returns an origin
for any path not yet migrated, and the request is proxied whole to the
legacy VTEX IO origin. Start with everything proxied except the pages
actually ported; shrink the proxied set as porting completes. This is how
The first production site validated in a WebOps staging environment before cutover — reuse the
mechanism, don't design a new one per migration.

## Bootstrapping a site's content (the part the template doesn't ship)

The template ships only neutral example decofiles — content is per-site.
With no source repository, the hub's `content` step writes it from the
capture: the VTEX IO block tree `parity capture` read from
`window.__RUNTIME__` on each page (`blocks.json`, with each block's resolved
content) and the images it downloaded (`assets/content/`). Pages become
`.deco/blocks/pages-<slug>.json`, the header and footer `Header.json` and
`Footer.json`, each section keyed `site/sections/<Name>.tsx`; images land in
`public/content/`. What cannot be read from outside — scheduled or segmented
content, which products a collection id holds — is listed in
the run's open items (`parity state get content-open.json --json`) with the
page and block it was seen on, never filled in.

When the components were ported under their own names instead of those keys,
the step composes each page from what the porters saved: in the plan's order,
`.deco/blocks/<Section>-<page slug>.json`, else `<Section>.json`, else the
section alone. It only adds what a page lacks, and replaces the template's
sample page. Porters never write a `pages-*.json`.

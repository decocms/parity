# Bootstrapping a faststore-deco-file target

Split out of `SKILL.md` to keep the index loadable; this is the procedure,
not the routing.

## Bootstrapping the target repo

Scaffold by **copying the code** from **`deco-sites/faststore-next-template`**
(the generic form of a production site's platform layer — same
copy/re-init model as the other two targets). Clone it, copy the tree,
re-init git, set the new remote. It ships: `src/app/` App Router structure,
`src/sdk/gallery/` (PLP pagination + ISR, with its own boundary tests — don't
reinvent this), `src/proxy.ts` (gradual-cutover reverse-proxy pattern, see
below), `src/sdk/deco/` (CMS bootstrap), VTEX GraphQL resolvers in
`src/customizations/src/graphql/vtex/`, **native Synerise resolvers**
(`.../thirdParty/synerise*.ts` + `src/sdk/synerise/` + the CSR-only rendering
rule), observability (OTel), and the WebOps deploy accommodations (see
Hard rules). See `TEMPLATE.md` in that repo for the exact TODO list —
grep for `TODO_` after cloning.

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

**Gradual cutover via `proxy.ts`**: this target's reverse-proxy pattern lets
the new site go live on the client's domain one route at a time instead of
an all-or-nothing switch — `resolveProxyOrigin(pathname)` returns an origin
for any path not yet migrated, and the request is proxied whole to the
legacy VTEX IO origin. Start with everything proxied except the pages
actually ported; shrink the proxied set as porting completes. This is how
The first production site validated in a WebOps staging environment before cutover — reuse the
mechanism, don't design a new one per migration.

## Bootstrapping a site's content (the part the template doesn't ship)

The template ships zero decofiles on purpose — content is per-site. This is
where `parity capture`'s VTEX IO capture pays off: it already reads
`window.__RUNTIME__` on every captured page and writes `blocks.json` with
each block's **resolved content** (banner images/text/links/shelf config)
plus downloaded content images. Emit that as `.deco/blocks/*.json` shaped to
match this target's section registry (`src/sections/<Path>.tsx` — the file
path IS the Studio block key, see the 3-point-equivalent rule below), not as
`faststore-v4`'s `cms/faststore/*.jsonc` CMS schema shape.

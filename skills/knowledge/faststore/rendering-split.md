# FastStore Next — the rendering split and the App Router mechanics

Load when porting a page or route to FastStore Next, when deciding what renders
on the server, or when `parity` reports an SSR/CSR delta on a FastStore target
and you need to know whether it is a defect or the architecture.

## The golden rule

**CMS data renders SSR. Product and search data render CSR. No exceptions.**

Where a personalised search vendor is in use (Synerise on the Fila/New
Balance/Umbro line), its requests are keyed to the shopper's `clientUUID` and
are browser-only, so product cells **never** appear in server HTML. SSR carries
CMS sections, metadata, JSON-LD and gallery chrome. Curated platform collections
also fetch client-side.

This is decided **once, before the first section is ported**. A site that starts
SSR-ing product data and adds personalised search later needs its rendering split
reworked, not patched.

Consequence for `parity`: on such a target, a product-cell delta between prod's
SSR HTML and cand's is expected. Confirm the split from the repo before filing
one as a regression — and conversely, the **SSR / no-JS check** (issue #244) is
still meaningful: the page must return real CMS HTML without JS, just not
product cells.

## The trap that hangs the response stream

A suspense-enabled data query that is **enabled** during a server render suspends
a boundary nothing on the server can resolve. The request stream hangs — no
error, no timeout in dev, just a page that never finishes.

So a gallery/shelf page's `enabled` flag must start `false` **even for the page
the shopper landed on**. The fetch gate is a null query key; only the cells ask
for suspense, while the wrapper reads the same key without it so it can still own
the error/retry branch.

If a ported listing page hangs on first byte, this is the first thing to check.

## Route groups, ISR and the literals that must be literals

Four rules, each of which fails silently rather than loudly:

- **The CMS route groups stay siblings.** `(cms-prod)` and `(cms-draft)` must not
  nest. Nesting re-stubs `cookies()` and drafts silently bind nothing. Pin it
  with a test — `test/cmsRouteGroups.test.ts` in the Fila record.
- **`revalidate` and `dynamic` are declared once, in the group's `layout.tsx`,
  as literals.** Segment config folds down from layouts, and a route file cannot
  import the constant — a non-literal `revalidate` hard-fails the build.
- **`generateStaticParams` returning `[]` is load-bearing** on every dynamic
  segment in the group. Without it the route builds as dynamic (`ƒ`) and ISR
  silently never happens — the build is green and every request is a miss.
- **Any `searchParams` read forces dynamic rendering.** If a page number must
  survive into a statically rendered route, it rides in `params` via a middleware
  rewrite (`app/(cms-prod)/%5Fplp/[page]/[...slug]` in the Fila/Umbro record),
  not in the query string. Tracking params disqualify a request from the
  cacheable shape entirely, because the cached payload carries the query of
  whichever request warmed it.

A direct hit on an internal rewrite target (`/_plp/*`, `/_draft/*`) must 404 from
middleware. Without that guard, every CMS page gains a second live, indexable URL
— and `/_draft` in particular was protected only accidentally, by an ISR rewrite,
in one repo.

## Route file imports

Route files import the framework's `routeHandlers` / `setup` **subpaths**, never
the root barrel. The root barrel crashes react-server routes at import time.

## What middleware is for, and what it is not

Middleware owns what file-precedence cannot: keeping a listing query param off a
non-listing route, diverting a drafted request to the draft group, stamping
`X-Robots-Tag` on non-production hosts, and proxying legacy paths. It does **not**
pick a renderer for a bare path — Next's own routing precedence already does
that, and hard-coded routes win over a catch-all by file precedence alone.

A divert must be **gated to the CMS surface**. An ungated one swallows `/api/*`,
`/checkout`, search and the health probes the moment a draft cookie exists.

## Listing URL state

On a listing surface, never use the router's `replace`/`push` for URL state sync:
Next wipes custom `history.state` keys wholesale, turning a scroll-driven page
mirror into real navigations. Exactly one module writes a listing URL, via raw
`history.replaceState`, and the writers are allowlisted in a boundaries test.

The URL is a **projection**, read at boot and on popstate, never written at boot
— so a landing URL keeps whatever the shopper arrived with.

## Related

`skills/knowledge/faststore/bundle-and-sections.md` (what enters the client
bundle), `skills/knowledge/perf/render-location.md` (server work resolved and
discarded — the platform-agnostic version of this problem).

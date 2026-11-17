# FastStore Next — metadata, JSON-LD and the head

Load when porting `generateMetadata`, when a ported page's `<title>` is wrong,
when JSON-LD is missing or malformed, or when `parity`'s meta/SEO check flags a
delta on a FastStore target.

`parity` measures all of this (meta parity, JSON-LD, canonical, robots, sitemap,
favicon, font parity). This file is the other half: how to write the code that
makes those checks pass.

## Where it lives

| Concern | Location |
|---|---|
| Shared metadata builder (title/description/canonical/OG/Twitter) | `src/sdk/seo/buildMetadata.ts` |
| Org + WebSite/SearchAction JSON-LD (sitewide) | `src/sdk/seo/organizationJsonLd.ts`, rendered in the root layout |
| Per-surface metadata + JSON-LD | each route's `generateMetadata` / page |
| robots, sitemap | `src/app/robots.ts`, a route handler per sitemap |
| Store SEO defaults (title, template, description) | `discovery.config.js` → `seo` block |

`themeColor` is **not** part of `metadata` on current Next — it moved to a
separate `viewport` export. Passing it through `Metadata` is a silent no-op.

## The title double-branding trap

This is the most common visible defect on this target, and it is produced by
doing the obvious thing.

`discovery.config.js` sets a `titleTemplate` like `"%s | BRAND"`. But a legacy
admin usually authored **complete, already-branded** SEO titles for the home
block and every category (`"Official BRAND Site | Shoes, Apparel"`). Applying the
template to those double-brands them — and applying it to the bare store fallback
produces the literal `BRAND | BRAND` homepage title that shipped on one
migration.

The rule, and it belongs in one shared function:

> An authored SEO title is **final** — used verbatim. The template only decorates
> a bare page **label** (a category name). Never an authored title, never the
> bare brand fallback.

Call the shared helper from every new page. Do not re-inline
`titleTemplate.replace(...)` at a call site.

## Authored page SEO has to be registered

A CMS page's `seo` is pulled from its block's top-level `seo` field by a helper
that only reads section keys which were **explicitly registered**. If a page's
title mysteriously falls back to the store default, its SEO section type is
almost certainly not in that registration list — that omission is exactly what
produced the `BRAND | BRAND` homepage.

When porting a new SEO section type, registering it is the second step, not a
follow-up.

## JSON-LD

- A listing is an `ItemList` of `ListItem` with `url` and `position`. The full
  `Product` node belongs on the PDP. One site shipped **2.75 MB per PLP** by
  putting whole `Product` objects in a listing — and no crawler parses an unknown
  `@type`, so it was dead weight for every bot.
- Check the `url` / `item` values resolve to the **store host**. Loaders are
  handed the commerce platform's base URL, so JSON-LD routinely indexes the
  platform's internal domain.
- Build it by serializing an object, never by concatenating strings — an authored
  string containing a closing script tag ends the block
  (`skills/knowledge/security/cms-html.md`).
- Do not fabricate structured data you cannot source: shipping/return policy,
  GTINs, a raster logo. Omit the field rather than emit a false or `null` value.

## Two sitemaps is a legitimate answer

On a VTEX-backed FastStore, `/sitemap.xml` may be served by the platform's own
generator at the account level — the same backend answers it on the production
host and on a FastStore-only host, so the app can never claim that path. The
app's own sitemap then lives at a second URL covering the CMS/marketing pages the
platform's generator cannot see (products stay the platform's), and `robots.ts`
lists both.

Before "fixing" a missing sitemap route, curl the path on both hosts and find out
who is answering.

## Robots on non-production hosts

Staging and preview get `X-Robots-Tag: noindex` from middleware plus `robots.ts`.
**Never add `disallow: /`** — blocking the crawl hides the noindex, which is the
opposite of the intent.

A related measurement artifact: a preview origin that sets `x-robots-tag:
noindex` tanks the Lighthouse SEO score, because the dominant audit is
`is-crawlable`. Check the header before treating that score as a defect.

## Headings

With Tailwind preflight disabled on this line of repos, a bare `<h1>` still
inherits the UA bold and 2em size. Swapping a `<p>` to an `<h1>` for SEO is a
visual change. Use a visually-hidden heading component instead — that is how the
home page gets its `<h1>` without touching the design.

## Verifying without a live URL

CMS pages are statically prerendered, so after a build you can read the emitted
HTML directly — no server needed:

```bash
grep -oE "<title>[^<]*</title>" .next/server/app/index.html
grep -oE '<meta name="description" content="[^"]*"' .next/server/app/index.html
grep -oE '<script type="application/ld\+json">[^<]*' .next/server/app/index.html
```

Compare against prod's **raw** head — a fetch helper that strips `<head>` will
tell you nothing:

```bash
curl -s -A "Mozilla/5.0" https://www.example.com/ | tr '>' '>\n' | grep -i "<title"
```

## Related

`skills/knowledge/faststore/rendering-split.md` (why the page is static in the
first place), `agents/triager.md` check 19 (JSON-LD `@type`),
`skills/knowledge/analytics/gtm-porting.md`.

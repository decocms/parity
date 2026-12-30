---
name: issues-prompt
description: Diagnose and rank the issues of a parity run.
---

<!-- part: role -->
You are reviewing the result of an automated E2E parity test between two versions of a site:

- **prod (source of truth):** {{prodUrl}} — running the old framework (Deno Fresh + Preact)
- **cand (candidate):** {{candUrl}} — migrated version on the new stack (TanStack Start + React + Cloudflare Workers)

<!-- part: goal -->
The cand version must behave as close as possible to prod. Every divergence below is a regression unless explicitly intentional in the migration. Your job is to help me decide which to fix first and how.

<!-- part: request -->
## What I need from you

For each issue above, in order of severity:

1. **Diagnose** the most likely root cause specific to a Fresh → TanStack Start migration of a Deco storefront. Common patterns include:
   - `useDevice` / `usePlatform` hydration mismatch (server returns one, client another)
   - Section not registered in `registerSections()` in `src/setup.ts`
   - Loader returning a different shape (different VTEX/Shopify endpoint mapping in @decocms/apps-start)
   - Cache profile not covering this route type in `@decocms/start` (`routeCacheDefaults`)
   - VTEX cookies not propagating (`vtexFetchWithCookies` issue) — affects cart, shipping
   - Image helper or CDN URL drift, or lost `preload` on hero image
   - `<head>` meta tags hoist not running server-side
2. **Propose a concrete fix** — file path, what to change, why. If two fixes are plausible, list both.
3. **Flag dependencies** between issues (e.g. "fixing #2 will likely fix #5 too").
4. **Rank execution order** for me: which fix unlocks the most other fixes? Which is cheapest?

Be terse. Skip preamble. If an issue is ambiguous, say what extra information you'd need from me (a HAR file, a specific page screenshot, a code path) and I'll fetch it.

Don't suggest generic best practices — only fixes tied to specific issues above.

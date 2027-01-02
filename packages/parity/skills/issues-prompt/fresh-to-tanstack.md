## This migration: Fresh → TanStack Start

prod runs the old framework (Deno Fresh + Preact); cand is the migrated version on the new stack (TanStack Start + React + Cloudflare Workers).

Root causes specific to a Fresh → TanStack Start migration of a Deco storefront. Common patterns include:
   - `useDevice` / `usePlatform` hydration mismatch (server returns one, client another)
   - Section not registered in `registerSections()` in `src/setup.ts`
   - Loader returning a different shape (different VTEX/Shopify endpoint mapping in @decocms/apps-start)
   - Cache profile not covering this route type in `@decocms/start` (`routeCacheDefaults`)
   - VTEX cookies not propagating (`vtexFetchWithCookies` issue) — affects cart, shipping
   - Image helper or CDN URL drift, or lost `preload` on hero image
   - `<head>` meta tags hoist not running server-side

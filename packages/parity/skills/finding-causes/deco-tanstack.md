# deco on TanStack Start

Causes and fixes by check. Not wired yet: see `SKILL.md`.

- **`visual-regression-keyframes`, sections missing in cand** (`visual:sections`). Usually missing from
  `registerSections()` in `src/setup.ts`, or the CMS does not resolve those keys in cand.
- **`ssr-no-js`** (`ssr:blank`). Every section is deferred. Mark the above-the-fold ones with
  `export const neverDefer = true`, or add a `LoadingFallback`.
- **`spa-navigation-flow`, sections gone after a client-side navigation.** The classic pattern is site globals
  or sections loaded only on the first render (issue #54).
- **`serverfn-hover-flood`.** `preload="intent"` fires one server function per hovered link and floods the
  worker (issue #54).
- **`lazy-section-presence`, cand renders eagerly what prod defers** (`lazy:intentional-eager`). This is
  `setAsyncRenderingConfig({ respectCmsLazy: false })`: a performance choice, not a regression. To confirm,
  check that cand's `src/setup.ts` calls `setAsyncRenderingConfig`, or put
  `<html data-deco-async-rendering="eager">` in the SSR to make it explicit; parity respects the marker.
- **`audit-console`, hydration.** `useDevice()` on the client, which does not have the SSR's user agent. See
  also `react.md`.
- **`audit-vitals`, TTFB.** Cache the responses at the edge (Cloudflare) and warm up the workers.
- **`font-parity`** (`font:no-font-loaded`). Check `app.css` for the missing `@font-face` or `@import`.
- **Caveat `cand-staging-host`.** deco marks `noindex` on every host that is not the production domain, so a
  preview that is `noindex` everywhere is expected.
- **`parity cache-gap`, loader phase skipped.** deco v8 serves no `/deco/invoke`: it uses server functions. A
  404 on `/deco/meta` fits v8 but does not prove it.

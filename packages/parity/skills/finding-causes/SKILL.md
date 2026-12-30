---
name: finding-causes
description: Usual causes and fixes of parity's findings, one file per stack. The findings themselves report only what was measured.
---
# Causes and fixes of parity findings

**Not wired yet.** No command, prompt or agent loads these files. Slice (c) of issue #916 loads this file
always, and a stack file only when that stack was detected. Until then a finding shows its measurement and,
in the few cases below, a hint.

A cause here is a suspect to check, not a result. Confirm it against the finding's evidence first.

| File | Load when |
| --- | --- |
| this file | always: no stack named |
| `deco-tanstack.md` | the side is a deco site on TanStack Start |
| `fresh-to-tanstack.md` | prod is deco Fresh and cand is deco on TanStack Start |
| `react.md` | the side renders with React |
| `vtex.md` | the store's commerce backend is VTEX |
| `tailwind.md` | the candidate's CSS is built with Tailwind |

## Where the hint went

| Command | Finding | Until (c) |
| --- | --- | --- |
| `run`, `check`, `replay` | `cart-reveal-mode-divergence`, `fixed-style-parity`, `click-blocker-parity`, `font-parity` | no cause shown |
| `run`, `check`, `replay` | `visual-regression-keyframes` (missing sections), `ssr-no-js`, `spa-navigation-flow`, `serverfn-hover-flood`, `lazy-section-presence` | shown only where the page's markers prove the stack |
| `audit`, `e2e`, `sweep` | `audit-vitals`; `audit-console` for csp, not-found, request-failed and generic | no cause shown |
| `audit`, `e2e`, `sweep` | `audit-console` for hydration | shown only where the page's markers prove deco on TanStack |
| `sweep` | menu links that open a soft 404 or an empty listing | no cause shown |
| `sweep` | account area, quantity and cart probes | the fix stays, without the platform's names |
| `run`, `report` | caveat `cand-staging-host` | the host rule of deco is not named |

`explain` reads the finding, so it loses the same sentences.

## Any stack

### `audit-vitals`

- **LCP.** Causes: a large hero image without priority or preload, slow web fonts, JS blocking the main
  thread. Fixes: priority and preload on the hero image, `font-display: swap`, code-split the first bundle.
- **FCP.** Causes: slow server response (high TTFB), render-blocking CSS or JS, web fonts without
  `font-display`. Fixes: reduce and inline the critical CSS, defer non-critical JS.
- **CLS.** Causes: images without width and height, fonts without `font-display: optional`, ads or embeds
  injected after the render, layout animations. Fixes: width and height on every `<img>`, reserve a slot for
  lazy elements, animate `transform` instead of `top`/`left`.
- **INP.** Causes: heavy click handlers (filters, synchronous search), long tasks over 50 ms, third-party
  scripts. Fixes: yield with `scheduler.yield` or `setTimeout`, move heavy work to a web worker, debounce
  input handlers.
- **TTFB.** Causes: slow SSR, N+1 queries, an edge that does not cache, cold start. Fixes: cache responses at
  the edge, fewer queries in the SSR, warm up the server, prerender static routes.

### `audit-console`

- **csp.** Add the host to the directive that blocked it (`script-src`, `connect-src`, `img-src`…) or remove
  the resource. A blocked Google Analytics usually comes from the user's ad blocker, not from the site.
- **not-found.** Confirm that the file is in the deploy, check absolute against relative paths, check whether
  a cache serves an old path.
- **request-failed.** `ERR_BLOCKED_BY_CLIENT` is an ad blocker, not a bug. `ERR_BLOCKED_BY_ORB` relates to
  CORS. Also `ERR_CONNECTION_REFUSED` or DNS. First-party is a real problem; a third-party tracker can
  usually be ignored.
- **generic.** Read the message and the stack trace.

### `font-parity` (`font:no-font-loaded`)

The `@font-face` or `@import` of the declared family is missing.

### `click-blocker-parity` (`click-blocker:invisible`)

A drawer, modal or consent section that starts closed in the source mounts open, or without content, in the
port.

### `sweep` menu links

- **soft 404** (`sweep:menu:<path>:soft-404`): the route does not exist in the CMS or router, or the page was
  removed and the menu link stayed.
- **empty listing** (`sweep:menu:<path>:empty`): an empty collection in the catalog, the wrong query or
  collection in the CMS, or a failing listing loader.

# Knowledge Index

Reference files for migration agents. Load by EXPLICIT PATH only — never load
the whole directory. Each entry: path | when to load.

## TanStack

| Path | When to load |
|---|---|
| `skills/knowledge/tanstack/hydration-fixes.md` | "Hydration mismatch", `Text content does not match`, SSR errors |
| `skills/knowledge/tanstack/navigation.md` | Broken links, SPA navigation, useNavigate errors |
| `skills/knowledge/tanstack/react-hooks-patterns.md` | Signal → React state migration, useEffect, useState patterns |
| `skills/knowledge/tanstack/jsx-migration.md` | Preact → React JSX, class → className, Fragment, forwardRef |
| `skills/knowledge/tanstack/search.md` | Intelligent Search, autocomplete, useSuggestions, search params |
| `skills/knowledge/tanstack/typescript-fixes.md` | TS errors that don't break build, gen.ts not to edit |
| `skills/knowledge/tanstack/on-demand.md` | Cart/user/session API call on every page load or F5, per-user data making the HTML uncacheable, minicart/account/search drawer content in the initial bundle, a skeleton flashing on a drawer that should open instantly. Any commerce backend |
| `skills/knowledge/tanstack/lazy-bundle-cache.md` | After the matching `perf/*` file, on a deco TanStack target: PDP shows the wrong variant after `?variant=` (Lazy section cached per path), a Lazy SEO section causing PLP CLS, entry chunk holding async sections (`sections.gen.ts` fallbacks), `@decocms` code in the client bundle, listing carried twice in SSR, caching that cannot be validated on a preview or PSI always measuring a MISS |
| `skills/knowledge/tanstack/responsive-device.md` | Mobile layout on desktop, header wrong for ~5min, React #418/#419, any use of `useDevice`/`isMobile` to pick markup |

## VTEX

| Path | When to load |
|---|---|
| `skills/knowledge/vtex/apps-porting.md` | Mapping VTEX IO blocks to components |
| `skills/knowledge/vtex/fetch-cache.md` | Porting or editing the VTEX client (`vtexCachedFetch`, `intelligentSearch`, `fetchWithCache`): SWR in-memory cache for VTEX API calls, stale responses, and the cache key — load before wiring the request context or forwarding `vtex_segment` (region, sales channel, price tables), or when one shopper could see another's prices/availability |
| `skills/knowledge/vtex/invoke.md` | Server functions, createServerFn, CORS, invoke.gen.ts |
| `skills/knowledge/vtex/cart.md` | useCart, orderForm, CartSidebar, expectedOrderFormSections (the on-demand pattern itself: `tanstack/on-demand.md`) |

## Commerce backends (non-VTEX)

| Path | When to load |
|---|---|
| `skills/knowledge/commerce/nuvemshop.md` | Target `tanstack-deco` whose commerce backend is Nuvemshop/Tiendanube — listing/search API limits, category handles, login/account without a customer API, checkout options, catalogue import, `403 cf-mitigated` on server-side calls |

## Performance

| Path | When to load |
|---|---|
| `skills/knowledge/perf/render-location.md` | Small HTML but seconds of TTFB, SPA nav slower than a reload, data resolved and never rendered |
| `skills/knowledge/perf/head-priority-and-hydration.md` | LCP bad with everything else green, Load Delay dominates, removing a tag from `<head>` or a module from the eager chunk, a page that stopped hydrating |
| `skills/knowledge/perf/payload-trim.md` | Heavy HTML, large JSON in SSR, product payload |
| `skills/knowledge/perf/edge-caching.md` | Cache-Control, staleTime, cache profiles |
| `skills/knowledge/perf/n-plus-1.md` | N+1 API calls in loaders, batching |
| `skills/knowledge/perf/variant-selection.md` | Variant change performance, replaceState |

## UI & behaviour

| Path | When to load |
|---|---|
| `skills/knowledge/ui/interaction-fidelity.md` | Porting or reviewing an interactive component — hover/focus/disabled states, transition timing, carousel behaviour, drawer/modal open-close, body scroll lock, focus trap, mobile gestures, sticky header, toasts. Also when feedback says "the hover is different", "it feels different on mobile", "the menu closes weird" |
| `skills/knowledge/design/pixel-perfect.md` | A candidate must equal a Figma frame or node: reading the values Figma draws (variables, baked sizes, per-side borders), fonts that differ from production, Figma and Chrome rounding rules, baking images to the pixel grid, using the approve judge round by round |
| `skills/knowledge/ui/preflight-ua-defaults.md` | Source does not reset UA styles (FastStore v4, hand-written themes) and the target uses Tailwind preflight — button labels 0.5px off, tap highlight differs, iOS input zooms on focus, hover sticks/does not stick after a tap. Also after a Tailwind v4 upgrade when a utility on a component (overlay, modal/dialog backdrop, background, opacity, padding) is ignored or shows a different look than prod: unlayered legacy CSS beats `@layer` utilities |

## CMS

| Path | When to load |
|---|---|
| `skills/knowledge/cms/props.md` | Writing or grading a section's `Props` — annotations, widgets/`@format`, `@titleBy`, and the prop shapes that break the editor's form. The ruler behind `triager` checks 11–12. Also when items saved in the CMS do not show up (a menu child, a banner, a list entry missing on the page) while the editor shows the toggle on: `@default` in the props schema vs a saved value with the key absent (`display`/`visible`/`enabled` read as `undefined`) |

## Security

| Path | When to load |
|---|---|
| `skills/knowledge/security/cms-html.md` | A port converts `innerHTML` to `dangerouslySetInnerHTML`, a section renders an `html`/rich-text CMS field, or JSON-LD is built from authored strings |

## Known issues

| Path | When to load |
|---|---|
| `skills/knowledge/known-issues/SKILL.md` | Target is TanStack + Deco and the symptom matches no other row, also when nothing prints an error: the index, by subject, of problems earlier migrations hit, each with its cause and how to check it |

## FastStore

| Path | When to load |
|---|---|
| `skills/knowledge/faststore/rendering-split.md` | Porting a page/route to FastStore Next — what renders SSR vs CSR, App Router route groups, ISR literals, a listing page that hangs on first byte |
| `skills/knowledge/faststore/bundle-and-sections.md` | Registering a ported section (sync / sync+layout / lazy), a route's initial JS too large, `unused-javascript` pointing at our own chunks |
| `skills/knowledge/faststore/graphql-extensions.md` | Adding a field the platform API lacks, codegen errors pointing at files you did not touch, a resolver override that behaves as if unregistered |
| `skills/knowledge/faststore/seo-metadata.md` | `generateMetadata`, a wrong or double-branded `<title>`, JSON-LD, sitemap/robots on a FastStore target |

## Analytics

| Path | When to load |
|---|---|
| `skills/knowledge/analytics/gtm-porting.md` | Carrying a tag container, pixels or a cookie banner across a migration; a third-party-scripts or analytics-beacon gap; tracking volume dropping after cutover |

## Deco v8

| Path | When to load |
|---|---|
| `skills/knowledge/deco-v8/references/content.md` | Wiring `createCMS` / `matchRoute` / `src/cms.ts`: a URL serving a different page than production, two pages with the same path (duplicate or shadowed page paths), a stale page winning a route, a sitemap listing a path twice; `deco check` rejections, redirects, editing or publishing content |

## Parity

| Path | When to load |
|---|---|
| `skills/knowledge/parity/commands.md` | Choosing/running a parity command (run vs e2e, section, benchmark, vitals, cache, audit) — flags + score reading |

## Source

These files are vendorized from upstream repos. Run `scripts/sync-skills.ts --check`
to see if they've drifted. Source: `decocms/blocks .agents/skills/deco-to-tanstack-migration/references/`.

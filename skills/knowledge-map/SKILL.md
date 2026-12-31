---
name: knowledge-map
description: The one index of every skill and knowledge file in this plugin, grouped by task. Load FIRST in any agent, before working, then load the 1-3 references that match your card. Not for the orchestrator itself (it passes these paths to agents instead).
---

# Knowledge map

Start here, then read only the 1-3 files below that match your card. Paths are
absolute from `${CLAUDE_PLUGIN_ROOT}` (a subagent's cwd is the target repo). A
file may appear under more than one task. The map does not cover public
libraries: when you write or rule on a call, option or config key that the target
repo does not already use the same way, check its current docs with Context7 if
you have it (your own rules say when).

**Nothing here matches your card, or a file you were sent to does not cover it?**
Log the miss (through `runner` if you have no shell), then go on without it:
`parity knowledge gap "<what you looked for, one line>" --agent <you> [--looked <path>] --dir <target>/.parity`.
`parity knowledge gaps` ranks these by frequency; that list is how `skills/` grows.

## Porting a component (any target)

- `${CLAUDE_PLUGIN_ROOT}/skills/target-tanstack-deco/SKILL.md` — read when porting TO TanStack + Deco: section contract, Tailwind, commerce, what regenerates
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/jsx-migration.md` — read when Preact to React JSX: class, Fragment, forwardRef
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/react-hooks-patterns.md` — read when signals to React state, useEffect/useState
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/ui/interaction-fidelity.md` — read when an interactive component: hover/focus, carousel, drawer, scroll lock
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/ui/preflight-ua-defaults.md` — read when source has no UA reset and the target uses Tailwind preflight
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/responsive-device.md` — read when mobile layout on desktop, useDevice/isMobile picks markup
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/typescript-fixes.md` — read when TS errors that do not break the build, gen.ts files
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/analytics/gtm-porting.md` — read when carrying tags, pixels or a cookie banner across

## Matching a design file (Figma)

- `${CLAUDE_PLUGIN_ROOT}/skills/source-figma/SKILL.md` — read when the source is a Figma `.fig`: import, inspect, tokens, CMS-block sections, approve per component
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/design/pixel-perfect.md` — read when a candidate must equal a design node: values Figma draws, font and rounding traps, image baking, the judge

## Fixing CSS / Tailwind v3 to v4

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/css-tailwind.md` — read when a style differs after the port, Tailwind v3 to v4, preflight
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/SKILL.md` — read when you have a symptom and do not know which known-issues file covers it

## Hydration / SSR / async rendering

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/hydration-fixes.md` — read when hydration mismatch, `Text content does not match`, flash of white
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/async-ssr-hydration.md` — read when deferred sections, SSR/hydration known issues
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/htmx-islands.md` — read when leftover HTMX or islands from Fresh
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/head-priority-and-hydration.md` — read when a page that stopped hydrating, removing a tag from head
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/lazy-bundle-cache.md` — read when Lazy section cached per path, entry chunk holding async sections
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/render-location.md` — read when small HTML but slow TTFB, data resolved and never rendered

## Navigation / router / search

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/navigation.md` — read when broken links, SPA navigation, `Link`, useNavigate
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/search.md` — read when Intelligent Search, autocomplete, search params
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/variant-selection.md` — read when variant change re-fetches, replaceState

## Caching / edge / worker

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/edge-caching.md` — read when Cache-Control, staleTime, cache profiles, purge
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/cache.md` — read when cache known issues, contamination across users
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/worker-memory-kv.md` — read when worker memory limit, KV offload
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/dependency-pins.md` — read when a v8 site's floating packages drift from the template's pins (`tanstack-deco`)
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/matchers-ab-testing.md` — read when matchers, A/B tests, cache keys
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/tanstack/on-demand.md` — read when cart/user call on every page load, per-user data in cached HTML

## VTEX APIs / Intelligent Search / checkout / login

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/architecture.md` — (v7 only) read when the three-layer invoke architecture (apps / start / site)
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/apps-porting.md` — read when mapping VTEX IO blocks or deco-cx/apps to components
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/cart.md` — read when useCart, orderForm, expectedOrderFormSections
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/invoke.md` — (v7 only) read when server functions, createServerFn, CORS, invoke.gen.ts
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/generator.md` — (v7 only) read when the generate-invoke.ts script or invoke.gen.ts is stale
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/fetch-cache.md` — (v7 only) read when SWR cache for VTEX GETs, stale responses
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/problem.md` — (v7 only) read when VTEX calls hit the store directly from the browser (CORS root cause)
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/vtex/troubleshooting.md` — (v7 only) read when the cart forgets items, /checkout opens empty, auth cookies go missing
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/vtex-commerce.md` — read when VTEX/commerce known issues
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/commerce/nuvemshop.md` — read when the commerce backend is Nuvemshop/Tiendanube

## CMS / blocks / content

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/cms/props.md` — read when writing or grading a section's Props, editor form shapes
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/security/cms-html.md` — read when CMS HTML rendered with dangerouslySetInnerHTML, JSON-LD
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/cms-studio-decofile.md` — (v7 only) read when decofile and Studio known issues
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/seo.md` — read when SEO known issues: titles, canonical, JSON-LD

## Performance / Web Vitals

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/payload-trim.md` — read when heavy HTML, large JSON in SSR, product payload
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/n-plus-1.md` — read when N+1 calls in loaders, batching
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/perf/measuring-rollouts.md` — read when judging a rollout from field data: "did the migration make it faster?", a before/after table for a report
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/parity/bench-harness.md` — read when building the bench route for `parity bench` (one component in isolation)

## Catalog

- `${CLAUDE_PLUGIN_ROOT}/skills/catalog-migration/SKILL.md` — read when moving a product catalog between platforms with `parity catalog`

## QA / cards / reports

- `${CLAUDE_PLUGIN_ROOT}/skills/board-task-writing/SKILL.md` — read when creating or rewriting a board card
- `${CLAUDE_PLUGIN_ROOT}/skills/stakeholder-report/SKILL.md` — read when a deck, one-pager or before/after for a client
- `${CLAUDE_PLUGIN_ROOT}/skills/stakeholder-report/assets/capture.md` — read when the capture recipe behind a report

## Measuring with parity (CLI)

- `${CLAUDE_PLUGIN_ROOT}/skills/parity-validation/SKILL.md` — read when running parity run/section/benchmark, reading the score
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/parity/commands.md` — read when choosing a parity command and its flags

## Orchestration and discovery

- `${CLAUDE_PLUGIN_ROOT}/skills/migration-orchestrator/SKILL.md` — read when the phase router (orchestrator only)
- `${CLAUDE_PLUGIN_ROOT}/skills/migration-discovery/SKILL.md` — read when finding prod URL, source stack, target conventions
- `${CLAUDE_PLUGIN_ROOT}/skills/tools-reconcile-snapshot/SKILL.md` — read when porting source changes made after the migration cut
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/INDEX.md` — read when the upstream index of the knowledge tree

## Deco v8 (blocks 8.x) — v7 files elsewhere in this map are v7 only

A site on `@decocms/blocks` 8.x has no `invoke.gen.ts`, no `/deco/render` and no framework packages to patch. Read these, not the v7 `vtex/*` and `package-split-7x` files.

- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/SKILL.md` — read FIRST for a deco v8 site (blocks 8.x): what changed from v7, the migration script, the reference index
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/import-map.md` — read when a v7 import must become its v8 equivalent
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/framework-code.md` — read when code that lived in a v7 framework package is now site code
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/site-code.md` — read when laying out a v8 site: .deco/index.ts, src/cms.ts, routes, worker
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/server-functions.md` — read when invoke became createServerFn per key, vtexInvoke keep|v8
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/rendering.md` — read when async rendering, Lazy sections, /deco/render in v8
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/caching-and-privacy.md` — read when v8 worker cache, markPrivate, per-user data
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/content.md` — read when v8 content: hosted vs bundled decofile, .deco/blocks
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/hosted-releases.md` — read when v8 hosted content, DECO_SITE token, releases
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/editor-forms.md` — read when v8 Studio editor forms, schema.gen.json, blocksMajor
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/legacy-names.md` — read when renamed packages, types or block names between v7 and v8
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/script-steps.md` — read when what the v7 to v8 script does, step by step
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/running-the-script.md` — read when running the v7 to v8 script (flags, --vtex-invoke)
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/manual-steps.md` — read when the script's manual-steps report, turning items into cards
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/verify.md` — read when verifying a v8 build: deco check, schema, content reads
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/parity.md` — read when parity checks against a v8 candidate
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/telemetry.md` — read when v8 telemetry and observability setup
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/sibling-port.md` — read when porting between sibling v8 sites
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/faststore.md` — read when a v8 site with a FastStore backend
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/nextjs.md` — read when a v8 site on Next.js
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/deco-v8/references/native-apps.md` — read when a v8 site with a native app companion

## Source stacks

- `${CLAUDE_PLUGIN_ROOT}/skills/source-deco-fresh/SKILL.md` — read when porting FROM Deco on Fresh/Deno
- `${CLAUDE_PLUGIN_ROOT}/skills/source-deco-tanstack/SKILL.md` — read when porting FROM a deco TanStack site (v7 or v8)
- `${CLAUDE_PLUGIN_ROOT}/skills/source-vtex-io/SKILL.md` — read when porting FROM VTEX IO Store Framework
- `${CLAUDE_PLUGIN_ROOT}/skills/source-faststore-v4/SKILL.md` — read when porting FROM FastStore v4, or only the live site exists
- `${CLAUDE_PLUGIN_ROOT}/skills/source-figma/SKILL.md` — read when porting FROM a Figma file (new site or redesign)
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/package-split-7x.md` — (v7 only) read when the @decocms/start 7.x package split
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/migrate-script-tooling.md` — read when the migrate script's build/tooling problems
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/native-app-companion.md` — read when the store has a React Native companion app

## Target stacks

- `${CLAUDE_PLUGIN_ROOT}/skills/target-tanstack-deco/SKILL.md` — read when TanStack Start + Deco (see Porting above)
- `${CLAUDE_PLUGIN_ROOT}/skills/target-faststore-v4/SKILL.md` — read when VTEX FastStore v4 target: 3-point invariant, gates
- `${CLAUDE_PLUGIN_ROOT}/skills/target-faststore-deco-file/SKILL.md` — read when FastStore on Next.js with decofiles
- `${CLAUDE_PLUGIN_ROOT}/skills/target-faststore-deco-file/references/bootstrapping.md` — read when bootstrapping a faststore-deco-file repo
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/faststore/rendering-split.md` — read when FastStore: what renders SSR vs CSR, ISR
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/faststore/bundle-and-sections.md` — read when FastStore: registering sections, initial JS
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/faststore/graphql-extensions.md` — read when FastStore: missing API field, codegen errors
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/faststore/seo-metadata.md` — read when FastStore: generateMetadata, titles, sitemap
- `${CLAUDE_PLUGIN_ROOT}/skills/knowledge/known-issues/references/deploy-ci-secrets.md` — read when deploy, CI and secrets known issues

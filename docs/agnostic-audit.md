# Agnostic tools: the audit

Part (a) of [#916](https://github.com/decocms/parity/issues/916). It changes no behaviour: it is the list
the next slices work from. Read at v0.36.0; paths are relative to `packages/parity/src/`.

The rule it measures against: a **tool** measures or acts, on any site, and returns facts. A **skill** holds
judgement: causes, fixes, how to work. An **adapter** holds what is true of one platform, and is chosen by
detection or by the user, never assumed.

| Class | Meaning |
| --- | --- |
| `agnostic` | Nothing to change for #916. |
| `adapter` | Platform-specific on purpose, and chosen. |
| `fix` | Names a stack, or holds a prompt or a diagnosis, where it should not, or passes having compared nothing because its stack's markers are absent. The slice says which. |

Slices: **(b)** move a prompt out of the code, text unchanged · **(c)** make a prompt's text agnostic, measured
before and after · **(d)** findings and labels report facts · **(e)** platform signals move behind an adapter.

## Result

| Surface | Total | agnostic | adapter | fix |
| --- | --- | --- | --- | --- |
| CLI commands (top level) | 89 | 52 | 5 | 32 |
| Checks | 56 | 37 | 0 | 19 |
| Hub and MCP tools | 37 | 30 | 7 | 0 |
| LLM calls | 9 | 0 | 0 | 9 |
| Prompts and playbooks written for an agent | 9 | 0 | 2 | 7 |
| Engine files with something to say | 37 | 1 | 5 | 31 |

Many `fix` rows share one cause. A command is `fix` when something it prints or runs is, so a few edits clear
most of the table.

## What to fix first

1. **The platform detector, before anything is chosen by it** (`learned/platform.ts`). Six elements with
   Bootstrap's `fs-5` class read as FastStore (`:136`, confirmed by running it), and a store it does not recognise gets the content profile (`:41`), which drops
   its store probes. First step of (e).
2. **One selector list for every site** (`engine/selectors.ts:478`). It mixes deco, FastStore and VTEX. It reaches
   `run`, `e2e`, `sweep`, `pr`, `journey` and `benchmark`. `selectorsFor` already receives the platform.
3. **Fixed "Fresh" and "TanStack" labels** (`report/render.ts:882,1312`, `commands/journey.ts:559`, all of
   `report/benchmark-html.ts`). They are wrong on any other pair, and one of these reports is written for a client.
4. **Findings that name one stack's cause**: `cart-reveal-mode-divergence`, `ssr-no-js`,
   `visual-regression-keyframes`, `fixed-style-parity`, `serverfn-hover-flood`, and the account and adversarial
   probes printed by `sweep-flows`.
5. **Checkout and login are VTEX drivers in generic files** (`engine/flows/checkout.ts`, `engine/login/`). Elsewhere
   they end inconclusive or report that login failed, which reads as a defect of the site.
6. **The product URL rule is copied across many files**, and not the same way: `engine/benchmark.ts` accepts only
   `/p`, others also accept `/products/` or `/produto/`. One shared function, then the adapter supplies the shape.

## Passes that compared nothing

Found on the way, and against a repo invariant whatever happens to #916. On a site without their markers these
report a pass instead of `inconclusive` or `skipped`: `lazy-section-presence`, `serverfn-hover-flood`,
`serverfn-error-body`, `section-order-parity`, and the section step of `spa-navigation-flow`
(`engine/flows/spa-navigation.ts:469`). Each needs its own fix and test, in (d) or (e).

## LLM calls

Every call goes through `llm/client.ts`, which adds the untrusted-data rule. That, the tool schemas and the response
validation stay in code. The one other system string, `server/hub-accounts.ts:586`, is part of a credential probe
and holds no judgement: the test of (b) should exempt it by name.

| Call | Where | Class | Slice | Note |
| --- | --- | --- | --- | --- |
| `explain` system prompt | `llm/system-prompt.ts:6` | fix | b, c | States Fresh → TanStack on Workers and carries a catalogue of deco/VTEX bugs. |
| `explain` request | `commands/explain.ts:34` | fix | b, c | Calls every issue "de uma migração Deco". |
| `section-understanding` | `llm/section-understanding.ts:38` | fix | b, c | States an e-commerce page, Fresh → TanStack Start. |
| `component-detection` | `llm/component-refine.ts:56` | fix | b, c | States an e-commerce storefront. No stack. |
| `selector-discovery` | `llm/discover-selectors.ts:199` | fix | b, c | Detects the platform inside the prompt and lists VTEX, FastStore, Shopify and deco markup for all of them. Assumes a store. |
| `step-recovery` | `llm/recover-step.ts:102` | fix | b, c | States e-commerce; five "Pattern Deco TanStack" rules sent for every site. |
| `search-terms` | `llm/resolve-search-terms.ts:68` | fix | b, c | States a store, Portuguese by default. |
| `pdp-matching` | `llm/match-pdp.ts:105` | fix | b | Inline string. Compares two products; no stack. |
| `plp-matching` | `llm/pick-plp.ts:83` | fix | b, c | Inline string. URL shapes (`/c/`, `/category/`, `/collections/`) as preference. |

## Prompts and playbooks written for an agent

| Text | Where | Class | Slice | Note |
| --- | --- | --- | --- | --- |
| `MIGRATION_PROMPT.md` | `migrate/prompt.ts:19` | fix | b, c | "How to work" assumes Tailwind, a minicart and home → PLP → PDP. |
| Source playbooks (6) | `migrate/sources/{deco-fresh,deco-tanstack,vtex-io,wake,figma,live-only}.ts` | adapter | b | Already chosen by the source. Only the text has to leave the code; `skills/source-*` covers four of the six stacks. |
| Target playbooks (3) | `migrate/targets/{faststore-v4,faststore-next,tanstack-deco}.ts` | adapter | b | Same, chosen by `--target`. |
| `parity prompt` | `report/prompt-builder.ts:45` | fix | b, c | States prod is Deno Fresh and cand is TanStack on Workers, then lists deco/VTEX causes. |
| Visual Diff prompt | `report/visual-prompt-builder.ts:187` | fix | b, c | Point 5 gives `registerSections()` as the usual cause. |
| Section fix request | `diff/section-bundle.ts:184` | fix | b | Role and closing instructions around measured data. No stack. |
| Local and remote worker | `commands/workers.ts:58` | fix | b | Work rules, no stack. |
| Cockpit task, and its continuation | `server/cockpit-tasks.ts:407`, `:615` | fix | b | Work rules, no stack. Loads the plugin's orchestrator skill, so #907 needs it moved. |
| Hub general chat | `hub/general-chat.ts:60` | fix | b | Work rules, no stack. |

`task/wake.ts:38` and `intake/launch.ts:164` type a slash command into a session. That is a control, not a prompt;
it goes away with the plugin in #907.

## Hub and MCP tools

| Tool | Where | Class | Slice | Note |
| --- | --- | --- | --- | --- |
| `RUN_OVERVIEW`, `PLAN_OVERVIEW`, `COMPONENTS`, `COMPONENT_CARD`, `MILESTONES`, `CAPACITY`, `HUB_CONTEXT`, `SESSIONS`, `LLM_USAGE`, `EVENTS_TAIL`, `ROUNDS`, `HUNT`, `CARDS`, `QUESTIONS`, `ANSWER_QUESTION`, `TASK_ADD`, `TASK_LIST` | `hub/tools.ts` | agnostic | — | Read or append run state. No stack named. |
| `READINESS` | `hub/tools.ts` | agnostic | — | No stack in the tool. Items assume a store unless the QA profile says otherwise; #903 replaces that with capabilities. |
| `MIGRATIONS_LIST` | `server/hub.ts` | agnostic | — | Lists the hub's migrations. |
| `MIGRATION_STATE`, `TIME`, `PLAN_STATUS`, `PLAN_BOARD`, `RUN_LIST`, `RUN_REPORT`, `SET_PAGE_STATUS` | `mcp/tools.ts` | agnostic | — | Facts and state. |
| `PAGE_WORKSHEET`, `SET_STATUS`, `SET_PROVENANCE`, `TOUCH` | `mcp/tools.ts` | agnostic | — | No stack. Their descriptions also carry work rules (settle globals first, who may set `as-is`). They stay as the tool's contract; the skill should say it too. |
| `DESIGN_PAGES`, `DESIGN_NODE`, `DESIGN_SEARCH`, `DESIGN_TEXTS`, `DESIGN_TOKENS`, `DESIGN_CHANGES`, `DESIGN_RENDER` | `mcp/design-tools.ts` | adapter | — | Figma, chosen by the design file being present. |

## CLI commands

One row per top-level command, covering its subcommands. When a problem lives in a check, the check's row has it.

| Command | Class | Note |
| --- | --- | --- |
| `run` | fix | (d) help and report labels call prod Fresh, cand TanStack: `cli.ts:222,224`, `report/render.ts:882,1312`. (e) VTEX/deco/FastStore defaults on every site: `engine/selectors.ts:478`. More via checks. |
| `audit` | fix | (d) Finding text gives deco and Cloudflare causes/fixes on any site: `audit/console.ts:107` (`useDevice()`), `audit/vitals.ts:84`. All `HINTS` are diagnosis, so belong in a skill. |
| `e2e` | fix | (d) Same hints as `audit` (`audit/console.ts:107`, `audit/vitals.ts:84`). (e) Mixed-stack default selectors (`engine/selectors.ts:478`). Default flows assume a store unless the profile is configured. |
| `sweep` | fix | (e) Checkout flow only drives VTEX checkout ids: `engine/flows/checkout.ts:228-555`. (d) VTEX fixes in findings: `engine/flows/account-area.ts:134,232`, `engine/flows/adversarial.ts:380,487`. Also inherits the `e2e` items. |
| `baseline` | agnostic | — |
| `replay` | agnostic | Only via checks. |
| `accept` | agnostic | — |
| `list` | agnostic | — |
| `queue` | agnostic | Migration queue state plus GitHub PRs. |
| `plan` | fix | Only `plan audit`: (e) it locates sections by deco's `data-manifest-key` on prod (`commands/plan-audit.ts:152,177`) and derives keys from `sections/` paths (`migrate/site-index.ts:99`). Other subcommands are agnostic. |
| `studio` | agnostic | deco Studio task board: our service, not a site stack. |
| `cms` | adapter | VTEX Content Platform, by design. Chosen by calling the command; the tree comes from `@decocms/vtex-cms`. |
| `catalog` | adapter | Commerce catalogs. Source (VTEX) and target (Nuvemshop) are modules chosen by `--from` and `--to`; assets go through a deco TanStack sink. |
| `serve` | agnostic | Deprecated. Serves the HTML that `report` renders; the label issues are in the `report` row. |
| `timeline` | agnostic | Reads events and Claude Code transcripts; no site stack. |
| `usage` | agnostic | — |
| `agents` | agnostic | — |
| `time` | agnostic | — |
| `event` | agnostic | — |
| `question` | agnostic | — |
| `feedback` | agnostic | — |
| `lesson` | agnostic | Shared lessons are keyed by the source and target recorded in `migration.json`. |
| `knowledge` | agnostic | — |
| `loop` | agnostic | — |
| `budget` | agnostic | — |
| `watch` | agnostic | Watches Claude Code sessions; no site stack. |
| `workers` | fix | (b) Agent instructions are hard-coded: `workerPrompt` and `remoteWorkerPrompt`, `commands/workers.ts:58-77`. No stack assumption. |
| `site` | fix | (e) `site index` reads sections only from `data-manifest-key`/`data-section` (`commands/plan-audit.ts:702`) and derives deco keys from file paths (`migrate/site-index.ts:99`). Other stacks depend on captured selectors. |
| `task` | agnostic | Wakes an idle session by typing `/parity:resume` (`task/wake.ts:38`): a control command, not a prompt. |
| `chat` | agnostic | deco.chat thread: our service. |
| `card` | agnostic | — |
| `route` | fix | (e) Minor. `route check` hard-codes TanStack, Cloudflare and VTEX tokens among generic ones: `commands/route.ts:28,30,31,32` (`createServerFn`, `wrangler`, `VtexIdclientAutCookie`, `orderform`). |
| `design` | adapter | Figma as the design source, chosen by calling the command with a `.fig` or `--remote`. Not a site stack. |
| `intake` | fix | (d) Borderline. `detect` identifies the stack by evidence, but then suggests `tanstack-deco` for every other known platform: `intake/detect.ts:161`. That is a recommendation, not a fact. |
| `report` | fix | (d) Fixed Fresh/TanStack labels: `report/render.ts:882,1312`. (c) The Visual Diff prompt names deco's `registerSections()` as the usual cause: `report/visual-prompt-builder.ts:199`. |
| `compare` | agnostic | Deprecated alias of `baseline diff`. |
| `pr` | fix | (e) Inherited from `run`: mixed-stack default selectors (`engine/selectors.ts:478`). `commands/pr.ts` names no stack, but always requests the purchase journey. |
| `cache` | fix | (d) Report says prod is Fresh: `report/render.ts:1312`. (e) First-party CDN hosts are a fixed VTEX/deco list: `diff/cache.ts:111-115`. |
| `cache-gap` | fix | (e) Reads only the deco worker's `x-cache*` headers (`diff/cache-probe.ts:60-81`) and probes `/deco/invoke` (`commands/cache-gap.ts:720`). (d) Skip reason asserts deco v8 on any 404 (`:685-689`). |
| `loadtest` | fix | (e) Minor. Cache state comes only from the deco worker's `x-cache` values or `cf-cache-status` (`commands/loadtest.ts:112-124`); other CDNs read as unknown, not as a miss. |
| `vitals` | fix | (d) Its HTML report always labels prod Fresh and cand TanStack: `report/render.ts:882`. |
| `journey` | fix | (d) Fixed Fresh/TanStack labels: `commands/journey.ts:559-560`; VTEX quirk in help: `cli.ts:2236`. (e) Default selectors (`engine/selectors.ts:478`). Store-only by design. |
| `benchmark` | fix | (d) Fresh/TanStack in help (`cli.ts:2256,2263-2264`), console (`commands/benchmark.ts:88-89,315`) and throughout `report/benchmark-html.ts` (e.g. `:228-229,393-394,671-673`). (e) Default selectors. |
| `prompt` | fix | (c) States that prod is Fresh and cand TanStack on Workers (`report/prompt-builder.ts:47-48`) and lists deco/VTEX causes (`:89-96`), on any run. |
| `explain` | fix | (c) Inline prompt says every issue is from a deco migration: `commands/explain.ts:34`. Its system prompt is in `llm/`. |
| `summary` | agnostic | — |
| `css-trace` | fix | (d) Help says the diff is "between Fresh and TanStack sides" (`cli.ts:2356`). The code is plain CDP and works on any pair. |
| `css-modules` | agnostic | Scans a source tree for CSS Modules; exit 2 when there are none. The finding line also gives the remedy (`use styles[...]`), which is generic. |
| `console` | agnostic | — |
| `html` | agnostic | Resolves deferred sections by htmx attributes found in the page; no-op without them. |
| `check` | agnostic | Stack content only via checks. `content-freshness` is a deco-only case (`.deco/blocks`, `/.decofile`) chosen by name; its `--repo`/`--ref` options sit on the generic command. |
| `ab-detect` | agnostic | — |
| `heatmap` | agnostic | Box labels come from one shared list with stack attributes (`engine/box-tree.ts:76`); additive, with a structural fallback. Slice (e) candidate. |
| `section` | fix | (b) `--prompt`/`--all` writes agent instructions built in code (`diff/section-bundle.ts:184-189` and the closing "What I want you to do"). `--llm-summary` also says Fresh to TanStack, via llm. |
| `scenarios` | agnostic | Conditions only; some reasons mention cart and CEP (assumes a Brazilian store). |
| `ios` | agnostic | — |
| `pair` | agnostic | — |
| `cockpit` | fix | (b) Launches a headless agent with an orchestration prompt written in code (`server/cockpit-tasks.ts:407`, delivery rules in `deliveryRule`). Workflow judgement, not stack text. |
| `hub` | fix | (b) General chat system prompt written in code (`hub/general-chat.ts:60-71`). Workflow instructions, not stack text. |
| `mcp` | agnostic | Tool descriptions carry some workflow rules, e.g. settle globals first (`mcp/tools.ts:142`) and who may set `as-is` (`mcp/tools.ts:211`). Could move to a skill; no stack assumed. |
| `routes` | agnostic | — |
| `coverage` | agnostic | — |
| `readiness` | agnostic | Assumes a store in migration mode: login, purchase journey and "Checkout até o Pix" (`hub/readiness.ts:133-134`). Standalone QA applies the `qa` profile, so its VTEX checkout text shows here too. |
| `doctor` | agnostic | — |
| `golden` | agnostic | — |
| `state` | agnostic | — |
| `deps` | adapter | deco TanStack: compares TanStack pins with the installed `@decocms/tanstack`. Not selected by an argument; it reads `--dir` and exits 2 when the packages are absent. The generic name hides this. |
| `milestones` | agnostic | Assumes a store when none are declared: the default is home, plp, pdp, cart, checkout (`migrate/milestones.ts:23-25`). |
| `drift` | fix | (e) Always excludes `.deco` from the diff, whatever the source stack (`commands/drift.ts:21`, used at :299 and :310); help states it as general. Harmless on repos without that folder. |
| `browser` | agnostic | — |
| `deco` | adapter | deco CMS content, v7 source to v8 target; chosen by the command name plus `--into`/`--source`. |
| `capacity` | agnostic | — |
| `exec` | agnostic | Error-line patterns cover several toolchains and generic words; none is required. |
| `gate` | fix | (e) First-viewport sections use hard-coded `data-manifest-key` (`engine/first-viewport-probe.ts:50`), and crash matching uses CMS wrapper text (`diff/console.ts:44`). Other stacks fall back to landmarks and React messages. |
| `probe` | fix | (e) `--sections` defines a section by hard-coded `data-manifest-key` (`engine/probe-read.ts:37`). On other stacks only header, main, footer and nav are listed. Other modes are generic. |
| `inventory` | agnostic | Commerce by design (`--kind plp` or `pdp`). Cards found by image, link and price text; labels and colours are Portuguese/English. |
| `variance` | agnostic | — |
| `locate` | agnostic | Finds by `data-section` value or visible text; same shared label list as `heatmap` (`engine/box-tree.ts:76`). |
| `bench` | agnostic | Needs parity's own harness route on the target, or a selector on a live page. Shared label lists: `engine/box-tree.ts:76`, `engine/motion.ts:81`. |
| `states` | agnostic | Shared label lists as `bench`. Pairing-failure text advises that ported roots carry `data-section` (`commands/states.ts:1016`), parity's own labelling convention. |
| `overlay` | agnostic | Output on a shift includes a CSS remedy (`commands/overlay.ts:328`): judgement, but stack-free. Open detection includes daisyUI `.drawer-toggle` among generic signals; `--open` overrides. |
| `qa` | fix | (d) The backend-swap profile, for any backend, explains checkout by VTEX checkout-ui (`qa/profiles.ts:164`, :167). Other profiles are stack pairs chosen by `--kind`. Checklist templates assume a store. |
| `rerender` | fix | (e) Page regions use a hard-coded selector with `data-manifest-key` and `data-section` (`commands/rerender.ts:200`, :212). Generic fallback: header, footer, section. |
| `stress` | agnostic | — |
| `fix` | fix | (b) Deprecated alias of `section --all`; same prompt bundle (`diff/section-bundle.ts:184`). |
| `extract` | fix | (e) Section units and names come from hard-coded `data-deco-section` and `data-manifest-key` (`extract/detect-components.ts:466`, :509), beside generic heuristics. Default roles assume a store. |
| `capture` | fix | (b) Writes an agent prompt built in code (`migrate/prompt.ts:19-59`). (e) Any VTEX IO page gets a FastStore block map whatever `--target` says (`commands/migrate.ts:596`); same detection as `extract`. |
| `migrate` | fix | Deprecated alias of `capture`, same items. Subcommand `new` differs: it launches a session from an intake and types `/parity:migrate`; no stack assumed there. |
| `learned` | agnostic | Stats per detected platform; `validate` uses LLM selector discovery, via llm. |

## Checks

In a note, a line number with no file is in the check's own file.

| Check | Class | Note |
| --- | --- | --- |
| `http-status-parity` | agnostic | Compares HTTP status per captured page. |
| `console-errors-baseline` | fix | (e), minor. `diff/console.ts:34` minified React codes and `diff/console.ts:44` deco crash strings (`Section "X" crashed`, `SectionErrorBoundary`) sit in the generic classifier. Silent elsewhere, but only React/deco sites get precise classes. |
| `html-structural-diff` | agnostic | Sections come from the generic `data-section` attribute. Issue ids and field names say `deco`, and the text mentions "bundling da nova stack" without naming one. |
| `meta-seo-parity` | agnostic | Standard meta tags only. |
| `visual-regression-keyframes` | fix | (d) `checks/visual-regression.ts:575` says missing sections are "usually missing from registerSections() in `src/setup.ts`, or the CMS is not resolving those keys": a deco-on-TanStack cause, printed for any site with `data-section`. |
| `purchase-journey-flow` | agnostic | Store check, runs only when the flow ran. Selectors come from the engine (see `engine/selectors.ts`). One text guesses that the client never hydrated. |
| `network-summary-delta` | fix | (d+e) `checks/network-summary.ts:69-78` reports "Deco section renderizada em prod ausente em cand"; `diff/network.ts:58-59` counts `/_loader/` and `/deco/render` for every site. Silent without `x-deco-section`. |
| `web-vitals-mobile` | agnostic | Standard metrics. Passes through the Fresh/TanStack variant guard, which is neutral on other stacks. |
| `image-loading-health` | agnostic | Standard image state. |
| `banner-aspect-ratio` | agnostic | Banner chosen by width or by `data-section` name. |
| `cart-reveal-mode-divergence` | fix | (d) `checks/cart-reveal-mode.ts:192-195` lists "Causas comuns de divergência em migração Deco Fresh→TanStack" in every finding, whatever the stacks are. |
| `lazy-section-presence` | fix | (d+e) `checks/lazy-sections.ts:8` only knows `/deco/render` and `/_loader`; :65-66 and :85-93 give deco advice. A deco check with no detection gate: elsewhere it compares nothing, yet :128-133 returns `pass` with all pairs judged. |
| `seo-deep-audit` | agnostic | Turns the deco sitemap fallback off (:512, :686). Product JSON-LD is judged only when prod has it. |
| `cache-coverage` | fix | (e) `diff/cache.ts:110-115` treats only VTEX and deco CDN hosts as first-party; other platforms' CDNs count as third-party and drop out. `diff/cache.ts:139-140` hardcode `/_loader/` and `/deco/render`. |
| `search-presence` | agnostic | Skips without the search flow. If the flow runs on a content site with no search, single-site mode reports high. |
| `search-autocomplete` | agnostic | Skips without the search flow. |
| `search-results` | agnostic | Skips without the search flow. |
| `search-no-results` | agnostic | Check code is neutral, but its input is a page at hardcoded `/search?q=` (`engine/flows/search.ts:89`), wrong where search lives on another path. |
| `cart-interactions-flow` | agnostic | Store check. The VTEX seller-code text (:164) only appears when the flow's platform gate matched (`engine/flows/cart-interactions.ts:775`); it is adapter material living in a generic check. |
| `not-found-parity` | agnostic | Unknown URL status and content. |
| `cookie-cep-modal-cls` | agnostic | No stack. Assumes a Brazilian store in wording: :42 guesses a cookie/CEP banner as the cause of the shift. |
| `click-blocker-parity` | fix | (d), minor and borderline. `checks/click-blocker-parity.ts:165` gives as "Typical cause" a drawer that "a signal kept closed in the source" mounts open: Preact-signals vocabulary. The measurement is neutral. |
| `fixed-style-parity` | fix | (d) `checks/fixed-style-parity.ts:413` says "Tailwind v3 -> v4 renames ... are the usual cause" on every finding, with no check that either side uses Tailwind. |
| `first-viewport-ssr` | agnostic | Names no stack, but :220 prescribes a fix (lazy section, eager, fallback) in deco terms. Sections need `data-manifest-key`; other sites are judged by landmarks only (`engine/first-viewport-probe.ts:50`). |
| `pdp-gallery-related` | fix | (e) `checks/pdp-gallery-related.ts:9-10` mix VTEX IO and FastStore markup into generic patterns; `checks/lib/product-evidence.ts:4,9,10` hold a fixed product URL shape, a deco marker and a VTEX marker. Single-site :47-53 raises critical when a gallery merely has other class names. |
| `footer-links-health` | agnostic | Link status only. |
| `login-flow` | agnostic | Text is neutral; the expected platform login comes from the declared target (:170). Mode detection only knows VTEX (`engine/login/mode.ts`), so other hosted logins read as site-code or unknown. |
| `sweep-flows` | fix | (d) Prints the probes' `suggestedFix` (:102). Stack-specific texts to change: `engine/flows/account-area.ts:134,232` (VTEX cookie, VTEX ID) and `engine/flows/adversarial.ts:380,487` (orderForm). |
| `picture-missing-dims` | agnostic | Selects the standard `picture` element; the text writes it `<Picture>`, like a component name. |
| `plp-pagination` | fix | (e) `checks/plp-pagination.ts:351,363` recognise products only by `/p` and `/products/` hrefs, and :389 assumes `?page=N`. Other URL shapes read as no products. Skips on content profile. |
| `pdp-breadcrumbs` | fix | (e) `checks/pdp-breadcrumbs.ts:7` recognises a PDP only by `/p` or `/product(s)/`. Other shapes such as `/produto/` or `/produtos/` are not checked. |
| `plp-sorting` | fix | (e) `checks/plp-sorting.ts:222` tries three platform sort params, one of them VTEX `orderBy=OrderByPriceASC`, on every site; `checks/lib/plp-sort-order.ts:25,31` assume `/p` or `/products/`. (d), minor: :105 guesses "dropped in the migration". |
| `plp-controls` | agnostic | Drives visible filter and sort controls. The PDP path pattern is in `engine/flows/plp-controls.ts:479`. |
| `datalayer-diff` | agnostic | GA4 event vocabulary; skips when no events. |
| `spa-navigation-flow` | fix | (d) `checks/spa-navigation-flow.ts:113-114` blames "site-globals/sections carregados apenas no primeiro render", a deco cause. Its section signal comes from deco markers in `engine/flows/spa-navigation.ts:63,195,199`. |
| `serverfn-hover-flood` | fix | (d+e) `checks/serverfn-hover-flood.ts:56-57` blames TanStack Start `preload="intent"`; `checks/lib/serverfn-flood.ts:13` defaults to `_serverFn` everywhere, so other stacks count zero and pass. Pattern is overridable in rc, not by detection. |
| `serverfn-error-body` | fix | (e) Text is factual, but the calls it reads are chosen by `engine/error-body.ts:16` (`/deco/invoke`, `/live/invoke`, `/_serverFn`, `/api/`). GraphQL or other endpoints are unread, and that still passes. |
| `favicon-parity` | agnostic | Standard icon links. |
| `font-parity` | fix | (e) `checks/font-parity.ts:137-138` is one fixed list of VTEX, deco and Shopify asset hosts applied to every site. (d), minor: :59 says "Verifique o app.css". |
| `content-structure` | agnostic | Editorial pages; skips otherwise. |
| `ssr-no-js` | fix | (d) `checks/ssr-no-js.ts:57` tells every site to use `export const neverDefer = true` or a LoadingFallback, which exist only in deco. |
| `nav-links-health` | agnostic | Link status only. |
| `redirects-parity` | agnostic | Redirect status and target. |
| `url-compat-sweep` | agnostic | Turns the deco sitemap fallback off (:37). |
| `third-party-scripts-parity` | agnostic | Vendor list is analytics and marketing vendors, not site stacks. |
| `analytics-beacon-parity` | agnostic | Same: analytics vendors only. |
| `section-order-parity` | fix | (d) or (e). Uses `data-section`. When a side has none it skips the pair (:35) and still returns pass, so on many sites it passes having compared nothing. |
| `link-target-content` | agnostic | :187 gives generic advice about the data source. |
| `missing-cta` | agnostic | Unsure: :17-18 and :79-87 read visibility from Tailwind/Bootstrap utility classes in static HTML, so other CSS conventions are not understood. Button words are Portuguese and English. |
| `checkout-panels` | agnostic | Parsing is by label, but amounts are read only as `R$` (:22). Its input exists only where the VTEX-shaped checkout flow succeeds (`engine/flows/checkout.ts`). |
| `a11y-structure` | agnostic | Standard HTML and ARIA. |
| `scenario-page-health` | agnostic | Skips without a scenario. |
| `inapp-arrival` | agnostic | Skips without a scenario. |
| `slow-network-ux` | agnostic | Skips without a scenario. |
| `reduced-motion-respect` | agnostic | Skips without a scenario. |
| `returning-visit` | agnostic | Skips without a scenario. |

## Engine

Only files with something to say, out of the 113 behind the commands and checks (`engine/`, `diff/`, `audit/`,
`learned/`, `extract/`). 49 were read in full. The other 64, the largest included (`engine/collect.ts`,
`engine/benchmark.ts`, `engine/flows/purchase-journey.ts`, `engine/flows/shared.ts`), were searched for stack names,
product URL shapes and cause-or-fix wording, and the hits were read. An assumption that uses none of those words
could be missing here.

| File | Class | Note |
| --- | --- | --- |
| `engine/selectors.ts` | fix | (e) One list for all sites mixes deco (:21, :41), FastStore (:188, :288, :334, :361) and VTEX (:208, :217, :229, :287, :333, :352, :360) selectors. `selectorsFor` (:462) already receives `platform` but uses it only for learned selectors. |
| `engine/variant.ts` | adapter | Fresh and TanStack builds, recognised by page markers and headers (:21-30). Other stacks give `unknown`, so the guard stays silent. |
| `engine/error-body.ts` | fix | (e) :16 and :79 hardcode deco `/deco/invoke`, `/live/invoke` and TanStack `/_serverFn` beside `/api/` as the only calls inspected on any site. |
| `engine/run-context.ts` | fix | (d) :133 explains a noindex candidate with "deco marca noindex fora do domínio de produção" for any staging host. |
| `engine/collect.ts` | fix | (e), minor. :522 reads the `x-deco-section` header on every site. :1182 infers cache hits from `cf-cache-status` or `x-cache` only, so other CDNs' cache headers read as misses. |
| `engine/first-viewport-probe.ts` | fix | (e), minor. :50 sections are found by deco's `data-manifest-key`; other sites fall back to header/main/footer landmarks, so the reading is much coarser. |
| `engine/probe-read.ts` | fix | (e), minor. :37 same hardcoded `data-manifest-key` as the first-viewport probe, same landmark fallback. |
| `engine/box-tree.ts` | fix | (e), minor. :76 `LABEL_ATTRS` mixes FastStore `data-fs-section` and deco `data-manifest-key` into the generic label list. |
| `engine/motion.ts` | fix | (e), minor. :81 same `LABEL_ATTRS` list as box-tree. |
| `engine/menu-audit.ts` | fix | (d), minor. :287 and :309 guess causes in CMS/loader terms ("query/coleção errada no CMS, ou o loader da listagem falhando"). (e) :127 product paths are `/p`, `/product(s)/`, `/produto`. |
| `engine/sitemap-discover.ts` | fix | (e) :45-60 classify pages by platform URL shapes for every caller. Assumes a store: :60-62 calls any one-segment path (such as `/about`) a PLP, which misfires on content sites. |
| `engine/selector-discovery-pass.ts` | fix | (e) :56 finds the first product only through `/p` or `/products/` hrefs. |
| `engine/benchmark.ts` | fix | (e) :811, :1139 and :1619 accept a product only when the path ends in `/p`; :1121 parses one VTEX reference pattern to find variants. On stores with other URL shapes the PDP steps cannot find a product. |
| `engine/login/mode.ts` | fix | (e) "Platform" login means VTEX only: hosts :60, runtime :96-97, vtexid frame :102, assets :127, headers :145-146. Shopify, Nuvemshop or Wake hosted logins become `site-code`, `none` or `unknown`. |
| `engine/login/session.ts` | fix | (e) :29 checks the session at VTEX `/api/sessions`; elsewhere it is undefined, so :185 reports that no session opened and account creation always fails. :62 matches `vtexid` responses. |
| `engine/flows/account-area.ts` | fix | (d) :134 names the `VtexIdclientAutCookie` cookie and :232 "logout do VTEX ID" as the fix. (e) :41 a VTEX logout URL in the generic selector list. |
| `engine/flows/adversarial.ts` | fix | (d) :380 and :487 tell any store to fix its "orderForm" handling. (e), minor: :599 `?skuId=` and :603 `/p` probe URLs are VTEX/deco shapes. Store probes are dropped on content profile. |
| `engine/flows/checkout.ts` | fix | (e) A VTEX checkout driver with no platform gate, only `checkout.enabled`: :228, :236-239, :290, :358, :423, :433, :481. Elsewhere it ends inconclusive; (d) :247 then says "não é o VTEX padrão?". Should be a VTEX adapter. |
| `engine/flows/checkout-panels.ts` | agnostic | Reads visible text, no selectors. Amounts are recognised only as `R$` (:24), labels mostly in Portuguese. |
| `engine/flows/cart-interactions.ts` | adapter | Generic flow holding one VTEX probe (seller code), gated by detected platform `vtex` or `vtex-fs` (:775). Other platforms record a skipped note. |
| `engine/flows/cart-helpers.ts` | fix | (e) VTEX `orderForm` calls (:35, :394, :904), VTEX markup (:622-623, :631-636) and FastStore attributes (:637-638) are in generic lists. Generic cart paths are also present, so other stores partly work. |
| `engine/flows/shared.ts` | fix | (e), minor. :953 FastStore and :955 VTEX product-title selectors in the generic list. :377 product path shapes only rank candidates, never reject. |
| `engine/flows/simple.ts` | fix | (e) :113 falls back to TanStack's `_serverFn` pattern on every site; :413 and :417-418 put deco and VTEX card selectors in the generic product count. |
| `engine/flows/search.ts` | fix | (e) :89 hardcodes `/search?q=` for the no-results and fallback steps, and :574 `/search`. Stores whose search lives elsewhere are judged on a wrong page. |
| `engine/flows/plp-controls.ts` | fix | (e) :479 recognises product links only by `/p` or `/product(s)/`. |
| `engine/flows/purchase-journey.ts` | fix | (e), minor. :1338-1339 look for deco `data-manifest-key` product sections first, then fall back to `main`. |
| `engine/flows/spa-navigation.ts` | fix | (e) :63, :195 and :199 count sections through deco attributes, URLs and the `x-deco-section` header. Without them both counts are 0 and :469 reports section parity as ok, having compared nothing. |
| `diff/cache-probe.ts` | adapter | Reads the deco worker's cache headers (:60-81). Used by `cache-gap`; not chosen by detection, but absent headers give `unknown`, not a verdict. |
| `diff/cache.ts` | fix | (e) :110-115 VTEX and deco CDN hosts are first-party for every site, other platforms' are not; :139-140 `/_loader/` and `/deco/render` count as API. |
| `diff/console.ts` | fix | (e), minor. :34 React error codes and :44 deco section-crash strings in the generic console classifier. |
| `diff/network.ts` | fix | (e) :58-59 count `/_loader/` and `/deco/render` calls, and :56 deco section headers, inside the generic summary. |
| `diff/sitemap.ts` | fix | (e) :93 and :167-184 request deco's `/live/invoke/website/loaders/pages.ts` on any site with no sitemap URLs, unless the caller passes `decoFallback: false`. Harmless 404 elsewhere, but not detected first. |
| `learned/platform.ts` | adapter | The platform detector itself; neutral `custom` fallback. Risks: :136 `fs-` classes also match Bootstrap's `fs-5`; :149 over three `data-section` means deco; :41 an unrecognised store gets the content profile. |
| `audit/console.ts` | fix | (d) :106-109 hydration hint says "Causas comuns no Deco: useDevice()..." and prescribes React fixes for every site. |
| `audit/vitals.ts` | fix | (d) :83-84 TTFB hint advises "cachear responses no edge (Cloudflare)" and "warm up workers" for every site. The other hints also list causes and fixes, without naming a stack. |
| `extract/loader-props.ts` | adapter | deco only: reads `.deco/blocks.gen.json` from the directory given to `cache-gap`; :46 error text says so. Never applied to a live site by itself. |
| `extract/detect-components.ts` | fix | (e), minor. :466 `data-deco-section`, :501 htmx attributes and :509 `data-manifest-key` naming are built into the generic detector. Header/footer/carousel heuristics still work elsewhere. |

## Not covered

- `packages/cockpit` (the React app) and the plugin's own `skills/` and `agents/`. The base skills are judged in (c).
- `parity cms` and `parity catalog` are classified from how parity mounts them. Their code is in
  `@decocms/vtex-cms` and `packages/catalog`.

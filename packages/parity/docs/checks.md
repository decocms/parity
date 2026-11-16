# Checks reference

Every check `parity` runs, what it catches, and when it fires.

The **Module** column is the `--only`/`--skip` scoping key for `parity run` —
see [Module selection](./cli.md#module-selection---only---skip---why) in the
CLI reference, or run `parity list modules` for the same mapping from the
check-name side.

| Check                         | What it catches                                                        | Module |
| ----------------------------- | ---------------------------------------------------------------------- | ------ |
| HTTP status parity            | Routes that 404 / 500 in cand but worked in prod. A capture that never got an answer (status 0, a timeout) is not a status: one inconclusive `http-status:not-captured:<page>` finding naming the side, not counted as compared, and the check is `warn`, never `pass`. Other pair-diffing checks without an HTML guard (console, network, web vitals, redirects, third-party scripts, analytics beacon) withhold such a pair the same way (`checks/lib/captured.ts`) | seo |
| Sweep flows (`sweep-flows`)   | `parity sweep` probes — account area (session, reload, logout), adversarial inputs (XSS search, absurd pagination/quantities, malformed URLs, double add, history nav, invalid forms), VTEX checkout to Pix. Each probe writes its own verdict: `bug` → issue with severity + reproduction; `inconclusive` (selector not found) → counted as "não verificado", never filed. Skips outside a sweep | e2e |
| Console errors                | New hydration mismatches, failed fetches, JS exceptions. `[hydration]` means React's own hydration message (or minified #418/#423/#425), nothing looser; a section/component crash caught by an error boundary (`Section "…" crashed`, `SectionErrorBoundary`, "The above error occurred in the <X> component") is `[section-crash]` — critical like hydration, summary names the section and the thrown error, and a quoted `file:line` is flagged as capture-time build (possibly stale) | console |
| HTML structural diff          | Section / structural-tag counts drifting beyond tolerance (image-count deltas are demoted to low+inconclusive with a unique-src count, since deferred-vs-SSR render strategies and carousel clones make raw `<img>` counts unreliable — #252) | html |
| **Content structure** | Páginas editoriais (políticas, termos, institucionais): compara **estrutura**, não prosa — parágrafos, quebras de linha, trechos em negrito e links. Pega a migração que acerta as palavras e perde a marcação, invisível para um diff de caracteres. Conta negrito por intenção renderizada, não por tag: o VTEX IO emite `<span class="b">`, não `<strong>`. Não é check de estilo — para isso, `parity section --computed-styles` | html |
| Meta / SEO parity             | `<title>`, `<meta description>`, canonical, og:*, twitter:*, JSON-LD   | seo |
| **Visual diff (heatmap engine)**  | Every differing region on a sampled page, named by element + property + px (`rect.offsetY 572 → 590`), plus sections missing from cand's DOM. Deterministic — the `parity heatmap` engine (zero-tolerance pixel diff, prod's own motion masked, box-tree attribution), no LLM, so two runs on the same pages report the same findings. Per page/viewport verdict is `pass`, `diffs`, or `failed` — `failed` means the page was **never actually compared** (different sizes, fonts loading, too much motion in prod), never a pass. Same width + different height is filed as a real, severity-scaled `visual:height` finding; the other reasons are inconclusive. See `docs/cli.md` → Visual Diff tab for the severity rule | visual |
| Purchase journey              | Home → PLP → PDP → CEP → cart → checkout completes in both. On mobile the category step opens the hamburger menu first; login/account/cart links are never taken as the category (#478) | e2e |
| **PLP pagination**            | Interactive next-page / load-more / infinite-scroll all work in cand; fetch-based `?page=N` fallback for classic paginated PLPs. Only ever probes a PLP — the page a flow navigated to, else a PLP among the `--pages` pairs, else a category link discovered on the home; never the home, a PDP or `/login`. With none it is `skipped` with the reason, not a "pages repeat" failure (#478). `PLP sorting` uses the same resolution | seo |
| Network summary               | Request count / bytes / cache hit rate                                 | network |
| Web Vitals                    | LCP, FCP, TTFB, INP, CLS — mobile + desktop                            | vitals |
| Image loading health          | Missing alt text, no srcset, broken `<img>`                            | html |
| Lazy section presence         | Deco `/deco/render` and `/_loader/*` routes responding; downgrades to low+intentional-eager when cand renders everything inline by design | html |
| **Banner aspect ratio**       | Hero/banner images keep the same aspect ratio prod vs cand (CLS/crop regressions) | visual |
| SEO deep audit                | robots.txt, sitemap, noindex regressions — plus absolute gaps surfaced even when both sides share them: `seo:sitemap-absent` (neither serves `/sitemap.xml`), `seo:robots-no-sitemap-directive` (robots.txt has no `Sitemap:`), `seo:llms-txt-absent` (no `/llms.txt` for AI crawlers). The migration is the moment to fix these. | seo |
| **Lighthouse category scores** | `parity vitals` (Lighthouse mode): flags any category (performance/accessibility/best-practices/seo) where cand scores below prod — enforces parity-or-better, not just performance | a11y/perf/seo |
| **Lighthouse opportunities** _(#264)_ | `parity vitals` (Lighthouse mode): the actionable audits Lighthouse already computes — render-blocking resources, lazy-loaded LCP image, unused preconnect, unused JS/CSS, `font-display`, `legacy-javascript`… — as issues, severity from the estimated savings (≥500ms high, ≥200ms medium, below that counted but not filed). An audit prod does not trigger, or wastes ≥200ms less time on, is flagged as introduced by the migration | perf |
| **Navegação agêntica** _(#264)_ | Composite for AI-agent navigability: agent-accessibility tree audits (`button-name`, `link-name`, `label`, `image-alt`, `aria-*`) + `/llms.txt` quality (llmstxt.org shape). Passed/total tally in the Vitals tab | a11y/seo |
| Cache coverage                | Cache hit rate, opportunities to cache                                 | cache |
| **Search presence**           | Search input reachable from home in both                               | e2e |
| **Search autocomplete**       | Typing reveals suggestions; cand keeps parity with prod                | e2e |
| **Search results**            | Same keyword returns comparable product counts                         | e2e |
| **Search no-results**         | Unicode garbage term shows empty state, doesn't match products         | e2e |
| **Cart interactions**         | Multi-item add / increment / decrement / set-qty-input / cart persistence across reload / coupon (invalid + optional valid) / VTEX seller-null probe / remove all behave in cand | e2e |
| **404 parity**                | Invalid URL returns 404 (no catch-all 200 in cand)                     | seo |
| **Cookie/CEP modal CLS**      | Modals don't introduce layout shifts >0.1 in cand                      | visual |
| **PDP gallery + related**     | Image gallery + "Related products" shelf still render                  | e2e |
| **PDP breadcrumbs**           | Breadcrumb trail (markup or JSON-LD `BreadcrumbList`) still renders on PDP | e2e |
| **PLP sorting**                | A sort query param (`?sort=`/`?orderBy=`) actually reorders products in cand like it does in prod | e2e |
| **Footer links health**       | Institutional links (privacy, contact, etc.) aren't broken in cand     | seo |
| **Login flow** _(opt-in)_     | Valid credentials log in; invalid ones show a clear error              | e2e |
| **Picture missing dims**      | Static CLS detector — `<picture>` without explicit width/height        | html |
| **Cart reveal mode**          | prod/cand cart-reveal markup intent matches                            | e2e |
| **SPA navigation** _(M2.5, issue #54)_ | F5-load a category, click to another route (client-side, not `page.goto`), then verify the SPA-navigated render didn't drop CMS sections vs a plain F5 of the same destination; also flags hydration-classified console errors during the nav itself | e2e |
| **Server-fn hover flood** _(M2.5, issue #54)_ | Hovering ~8 product cards shouldn't fire more than a configurable budget (default 10) of `_serverFn`/preload-shaped requests — catches TanStack `preload="intent"` flooding the worker | e2e |
| **Favicon parity** _(issue #240)_ | Missing `<link rel=icon\|manifest\|apple-touch-icon>` vs prod, and a SHA-256 mismatch of the primary favicon (catches a favicon from a different site) | seo |
| **Font parity** _(issue #241)_ | prod loads web fonts and cand loads none → silent fallback to a system font (e.g. `Lato` declared but no `@font-face`) that a screenshot diff misses | html |
| **SSR / no-JS** _(issue #244)_ | Plain `fetch` (no JS) returns the SSR HTML; a near-empty body → content is client-only and the page is blank without JS (high CLS, broken SEO/a11y). Against a **localhost candidate** the finding is kept but marked `inconclusive` — several frameworks render client-side in dev, so it must be reconfirmed on a production build before counting as a defect (#292) | html |
| **Nav-links health** _(issue #247)_ | Dead same-page anchors (`#foo` with no matching `id`/`name`) and broken header/nav routes; prod-ok + cand-broken = high regression | seo |
| **Redirects parity**          | For every captured page prod redirects (`url` → `finalUrl`): cand still redirects (high if it serves the old path itself), lands on the same path (medium, inconclusive — both are valid redirects), and keeps the query params the shopper sent (`redirect:query-dropped`, medium — filters and `utm_*` attribution lost on the way, invisible in a screenshot). Only params from the requested URL that prod itself carried count, so a param prod's hop appends or prod also drops is never flagged. When prod redirected none of the captured pages the check is `skipped`, not `pass`. Not covered: 301 vs 302 — the capture records the final status, not each hop's | seo |
| **Third-party scripts parity** | Distinct third-party origins in captured network requests (GTM, pixels, chat widgets, …) present in prod but missing in cand, or new in cand | network |
| **Analytics beacon parity**   | Well-known analytics beacon URLs (GTM container, GA4 collect, Meta/TikTok/Pinterest pixels) firing in prod but not in cand — network-presence only, not a `dataLayer` event/payload diff | network |
| **Section order parity**      | `[data-section]` sequence, not just presence — a reorder with the identical section set is invisible to the existing presence-only `Set` diff in visual-regression | html |

All results are aggregated (optionally via Claude) and ranked by severity. Each issue includes screenshots, reproduction, and a suggested fix.

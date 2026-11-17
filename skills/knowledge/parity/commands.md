# Parity command reference (for the migration loop)

Grounded in `packages/parity/docs/cli.md` + docs.deco.cx/v2/en/parity/performance.
The `parity-specialist` picks ONE of these per turn; the `runner` executes it.

## The fork that matters: `run` vs `e2e`

- **Have prod AND a candidate?** → `parity run` — a prod↔cand **regression diff**.
  This is the default in the migration loop (prod is the source of truth).
- **Only the migrated build, no prod baseline to diff?** → `parity e2e --url` —
  single-site functional validation (flows + checks, absolute criteria). Use it
  for a quick "does the candidate actually work?" health check.
- Never fake single-site with `parity run --prod X --cand X` — it self-diffs and
  wastes a run. `run` now rejects a missing `--prod`.

## The other fork: which component instrument

Three commands touch a single component and they are not interchangeable. Picking
the wrong one costs a full capture and a round of "is it the component or the
page?".

| Question you have | Command | What it gives you |
| --- | --- | --- |
| *Which components exist on this site?* | `parity capture` | Inventory. Detects components across the sitemap and writes `migration-plan.json` — the contract the whole migration runs on. Run once per site, resumable. |
| *Same, but I only want one page's components, no plan* | `parity extract` | Same detection engine, single snapshot, no plan and no theme. Narrower; prefer `capture` unless you explicitly do not want a plan. |
| *Is this pixel-identical to prod?* | `parity heatmap` | The gate. Zero tolerance, every viewport from mobile to 2560px, no LLM. Answers `identical` / `differs` / `inconclusive` — and `inconclusive` (different sizes, selector matched ≠1, fonts not loaded, prod not stable against itself) is **not** a pass. Each hotspot comes back named: which element, which property, how many px. |
| *Why does THIS component look different?* | `parity section` | Compares one selector on both sides **where the site puts it** — HTML diff, screenshots, computed styles, heatmap, and with `--prompt` a bundle the `fixer` reads. |

**`heatmap` decides, `section` explains, `capture` discovers.** Gate a loop on
`heatmap`; reach for `section` once it has told you something is wrong.

**`capture` discovers, `section` compares.** If you already know which component
is wrong, you want `section`; running a capture to answer that is minutes spent
to re-learn what the plan already says.

The confounder to know about: `section` measures the component **on a loaded
page**, so a difference can be the component, or a lazy image above it that had
not loaded, or a carousel on slide 2, or a cookie banner shifting everything
down. When a `section` delta does not reproduce between runs, suspect the page
before suspecting the component.

## `parity run` — the main loop command

```
parity run --prod <prodUrl> --cand <candUrl> --visual-pages 5
parity run --prod <prodUrl> --cand <candUrl> --pages-file <path>   # cross-path pairs
```

- `--pages-file` — one `prod->cand` pair per line (see parity-validation SKILL);
  needed when a PDP/PLP lives at a different path on cand.
- `--visual-pages N` — how many pages get the visual diff (heatmap engine: pixel + box-tree diff, no LLM). Default 5.
- `--only <modules>` / `--skip <modules>` — scope the ~30 checks by module
  (`e2e`, `visual`, `vitals`, …); `--why "<reason>"` records the scope.
- `--preset smoke` for a fast pass, then `--preset full` when smoke is clean.
- Score: `parity-output/runs/<id>/report.json` → `verdict.score` / `verdict.status`.

## `parity section` — one component (porter self-check)

```
parity section --prod <prod+path> --cand <cand+path> --selector '<sel>' --prompt
parity section ... --selector '<prodSel>' --cand-selector '<candSel>' --prompt
parity section ... --selector '<sel>' --box-tree
```

Focused HTML + screenshot + computed-style diff of a single section. `--prompt`
emits a `*-bundle.json` + `*-prompt.md` the `fixer` reads directly. Use
`--cand-selector` when the ported component's selector differs.

**`--box-tree` when the component "looks a little off".** Walks the whole
subtree on both sides and prints numeric deltas, biggest first:

```
header>div[0]         margin-top    32px → 24px    -8
header>div[0]         justify-self  center → start
header>div[1]>img[0]  object-fit    cover → contain
```

Reach for this instead of another screenshot round. A screenshot pair tells you
something is wrong; this tells you what and by how much, deterministically and
with no LLM call. It is the difference between "the top margin is wrong" and a
line a `fixer` can act on. 1px differences are dropped as rounding noise.

## `parity bench` — one component, isolated

```
parity bench --component <Name> --prod <source harness> --cand <target harness> --props <file>
parity bench --component <Name> --prod <live url> --prod-selector '<sel>' --cand <target harness>
```

The tightest loop available to a `porter`: mounts the component alone at
`/__parity/bench`, runs the box-tree and motion diffs on it, and with
`--fail-on-diff` exits 1 until it is clean. Seconds per run, so it is the check
to use WHILE writing a component rather than after.

It needs the harness route in the target —
`skills/knowledge/parity/bench-harness.md` has the contract and a reference
implementation. Without it, fall back to `parity section --box-tree` on the real
page and accept that a difference may be the page rather than the component.

Feed it real props from the source CMS, not placeholders: a component fed
placeholder content converges on placeholder layout.

## `parity states` — hover, focus and animation parity

```
parity states --prod <prod+path> --cand <cand+path> --selector '<sel>'
parity states ... --selector '<prodSel>' --cand-selector '<candSel>' --json
```

Reach for this the moment the feedback is about *behaviour* rather than layout —
"the hover is different", "the menu animation is gone", "it feels instant now".
`--box-tree` compares the resting frame; this compares what the component does.

Two signals. **Declared motion**: transitions and animations as longhands per
interactive element, plus the resolved `@keyframes` bodies (names are NOT
compared — they differ across stacks by nature; the steps are). **Hover
effects**: hovers each interactive element, re-reads the box tree, and reports
which effects prod has that cand lost:

```
LOST    hdr>nav[0]>a[2] (Sale) — prod moves [background-color, color] on hover; cand moves nothing
```

Exits 1 on a lost effect or any motion finding, so it can gate a page's closure.

## `parity locate` — is this the same element on both sides?

```
parity locate --prod <url> --cand <url> --label 'S/S Rio' --viewports mobile,tablet,desktop
```

Finds an element by `data-section` value or by the text it starts with, on both
sides, and prints the box, the type and **the node it matched on each side**.
Refuses when either side has more than one candidate rather than taking the
first.

Use it before reporting any "X is offset by Npx" finding. The hand-written
version of this measurement — query all elements, filter by text, take
`[0]` — matched an inner card on one side and an outer `<section>` on the other
and produced a 219px offset that did not exist. A measurement whose subject is
unstated cannot be checked, so this command always names it.

Exits 1 when a label could not be located on both sides.

## `parity benchmark` — navigation-timing sign-off

```
parity benchmark --prod <prodUrl> --cand <candUrl>
parity benchmark --prod ... --cand ... --plp /novidades --viewports mobile,desktop --open
```

Warm before/after story (home → PLP → paginate → PDP → shelf), click→first
product-image timing, single shareable HTML. The final gate once the score is
near target. Flags: `--plp <path>` pins the category, `--warmup-runs` (2),
`--measured-runs` (3), `--no-vitals` skips Lighthouse.

## `parity vitals` — Web Vitals across many pages

```
parity vitals --prod <prodUrl> --cand <candUrl> --limit 10           # real (Lighthouse, default)
parity vitals --prod <prodUrl> --cand <candUrl> --urls /p --no-lighthouse   # fast iteration
```

LCP/FCP/TTFB/TBT/CLS across N pages. **Measures via Lighthouse by default**
(Slow 4G + 4× CPU — matches PageSpeed) and returns actionable `opportunities`
(→ `vitals.json`, `report.json` `lhOpportunities`) for `perf-optimizer`. ~40s/page.
`--no-lighthouse` = fast warm Playwright collector (~5s/page, unthrottled, NO
opportunities — iteration only, NOT PageSpeed-comparable). `--lighthouse-concurrency`
tunes the (low) Lighthouse parallelism; `--runs` (median), `--concurrency` (Playwright
phase), `--viewports`. Page discovery falls back to the deco pages loader when a
site ships no `sitemap.xml`. Fast-sweep to localize, then a scoped real pass to confirm.
Lighthouse mode also captures the other three category scores (accessibility/
best-practices/seo, prod-vs-cand chips + `lighthouse-scores` check that flags any
category worse than prod — "equal or better") and a **Agentic Navigation** composite
(agent-accessibility audits + llms.txt quality) in the Vitals tab.

## `parity cache` — CDN cache opportunities (cand-side)

```
parity cache --cand <candUrl> --limit 30
parity cache --cand <candUrl> --cand-only
```

Fast crawl grouping requests by caching opportunity — catches a migrated build
shipping uncached assets. `--cand-only` skips the prod comparison.

## `parity cache probe` — what breaks the worker's cache key (cand-only)

`parity cache-gap` is a deprecated alias for this (issue #415) — still works,
prints a warning naming `cache probe`.

```
parity cache probe --url <candUrl> --limit 20
parity cache probe --url <candUrl> --dir <repoPath> --loaders --limit 0
```

`--pages` is always a list of paths everywhere in parity (`run`/`audit`/
`extract`/`capture`); `cache`/`cache probe` take the page COUNT via `--limit <n>`
instead (`--pages <n>` still works there but is deprecated — see issue #413).

Repeated-request probe over plain HTTP, no browser. Three phases: measures the
edge hit rate per route; then re-requests each proven-hitting route decorated
with `utm_source` / `gclid` / `srsltid` / `skuId` / an unlisted control param
**without priming it** — a HIT means the param was normalized away, a MISS means
it earned its own entry, i.e. a key leak; then POSTs real block props to
`/deco/invoke/<loader>` to size each loader's cached entry.

Different question from `parity cache`, which asks whether static assets are
cacheable by the browser/CDN.

Key flags: `--dir` (unlocks the loader phase from `.deco/blocks.gen.json`),
`--settle <ms>` (raise it if everything reads MISS — the worker stores inside
`ctx.waitUntil`), `--max-requests` (hard ceiling), `--deep`, `--samples`,
`--decorations`, `--loader-limit`, `--loader-cache-bytes`.

Exit codes: `3` budget exhausted (partial report), `4` a deploy changed the build
hash mid-run (every entry invalidated — rerun).

Read `<runDir>/cache-probe.json`. Its `verdict.score` is NOT a parity score.

## `parity audit` — single-site absolute checks

```
parity audit --url <url>
```

Console + vitals + SEO + images on ONE url, no comparison. Lighter than `e2e`
(no functional flows) — a quick pre-launch/absolute sanity check.

## Reading the result

`parity-output/runs/<latest>/report.json`:
- `verdict.score` (0–100), `verdict.status` (`pass|warn|fail|inconclusive`; inconclusive = too little judged, see `verdict.notJudgedInScope`)
- `topIssues` (one per root cause, by severity then breadth; first 5 actionable), `visualDiff.parityOk` (bool)

Score bands: <60 significant gaps · 60–79 drift · 80–94 fine-grained · 95–97
target · ≥97 benchmark sign-off.

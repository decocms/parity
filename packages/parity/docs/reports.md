# Reports

CSS and JS are always inlined. Whether **screenshots** are inlined too — and so whether the
`.html` file is safe to email or drop on a static host by itself — depends on which command wrote
it:

| Output | Written by | Shape | Self-contained? |
| --- | --- | --- | --- |
| `runs/<runId>/report.html` | `parity report <runId>` (on demand, from `report.json`), `parity run --html`/`--open`, `parity audit` | Dashboard, sidebar + tab per module. Light and dark themes in the deco palette: follows the OS preference until the reader picks one (`t` or the header button, saved in `localStorage` as `parity-theme`) | **No** — screenshots/heatmaps are `<img src="screenshots/…">` relative paths (`src/report/render.ts`, `src/report/issue-html.ts`); share the whole `runs/<runId>/` directory, not just the file |
| `runs/<runId>/report.html` | `parity benchmark` | Light editorial page, viewport tabs, PT/EN toggle | Yes — screenshots are base64 data URIs (`src/report/benchmark-html.ts`) |
| `<outDir>/report.html` | `parity capture` | Light card stack: theme, assets, block mapping, per-page inventory | Yes — screenshots are base64 data URIs (`src/migrate/exporters/html.ts`) |
| `runs/<runId>/deck.html` | `parity report <runId> --deck` | Presentation deck: one topic per full-viewport page, advanced sideways | Yes — carries no screenshots at all, just text/metrics (`src/report/deck-html.ts`) |

Distinguish a `run` report from a `benchmark` report by the `<title>`.

## `parity run` writes `report.json` only

Agents read `report.json`; the HTML is for a person, and a full run's was 17 MB. So `parity run`
writes it only with `--html` (or `--open`) and otherwise prints `parity report <runDir>`. That
command (and `--section <tab>` without `--json`, and `parity serve`) renders `report.html` from
`report.json` the first time it is needed and keeps it; an existing `report.html` is never
re-rendered, since `benchmark`/`vitals`/`cache` write theirs with other renderers.

The Network tab draws at most 120 waterfall bars per page (earliest first) and its request table
shows at most 500 rows (non-cache-hits first, heaviest first),
under a header that keeps the real request count. The full list stays in `report.json`:
`parity report <runId> --section network --json`.

## `report.json` does not keep raw page HTML

`flowCaptures[].pages[].html` is only kept in memory while checks run (html-structural,
meta-seo, image-health, …); `writeRunReportJson` strips it before writing `report.json`
to disk. A full run's raw HTML across ~96 pages was ~88 MB, 95% of the file, and no
reader — `report`, `prompt`, `explain`, `compare`, `report.html` itself — ever read it
back. Need a page's raw HTML? Capture it standalone with `parity html --url <url>`.

## `--record`: a replayable copy of what the checks saw

`report.json` cannot re-run the checks: it has no HTML, no visual-pass captures and the prod
`-repeat.png` noise floor is deleted after judging. `parity run --record <dir>` saves the real
input instead, at the seam right before `runAllChecks`:

```
<dir>/
  context.json   formatVersion 2: the four capture arrays in original order, the resolved rc,
                 ignore, viewports, candIsProduction, visualProbes as an ordered [key, probe]
                 list, missingFiles, omittedArtifacts, and `packed`: where each page's documents
                 and box tree are (`prodPages.3.html` -> files/0007-html.gz)
  files/*.gz     each page's rendered and server HTML and its box tree, equal ones once; read
                 when a check asks for them
  fetch.json     the fetch() calls the live-fetching checks made (method, URL, status, response
                 headers, body as text or base64, thrown network errors); written after the checks
  fetch/*.gz     the body of each of those answers over 64 KB
  files/NNNN-*   every referenced screenshot, step screenshot, probe image and the prod
                 -repeat.png; every path in context.json is relative to <dir>
```

- Format 1, with the documents inside `context.json`, is still read. An older parity refuses format 2 by its number.
- A recording with a missing `.gz` is refused when it is opened, never judged with a page short.
- A referenced file that did not exist is listed in `missingFiles`, never dropped silently. The exception is a page whose `pass` is `extra` (the extra-vitals pass captures with
  `skipScreenshot`, so its screenshot path never had a file): it is not listed.
- `PageCapture.pass` (`extra` | `visual`, absent = captured by a flow) records which capture pass of
  `parity run` made a page; `--golden` needs it and refuses a recording made before it existed.
- HAR, trace and video files are not copied; `omittedArtifacts` counts them.
- `rc.pin` is dropped whole (pin values are often bypass tokens). Request headers and
  `set-cookie` are never written to `fetch.json`; replay matches on method + URL.
- An existing recording (or any non-empty directory) is refused, checked before the run starts.
- A recording with no `fetch.json` means the run stopped during the checks; the loader calls it
  incomplete rather than guessing.

- `platform` in `context.json` is the platform detected on prod's home (absent on older
  recordings); a `--golden` run reads it because it never loads prod.
- `checkNames` in `context.json` lists- `checkNames` in `context.json` lists the checks the run executed (`--only`/`--skip`); absent
  means all. `fetch.json` only covers those, so a replay must not run more.
- A recording of a run that included the login / account-area / checkout flows holds the HTML
  of logged-in pages (the test account's data) and the configured `checkout.address` and coupon
  codes. Do not use such runs for a shared corpus.

### `golden` — prod came from a recording

A `parity run --golden <dir>` report carries an optional

```ts
golden?: { dir: string; recordedAt: string; parityVersion?: string; staleRequests?: string[] }
```

`dir` is the absolute recording path and `recordedAt` its timestamp (the run's own prod captures
are the recording's). `staleRequests` is present only when a check made a prod-origin request
(`METHOD url`) the recording never saw: that check judged without the data, the CLI exits 2, and
automation should treat the run as incomplete. Absent on a normal run; additive, older reports
still parse.

### `prodVaries` — where production differs from itself (#908)

A `--golden` run also carries an optional `prodVaries`, read from the recording's `prod-varies.json` (written by the
hub's golden step, see `docs/hub.md`):

```ts
prodVaries?: {
  measured: boolean; // false: the recording was never measured, every page is `unchecked`
  recordedAt?: string; measuredAt?: string; seen?: string; kept?: string; maxShare?: number; reason?: string;
  varying: number; regions: number; unsteady: number; unchecked: number; steady: number; setAside: number;
  pages: { page: string; state: "steady" | "varies" | "unsteady" | "unchecked"; regions: number; setAside: string[]; reason?: string }[];
  findings?: { // the checks other than the visual one (#1264)
    known: number; // findings the recording has of production against itself
    setAside: { id: string; check: string; page?: string; kind: "both" | "differs"; summary: string; reason: string }[];
  };
}
```

`page` is the visual pass's `path::viewport`. `setAside` lists the `visual:heatmap:` findings made `inconclusive`
because they lie wholly inside a region where the recording's two loads of production differed. Absent = the run read
no golden: not checked, never "does not vary". `findings.setAside` lists this run's findings made `inconclusive` because
production has the same one, and no smaller, against itself on that page (`docs/hub.md`, what counts as the same).
`findings` absent = the recording was not measured for them, and none was set aside. The run's summary and the HTML report print one line from it.

**It holds full page HTML and screenshots of the captured sites. Do not commit it to this repo**
(or any public one); keep it next to `parity-output/`, which is gitignored.

## `parity replay` and the corpus suite

`parity replay <dir>` re-runs the checks on a recording (flags and exit codes:
[cli.md](cli.md#parity-replay--re-run-the-checks-on-a-recording)). A directory of reviewed
recordings is parity's regression suite against false positives on real pages, which the synthetic
fixtures in `tests/` cannot be.

**The corpus lives outside this repo**, in a separate private repository, because a recording is
full page HTML of a real site. Never commit a recording here. Layout:

```
<corpus>/cases/<case-name>/
  context.json  fetch.json  files/     the recording, as written by `parity run --record`
  expected.json                        what a correct replay of it yields
```

`expected.json`:

```json
{ "formatVersion": 1, "parityVersion": "...", "generatedAt": "...",
  "checks": { "<check name>": "pass|warn|fail|skipped" },
  "issues": ["<issue id>"],
  "verdict": { "status": "...", "score": 0 },
  "notes": "free text from the reviewer" }
```

What is compared: every check's status (and the set of check names), the set of issue ids, and the
verdict status. Not compared: `score` (a function of the above and the page-pair count, and it
moves whenever the formula is retuned, so it is printed but never fails a replay), `generatedAt`,
`parityVersion`, durations, summaries and evidence text. `notes` is for the human who reviewed the
case and survives `--update-expected`.

Adding a case:

1. `parity run --prod ... --cand ... --record <corpus>/cases/<name>` (not for runs that include
   the login or checkout flows; see the caveat above).
2. `parity replay <corpus>/cases/<name> --update-expected`.
3. A human reads the result: every issue in `expected.json` should be a real difference, and a
   finding that is a render-strategy difference is a bug to fix in the check, not a thing to pin.
   Write why in `notes`.
4. Commit the case to the corpus repository.

The suite is `tests/corpus/corpus.test.ts`: `PARITY_CORPUS_DIR=<corpus> bunx vitest run
tests/corpus/corpus.test.ts` from `packages/parity`. Unset, it is reported as skipped. Set, it
fails when the corpus holds no case, and when a case has no `expected.json`. CI checks the corpus
out when the `CORPUS_READ_TOKEN` secret is available and says so with a warning when it is not.
Each case is also replayed a second time and compared in full (checks, issues, verdict) with the
first; only durations, timestamps and absolute paths may differ.

Order guarantee: `checks[]` in `report.json` and the JSONL stream follow the order the checks are
registered in (`ALL_CHECKS`), not the order they finish in, and `issues[]` is the concatenation of
those in that order. Issues inside one check keep the order the check emitted them.

## Accepted findings: `score` vs `rawScore` (#481)

When `.parityignore` holds user-accepted findings (`parity accept`, see
[`cli.md`](./cli.md#accepted-findings-parity-accept-481)), a `run` report carries two numbers:
`verdict.score` is remaining work (accepted findings left out), `verdict.rawScore` counts them.
`acceptedFindings: { count, bySeverity, stale }` is set whenever any acceptance exists; each
accepted issue has `accepted: { note }`. Critical findings are only accepted by an explicit `id`
rule, so a broad acceptance never takes a new critical out of the score. The dashboard prints
`score 92 · raw 71 · 14 accepted as-is (0 critical, 3 high, 9 medium, 2 low)` under the verdict, tags each accepted issue card `accepted as-is` (hover for the note), and lists every
**stale** acceptance — one that matched nothing in a scope that ran — in amber. Quote both numbers
to a client: the headline alone hides how much was accepted rather than fixed.

## A page's score: three groups, each with its own target

`verdict.score` is the whole run's. A page of a migration has its own (`src/migrate/page-score.ts`), computed when it is
read, from the report's findings on that page, so a report of any age has it. It is split by what each check judges:

| Group | Target | What is in it |
| --- | --- | --- |
| `visual` ("Visual") | `parity.target`, or the milestone's (95 by default) | CSS, sections and their order, texts, images, fonts, heights, animation, what the server renders |
| `behaviour` ("Funcionamento") | 100 | menus, filters, sorting, pagination, controls, links that fail or go to the wrong place, overlays that take the clicks, console errors |
| `seo` ("SEO") | 100 | title, description, canonical, structured data, status, redirects |
| `goLive` | in no page's score | analytics, tag manager, third parties, web vitals, cache, network volume: a local candidate cannot show them |

The map from check to group is `CHECK_GROUP` in `src/checks/modules.ts`. Each group uses the formula of the run's score,
with the same exclusions (accepted findings, `inconclusive`, links that wait for a page) and the cap a live critical sets.

- **A page is at target when every group reaches its own.** 95/100/100 is; 100/100/92 is not, although its average is
  above 95. One function says so for the page loop, the run loop, milestones, the closing verification and readiness:
  `belowTarget` (`src/migrate/milestones.ts`).
- **The one number shown is the average of the three, rounded down, and only shows progress.** Nothing decides on it.
- **A group nothing judged is "não medido", never 100.** It counts 0 in the average and is not at target. A group is
  judged when one of its checks filed a live finding on the page, or ran with something compared and did not say it could
  not judge the page. A check's counts are the run's, not each page's: in a run over several pages a check that ran counts
  for every page it did not withhold.
- **The page loop walks no flow** (`--flows none`). Every group has a check that reads any page without one, so each is
  judged there. What only a flow judges (purchase, search, login) is left to the closing verification, and the loop's
  reason and the screen say so.

Findings with no page (`robots.txt`, `sitemap.xml`, favicon) are in no page's score; they count in the run's.

## Why the score is what it is

The dashboard explains its own headline. Under the score sits a **Why NN?** table: one row
per module with its status, score, weight in the composite (share of pages analyzed) and the
points it takes off 100, biggest first — `seo · fail · 42 · 28% · −16.1`. A FAIL verdict names
its failing checks right under the heading — `91 · FAIL — status from console-errors-baseline,
web-vitals-mobile` — because since score v3 a FAIL no longer pins the number: the score is held
at 79 only by a live critical finding (not inconclusive, not accepted) or by a check that failed
without producing any finding (one that threw). High findings are already weighed by the
formula; capping on them froze real runs at 79 for the whole migration. When the cap is what
sets the number, the table says so and names what triggered it; a module held at 79 on its own
row says the same. v2 reports keep their v2 explanation (any FAIL capped). The rows are
re-derived with the composite's own formula (`explainCompositeScore` in
`src/engine/verdict.ts`) and must reproduce the headline — if they can't (a legacy flat verdict,
an inconclusive run), the table is left out rather than drawn wrong.

Each row also names what weighed: its checks with live findings and how many —
`html-structural-diff 23 · picture-missing-dims 19`. A module is a bag of checks, so the
**visual** row leads with the heatmap result and then the layout checks that share its module:
`visual parity 10/10 pages match · cookie-cep-modal-cls 2` is a 63 that comes from CLS, not
from pages that look different. The Visual tile reads the same way (`10/10`, pages matching
over pages checked, plus `not pixel diffs: …`).

### Modules that measured nothing (score v4)

A module whose checks judged nothing (every one `skipped`, or `nothing compared`) has no score. It
has no `moduleVerdicts` entry and no weight in the average, and it is named instead: in
`verdict.modulesNotMeasured`, under the verdict in the terminal, the HTML report and
`parity summary`, and as a `not measured` row with `—` for a score in the `parity pr` table and the
deck. One judged check is enough for the module to count as usual; a failed check or a finding that
weighs always counts.

Until score v3 such a module entered the average as a 100. `scenarios` did so on every run without
`--scenario`, so v4 scores are equal or lower: `seo` at 50 beside an all-skipped `e2e` read 75 and
now reads 50. Scores of different `scoreVersion` are never compared, so the first run after the
upgrade shows no trend. Stored v3 reports keep the number they were written with.

Visual parity gets its own line next to the verdict — `Visual: 13 of 14 pages match prod` —
so a site that looks identical but carries SEO or console findings doesn't read as broken.

The score ring is labelled **Similarity to prod**: it measures how close the candidate is, not how
good it is, so a candidate that improves on prod (a decision recorded as `upgrade`) cannot score
above 100. The CLI headline says the same (`score 92/100 similarity to prod`). Decided rows
(`as-is`, accepted findings) are not defects: they stay out of every count below and are listed
under the verdict as accepted.

Every count on the dashboard is **live findings** — not inconclusive, not accepted as-is: the
tiles, the "N blocking issues" line, the "Critical" label (only with a live critical), and the
sidebar badges, which put the unjudged ones after a `+` (`SEO 6 · +44`, `Visual Diff 0 · +2`
for pages not compared). The per-row counts in **Why NN?** sum to the Issues badge.

The same breakdown is available to agents without HTML:
`parity report <runId> --section summary --json` includes it as `scoreBreakdown`.

The report no longer has a **Side-by-side** tab: the live prod × cand view is
`parity cockpit --prod <url> --cand <url>`. `--section sidebyside` exits 1 and says so.

Nor a **Prompt LLM** tab: it only pasted `parity prompt <runId>`'s Markdown into the page. Run
the command for the same brief on stdout. `--section prompt` exits 1 and says so.

## Compared / passed counts

Checks emit only failures, so the score alone cannot say "142 of 147 pairs were clean". A check
whose unit is unambiguous also writes four optional fields on its `CheckResult`: `unit`
(`page-pair`, `flow-step`), `compared` (units it judged), `passed` (judged units with no live
finding) and `inconclusive` (units it could not judge). They are reporting only: nothing here
feeds the score, a status or a finding.

Reading them:

- **Absent means "this check does not count"** and renders as `—`. `compared: 0` means it counted
  and found nothing to compare, and renders as `nothing compared` — never `0/0`, never a pass.
- A unit with several findings counts once. A unit is `passed` when it has no *live* finding (not
  inconclusive, not accepted as-is); accepting a finding in `.parityignore` makes its unit clean
  again, the same way it leaves the score.
- `inconclusive` units are in neither `compared` nor `passed`: pages a guard withheld
  (`withHtmlSnapshot`, `withSameVariant`), pairs missing data on one side, steps prod did not
  complete, and units whose only finding says "cannot tell". So `compared + inconclusive` never
  exceeds the units the check was given. The exception is an inconclusive note on a unit the check
  did judge (html-structural's render-strategy `<img>` delta): the unit stays compared and passed.
- A live finding the check cannot attribute to a unit makes it report no counts at all.

`moduleVerdicts[].counts` sums them per module, **one row per unit** — page pairs and flow steps
are never added together. The sum is **judgements, not distinct pages**: three checks that each
judge the same 5 page pairs add up to 15, so the module line reads `14/15 page-pair judgements`
and must not be quoted as a page count. It is kept because it is the auditable number (every
judgement is one check's verdict on one unit); the per-check figure (`4/5 page-pairs`) is the one
that counts pages. `checksCounting` says how many of `checksRun` contributed, so a module total is
not read as covering checks that do not count. Both are absent when no check in the module counts.
The CLI prints one line per module that has counts under `modules:`
(`html 14/15 page-pair judgements · 3 inconclusive (3 of 8 checks count)`) and a closing
`no counts yet: seo, cache` line for the rest. The HTML checks table carries a per-check Compared
column and the **Why NN?** table a Judgements column; `parity pr`'s `### Modules` table a
`Judgements (checks × units)` column, `—` per row where nothing counts. Reports written before
this have none of the fields and still parse.

The tolerances that decide what counts as a finding live in one table,
`packages/parity/src/checks/tolerances.ts`, each with a unit, a `basis` (`measured`, `spec` or
`assumed`) and a note. Most entries are `assumed`, on purpose: the field exists so a number nobody
measured does not read like one.

## Proof strength and stale reports (#783)

Every issue card in the comparative report carries a proof tag, derived only from what the
issue already holds: `proof: both sides` (screenshots labelled `prod` and `cand`), `proof: one
side`, `proof: evidence attached` (unlabelled evidence) or `proof: no capture attached`. An issue
the check marked `inconclusive` reads `inconclusive — <same>` instead, e.g. `inconclusive — one
side`. "No capture attached" is not "inferred": many checks read both DOMs and attach nothing.

`report.html` carries `<meta name="parity-evidence-version">`: the newest mtime among the run's
files at render time (root-level `*.html` excluded). `parity serve` compares it with the run
folder on every load of the report and puts a "Stale report" banner on top when the evidence is
newer — `parity accept` rewrote `report.json`, a replay added captures. Re-render by deleting
`report.html` and running `parity report <run-id>`. A report rendered before the stamp existed
gets no banner (nothing to compare).

## Template kits

Two copy-paste kits live in [`templates/`](../templates). Neither is imported by the CLI — they
exist so a hand-written or agent-written report can look like the generated ones instead of
inventing a fifth visual language.

### `templates/report-components.html` — the component catalogue

The design system as a normal vertical page: tokens, editorial serif numbers, stat tiles,
comparison bars, the vitals table, device-framed screenshots, the info modal and the PT/EN
toggle. Open it in a browser to see every component rendered, then view source and copy what
you need.

### `parity report <runId> --deck` — the generated deck

```bash
parity report <runId> --deck                       # writes deck.html in the run dir
parity report <runId> --deck --out /tmp/deck.html --lang pt --open
parity report <runId> --deck --plan-dir <migrate-run-dir>   # + heat map and block table
```

Built from `report.json` via `buildDeckModel` (`src/report/deck-model.ts`) and
`renderDeckHtml` (`src/report/deck-html.ts`). Pages, in order — each one omitted when it has
nothing to say, because an empty page in a deck is a dead beat:

1. **Cover** — hosts, score, verdict, date
2. **How to read this run** — `report.json.caveats` (#292), only when the run has any
   (`cand-cold` when most warm-up/priming loads never answered; `cand-degraded` when a local candidate got worse mid-run and its affected captures were withheld as inconclusive)
3. **Executive summary** — headline tiles plus per-module scores
4. **Component heat map** and **Block by block** — only with `--plan-dir` (#291), see below
5. **Findings** — ranked from `topIssues`, capped at 12 with the overflow **stated**, and an
   `inconclusive` finding labelled rather than presented as a defect
6. **Visual parity** — only when the visual module ran

**Heat map + block table (`--plan-dir`).** Read from `migration-plan.json`, not
`component-map.json`: the plan is where status and page membership live, and it is already the
hand-edited file — status via `parity plan set-status`, the note via `reference.note` — so there is
no separate sidecar. One row per plan component with its role, status, last recorded `verified`
verdict (`—` when nobody measured it) and note (empty unless a human wrote one). The heat map
groups the same rows into zones: `global` (header/footer/nav — not page members in the capture),
one zone per page path, and `unassigned` for page-scoped rows no page claims, so no row drops off
the map. Tones: `done` green, `upgrade` lime, `partial`/`as-is`/`skipped` amber, `pending` red; the
zone score counts `done` + `upgrade`. The legend names the plan's statuses rather than "parity",
because `done` is a porter's claim, not a measurement. Without `--plan-dir` both pages are omitted;
a `--plan-dir` with no plan in it exits 1; a plan with zero components renders a page saying so,
never an empty grid. Region-within-page (top / buy box / below the fold) is not in the plan and is
not inferred.

**Brand (`--deck` wears the migrated site's identity).** The deck uses the migrated brand's
colours, logo and web font instead of deco's; a small "powered by deco · parity" mark stays in the
footer. Resolved by `src/report/brand.ts`, field by field, first hit wins:

1. `--brand <file>` / `.parity/report-brand.json` (the owner's edits),
2. the capture's theme + assets (`capture.json` beside the plan, found via `--plan-dir`),
3. a bounded, read-only visit to prod's home: one page load for computed colours, h1/body font
   families and the header logo (inline `<svg>` becomes a data URI), plus the home's HTML and at
   most 5 stylesheets for `:root` custom properties and `@font-face` sources. `--no-live-brand`
   skips this step.

The result is written to `.parity/report-brand.json` with a `provenance` entry per field and is
reused on the next run, so editing that file is the way to correct it: set any of
`colors.{primary,accent,background,text}` (hex), `fonts.{heading,body}` (`{family, src:[urls]}`),
`logo` (URL or data URI). Anything missing keeps the neutral kit.

Guards: text is raised to AA-or-better contrast on the background and the primary darkened until it
passes 4.5:1 (flagged on stderr and in the file's `flags`); a dark brand background is not forced
onto the light kit (flagged); an accent that vanishes on the surface is dropped; a monochrome brand
uses its ink as the primary; a font with no source URL uses the fallback stack (flagged). Status
colours (good/warn/bad) are never brand-driven, so a regression reads as one on every brand.
Fonts are hot-linked from their original URLs with `font-display:swap` (a CDN that refuses
cross-origin loads falls back to the body face or system stack), and only the regular face of a
family is loaded. They are **not embedded**: a saved PDF uses whatever the browser rendered, so
print from a browser that loaded them, or accept the fallback. The deck has no charts; if one is
added, validate the brand palette with the dataviz validator first.

What it deliberately does **not** do is invent narrative. Section prose and the "why" column are
human judgment; a generator that guesses them produces a document nobody trusts. Use the template
below when you want to write those by hand.

The CSS and JS live in `src/report/deck-template.ts` and are kept byte-identical to the template
file by a drift test — editing one without the other fails CI.

### `templates/report-deck.html` — the presentation shell

The same tokens arranged as a **horizontally paged deck**: one topic per full-viewport page,
advanced sideways. Use it when the report gets *presented* rather than read alone — a migration
walkthrough with a client, a checkpoint review — and you want the narrative to have discrete
beats without exporting to slides.

It adds four components on top of the catalogue:

| Component | What it is |
| --- | --- |
| `.deck` / `.page` | The paged shell. One `<section class="page">` per topic. |
| `.cover` | First page: headline plus a row of oversized metrics. |
| `.zone` / `.cells` / `.cell` | Component heat map, grouped by page region, tone-coded per status. |
| `.side-by-side[.phones]` | Prod × cand screenshot frames. `.phones` narrows to ~340px and raises the height so a 390px mobile capture reads as a phone. |

Three mechanics in that file are worth preserving if you re-implement it:

- **Nested scroll wins.** Vertical wheel pages the deck sideways, but only after every
  scrollable element under the cursor has bottomed out. Without this, `preventDefault()` kills
  the native scroll of a screenshot frame and its content becomes unreachable.
- **Page-at-a-time paging.** Under `scroll-snap-type: x mandatory`, nudging `scrollLeft` by
  small wheel deltas gets snapped straight back and the deck never moves. The handler
  accumulates delta past a threshold and calls `scrollIntoView()` instead.
- **The index is a variable.** Deriving the current page from `scrollLeft` mid-smooth-scroll
  collapses rapid key presses into a single step.

## The i18n contract

Both kits share one language mechanism, so a report can mix components from either and keep a
single toggle:

```html
<span class="i18n" data-pt="Bloco legado" data-en="Legacy block">Legacy block</span>
<p class="i18n-html" data-pt="Com <code>markup</code>." data-en="With <code>markup</code>."></p>
```

`.i18n` swaps `textContent`; `.i18n-html` swaps `innerHTML`. The button is
`#langToggle`, the preference persists under the `report-lang` `localStorage` key, and
`<html lang>` is updated on every switch so assistive tech follows along.

## Writing a client-facing report

The generated reports are engineering artifacts: exhaustive, and honest about their own noise.
A report you present has a different job, and the same rules that make it trustworthy make it
useful:

- **Say what the number does not measure.** A score taken against a dev server, or with
  different content on each side, carries noise. Put that next to the score, not in a footnote.
- **Separate confirmed from suspected.** If a critical finding might be an artifact of how the
  run was configured, label it as needing reconfirmation rather than presenting it as a defect.
- **Give the provenance of a before/after table.** SSR DOM, platform runtime, code inspection —
  a mapping without provenance is an opinion.
- **State what was not verified.** A gap you could not reproduce is a real result; silently
  omitting it is not.
- **Order next steps by cost and dependency, not severity.** The reader wants to know what can
  start tomorrow.

## Fixed elements probe: `PageCapture.fixedElements`

Additive and optional, captured at the same point as the click probe (settled, scrollY 0, before
the autoscroll). Absent on reports and recordings from before it existed, on a page that never
answered, and when the probe threw. `fixed-style-parity` reads absence as "cannot judge"
(inconclusive), never as "no fixed elements".

`{ viewportWidth, viewportHeight, elements[], truncated }`: every OUTERMOST `position: fixed|sticky`
element that intersects the viewport at load (off-canvas drawers are skipped) and is at least 300 px (or 25% of the viewport) wide, largest first, at most 12 (`truncated` says
more existed). Per element: `rect`, `position`, `top`/`bottom`, `zIndex`, `opacity`, `visibility`,
`pointerEvents`, raw `backgroundColor`, `hasBackgroundImage`, raw `backdropFilter` (`-webkit-`
fallback, `none` when absent), `hasBoxShadow`, `borderBottomWidth`/`borderBottomColor` and a
`landmark` (`tag`, `role`, `label` = aria-label or first visible text, trimmed). No class names or
selectors are recorded: they differ between stacks and pairing never uses them. Colours stay as the
browser serialised them; parsing is in the check, so a parser fix applies to old recordings. One
`evaluate`, no navigation (measured cost in the PR that added it).

## Click probe: `PageCapture.clickProbe`

Additive and optional. Present on a captured page (flows, visual and extra passes, every
`capturePage` caller) when the in-page probe ran; absent on reports and recordings from before it
existed, on a page that never answered, and when the probe threw. `click-blocker-parity` reads
absence as "cannot judge" (inconclusive), never as "nothing blocks".

`{ viewportWidth, viewportHeight, points[] }`, one point per cell of a 5x5 grid (row-major, cell
centres, so prod and cand pair by index). Each point records the `elementFromPoint` hit
(`hit`), its `pointerEvents`, whether the hit's overlay chain `paints` anything, the nearest
`overlay` ancestor (`selector`, `kind`, viewport `coverage`) and what is stacked `under` it
(`underInteractive` for the first link/button/field). It is sampled before any consent dismissal:
`capturePage` never dismisses consent, and each flow navigates fresh through it. Recordings
(`--record`) carry it unchanged, so `parity replay` and `--golden` re-judge it without a browser.

## Scroll growth: `PageCapture.scrollGrowth`

Additive and optional. Present on a page the capture autoscrolled (`scrollToLoad`), absent on
reports and recordings from before it existed and on pages that were not scrolled. Absence is
"not measured", never "bounded and stable": checks that read it treat an absent record as no
evidence either way and judge the page as they always did.

`{ grew, initialHeight, finalHeight, steps, growthEvents, interactiveAtStop?, stoppedBy }`.
`grew` is true when the document kept growing in response to the scroll: `growthEvents` counts
ticks that scrolled to the bottom of the document as last measured AND saw the height rise by at
least `TOLERANCES.scrollGrowth.minGrowthViewportShare` (half a viewport), and `grew` is
`growthEvents >= flagAfterEvents` (3). A few px of settling, one late section, and shelves landing
mid-page are not events. `stoppedBy`: `cap` (the growth-event budget ended the scroll: 6 in a
full capture, 3 in `parity gate`), `end` (the height stopped rising) or `budget` (the time budget
ran out; timing-dependent). `finalHeight` and `interactiveAtStop` are read at the moment the
scroll stopped, before an in-flight batch lands. `checks/lib/unbounded.ts` is the one place the
checks read it. Recordings (`--record`) carry it, so `parity replay` and `--golden` judge the same.

## First-viewport probe: `PageCapture.firstViewport`

Additive and optional. Present on a captured page when the probe ran; absent on reports and
recordings from before it existed, when the navigation response body could not be read (or belonged
to another document, e.g. after a client-side redirect), and when the probe threw.
`first-viewport-ssr` reads absence as "cannot judge" (inconclusive), never as "server-rendered".

`pages[].serverHtml` is the navigation response's own body, which `server-html-parity` compares. Like `html` it is in
memory while checks run and in `--record` recordings, never in `report.json`. A recording from before it existed has
none: the check says nothing was compared.

`{ viewportWidth, viewportHeight, serverChars, sections[] }`. Each section (outermost
`data-manifest-key` element, else a landmark; at most `TOLERANCES.firstViewportSsr.maxSections`,
in-viewport ones first) records `name`, `keys` (identity for pairing across sides), `landmark`,
`share` (0-1 of the viewport area it covers in the final render, 0 below the fold), `final` and
`server`: `{ text, links, images, inputs }` counted by the same in-page function on the final DOM
and on the raw navigation HTML (parsed with `DOMParser`, so nothing runs). `server` is `null` when
the server HTML has no counterpart for the section. Script, style, noscript and template content is
never counted. The raw HTML is not stored; a recording carries the few-KB summary, so `parity
replay` and `--golden` re-judge it without a browser.

## Local dev candidate: `candPrime` and `PageCapture.retried`

Both are additive and optional. `report.json.candPrime` exists only when `parity run` primed a
local candidate or retried one of its captures: `{ attempted, failedUrls, totalMs, retried,
recovered }` (`failedUrls` never answered while priming; `recovered` counts retried captures that
then got an HTTP answer). A `flowCaptures[].pages[]` / visual capture with `retried: true` is the
second attempt at that page, so `status: 0` next to `retried: true` means it failed twice. The
priming cost is also a `prime-cand` entry in `timings.phases`, not folded into the phase it ran in.

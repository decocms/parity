# PLAN — the source-available migrator agent

> Proposal, 2026-09-09. `NEXT.md` is the backlog of known gaps in what exists.
> This file is the technical bar, what blocks it, and the build order.
>
> **Treat this repository as public** — see the note in
> [`README.md`](./README.md#treat-this-repository-as-public) for what belongs here.

## 1. What this is

parity is a source-available agent that replaces a storefront's frontend stack and
proves the result matches the original. PolyForm Noncommercial, on npm as `@decocms/parity`, plus a
Claude Code plugin that drives it.

The category is unusual: most migration tooling is a codemod (mechanical, no
judgement) or a rewrite (all judgement, no proof). This is a loop — capture,
port, measure, fix, re-measure — which only works if the measurement is good
enough that a machine, not a person, decides whether the port is done.

Two technical goals follow, and they are the whole plan:

1. **The loop converges without a person comparing pixels.** Today a human looks
   at two screenshots and says "the top margin is wrong." That sentence has to
   become a number the loop can act on.
2. **Each migration makes the next one cheaper in work.** Today nothing
   accumulates: every run starts from the same template and re-derives the same
   mappings.

Explicit non-goals: this is not a general website cloner and not a design tool. It
migrates a storefront frontend between known stacks and reports how close it got.
One hub can serve several organizations, each seeing only its own migrations
(`packages/parity/docs/hub.md`, "Sign in with Studio"); the CLI and a local hub
keep working for one person with no account and no service behind them.

## 2. The bar, and what blocks it

Five properties the agent needs, each with the gap in the way.

| # | Property | Blocked by |
| --- | --- | --- |
| P1 | **Convergence is unattended.** A person reviews and accepts; a person does not compare. | Visual diff reports a pixelmatch percentage and an LLM paragraph. Neither says `margin-top: 32 → 24`, so a person does the comparison. |
| P2 | **Work accumulates.** The second migration of a given stack pair, or a given brand, starts further along than the first. | Nothing accumulates. The plan is per-target, `learned/` holds per-host selectors, target templates are copied at scaffold time with no path back. |
| P3 | **Fidelity covers behaviour, not just the static frame.** Hover, focus, transitions, keyframes, scroll effects. | Interaction capture is declared-only — rule presence and computed shorthands. Nothing is hovered, clicked or scrubbed. |
| P4 | **A page can be judged in isolation.** | Every comparison runs on a whole loaded page, so a component is measurable only where the site puts it, in whatever state the page happens to be in. |
| P5 | **Anyone can run it end to end, and the number means something.** | No score-variance measurement. Four of the original five are closed: the orchestrator split and the `runner` reply contract (this stack), source discovery now hard-gates before falling back to `live-only` (#373), and commerce-shaped checks are scoped by `--profile` (#255, hole closed by #418). |

P1, P3 and P4 are one problem seen from three angles: the tool cannot measure
what a person can see. P2 is separate and is the only thing that makes a
migration cheaper than the one before it.

## 3. Where the time goes today

Measured from three completed runs.

**A content site** — deco/Fresh → TanStack, no commerce
([write-up](./docs/content-site-learnings.md)). Finished: build green, 0 real
criticals, console/cache/e2e/network at 100, visual 92, PageSpeed mobile 87. Also
26 gaps filed. Produced the perf transform catalog, the `perf-optimizer` agent,
and the site-profile problem (commerce-shaped checks firing on a site with no
PDP).

**a VTEX store** — VTEX + TanStack, post-migration perf pass
([write-up](./docs/vtex-performance-learnings.md)). SPA navigation to PDP 9227ms → 659ms.
PLP HTML for crawlers 6024KB → 852KB. A shelf loader cache entry 991KB → 247KB.
Measurement plus a transform catalog works when the target is a number.

**a fashion store** — deco/Fresh → FastStore, commerce site. One page took days and
fourteen rounds of a human pasting screenshot pairs. The feedback the tool could
not act on: the hover states differ, the top margin is wrong, the logo is not
centred, "everything is a little off". Each of those is a missing instrument, not
a missing model capability.

That run also recorded:

```json
"source": { "kind": "live-only", "label": "Live site only (no source code)", "dir": null }
```

while the source repo sat on the same machine with 137 sections, 121 islands, 23
loaders, 1217 CMS content blocks, and the real `tailwind.config.ts`. That is a
one-day bug (§4.4) and it is separate from the general problem above, which would
have cost the same on a VTEX IO source with no component code to read.

**Per-page cost breakdown, today:**

| Step | Human time | Why |
| --- | --- | --- |
| Capture and plan | minutes | Automated, and good. |
| Port a component | minutes to supervise | Automated. |
| **Judge whether it matches** | **hours, repeated** | **No numeric instrument. P1.** |
| Fix, re-check | minutes per cycle | Cheap, but the cycle count is set by the step above. |
| Content entry | hours to days | `parity cms` exists; content migration is not a phase. |
| Client sign-off | a call per round | No surface a client can accept from. |

## 4. The build

Seven workstreams, ordered by effect on §2's properties.

### 4.1 · Instruments that report numbers (P1, P3, P4)

Three. None depends on the source stack; all three reuse existing machinery.

**Box-tree diff** — **done** (`parity section --box-tree`). For a selector on
both sides, walk the subtree, emit a structurally-keyed table of rects and box
properties, align the trees by signature, report numeric deltas sorted by
magnitude:

```
component: Header                                      prod → cand
  header                        height        72 → 64     -8
  header > .logo                margin-top    32 → 24     -8
  header > .logo                justify-self  center → start
  header > nav > a:nth(1..6)    gap           40 → 32     -8
  header > .hero img            object-fit    cover → contain
```

Deterministic. No LLM, no token cost, and two runs on unchanged pages print
identically, so a fix loop can gate on it. Pair it with `--css-source` to get
the file:line behind a divergent property.

Still open: surfacing it as a `geometry-parity` **check** inside `parity run`,
which needs per-section box trees captured during collect — a capture-pipeline
change rather than a new instrument. The instrument is what a porter and a
`fixer` need today.

**Three limits found by running this against a live migration**, all now
documented in `docs/cli.md` rather than left as folklore:

0. **A pairing failure must not be reported as a defect.** `LOST`, `UNPAIRED`
   and `DIFFERS` are now three verdicts. `LOST` requires that the cand element
   was found, hovered and stayed inert; `UNPAIRED` is the absence of evidence
   and never fails the command. The probe records no-op hovers precisely so the
   two can be told apart — without them the distinction is unavailable by
   construction. Raised by the migration session, and the right generalization
   of the three fixes below: false positives cost more than gaps, because a gap
   gets found by hand while a confident wrong finding sends an agent to rewrite
   working code.
1. **Effects must pair across a changed element type.** A migration routinely
   turns a `<button>` that opens a menu into an `<a>` that also navigates, so
   path-only pairing reported five working hovers as lost and eight as added,
   with zero changed — the most misleading output the command can produce,
   because "cand moves nothing" reads as a defect. Fixed: path, then a unique
   label, same rule as the other two diffs.
2. **A JS hover-intent timer needs the whole timer.** A 120ms intent delay read
   as "moves nothing" at 60ms; three agents on that migration independently
   concluded the menu was broken before anyone suspected the probe. Fixed:
   `--hover-settle` (default 250ms), with a second read at 4× only when the
   first found nothing, so a site without hover-intent pays nothing.
3. **The selector is the horizon.** Both signals only see inside it, so a panel
   that opens into a portal or a body-level overlay reads as a lost effect. Not
   theoretical: prod's mega-menu panel lives inside `<header>` and the port's
   renders outside it.
4. **A hover that restructures the subtree invalidates the comparison.** The
   sharpest of the four, and it came from the migration session measuring
   production directly rather than trusting the tool. Hovering a nav item
   inserts 64 nodes inside `<header>` (69 descendants → 133), which renumbers
   sibling indices — so the same path resolves to a different element before and
   after, and the `font-size`/`letter-spacing`/`line-height` deltas were two
   unrelated elements subtracted from each other. Every property read across a
   mutation is now quarantined, with the node count as the reason, and the
   hovered element's own path is still trusted.

   Worth recording that the first fix for this was a property-category
   heuristic — geometry escapes a portal, paint and type stay on the element —
   and it was wrong in both directions: five renumbering artifacts reported as
   defects, and a genuine `rect.height` growth on a hovered element waved off.
   The node a value was read on is the discriminator; the kind of property never
   was. On that header the command went from 5 false positives to 0, while
   keeping the 3 real `extra-transition` findings.
5. **A carousel is not a hover.** The renumbering guard was keyed on a subtree
   node count, which is scope-sensitive: at `--selector body` the 400-node cap
   clamps both reads to the same total, so the guard never tripped and every
   artifact came back as a confident finding — on the selector a person reaches
   for first, before they know the component's. Now decided per node by
   fingerprint, which is scope-independent.

   Investigating that surfaced a fourth confounder underneath it: an
   auto-advancing carousel three sections away produced ~100 `rect.offsetX`
   changes attributed to a hover on an unrelated link. Stable nodes, real
   changes, wrong cause. Fixed with a control read — wait the same settle,
   hover nothing, subtract whatever moved anyway — which costs one extra read
   per side and makes a wide selector usable. Prod-against-prod is now clean at
   both `header` and `body`, and that is the calibration procedure the docs
   recommend before trusting an unfamiliar page.
6. **The transition may be one level down.** Prod animates an outer floating
   card; the port animates the panel inside it. "cand has no transition" was
   true of the node and false of the component — the same mistake as comparing
   the wrong element, one level down instead of one level over. Before calling a
   transition missing, the diff now looks for it on a descendant and reports
   `moved-to-descendant`: a structural difference, not a lost effect. Findings
   also name the cand node whenever label pairing crossed a structural
   difference, because a finding that names only one side cannot be checked.
7. **The pairing itself is the product.** Two stacks laid a header out in the
   opposite order — desktop over mobile on one side, mobile over desktop on the
   other — so the structural paths collided and prod's visible desktop row
   paired against the port's `display: none` mobile one. The four largest
   deltas in the report were all artifacts of that one collision, and they
   sorted to the top precisely because a mispairing produces bigger numbers
   than any real defect. Pairing now runs strongest evidence first: unique
   labels and unique text runs as anchors, propagated up and down the wrapper
   chains, and the structural path only where it agrees with a paired ancestor.
   A pairing that rests on position may not claim that a rendered box and a
   collapsed one — or a box with text and a box without — are the same element,
   and it needs a paired *parent*, not merely a paired ancestor: accepting the
   subtree root as the justifying ancestor let a full-screen menu scrim be
   measured against a nav row, 18 of 25 rows in one report. `--plan-dir` reads `migration-plan.json` for the two sides'
   spellings of one component, which is the only place they are written down
   together.
8. **The measurement moment is part of the comparison.** A legacy storefront
   renders its product grid server-side; the port fetches shopper-dependent
   data in the browser. A fixed `--wait` tuned to the first measures the second
   before its cells exist — one page reported a 51,000px height regression that
   was entirely *looked too early*. `section`, `bench` and `states` now wait for
   height and element count to stop changing, and say so when they gave up
   rather than printing the number silently. Moving rendering from server to
   client is what a migration does, so this is the common case.
9. **Magnitude ranks a report backwards.** On one PLP the loudest row was
   `body rect.height 53046px → 5892px` — the legacy page ships its whole
   listing in one document, the port mounts a three-page window. True,
   uninformative as parity, and structurally the biggest number on the page.
   Two rows below it sat a heading at twice production's size, shipped four
   hours earlier and "verified" against the port's own previous rendering; three
   separate looks at that page missed it. So type on a text-bearing node
   outranks any px delta, and px weight is capped — nobody arrives at the wrong
   type by a strategy decision, while container geometry differs between two
   stacks constantly and legitimately. `parity locate` exists for the same
   reason: the measurement people write by hand names no node, so it cannot be
   checked, and it is wrong in the same way every time.
10. **The browser can lie about type.** `font-display: optional` gives a
    zero-length swap period, so a page's first-ever view paints the fallback
    face and never swaps — while `document.fonts.ready` resolves and
    `check()` answers true, because the face loaded and simply went unused. One
    heading measured 2.7% wider than production at every size with no cause on
    the page. Every command that measures text now visits twice when a loaded
    face declares `optional`. The tier it protects is the px one, not the type
    one: computed `font-size` does not depend on which face painted, but
    measured width does, and a phantom width delta is indistinguishable from a
    real spacing regression.
11. **A declaration on several siblings is one finding, not some findings.**
   `transition-colors` was reported on three elements and sat on several more,
   all carrying the identical declaration; patching the named ones left the rest
   animating. Findings now group by declaration and name every element in the
   group, and structural `only-in-*` rows collapse to a count because the
   box-tree diff owns those.

**Known limit, measured on the same run.** Against a whole header whose two
sides have different wrapper markup and no shared `data-section`, alignment came
back `matched 7 · only-in-prod 63 · only-in-cand 55`, and the deltas it did
report were partly mispairings. Read `matched` before the deltas. The fixes are
the porter's existing `data-section` rule, a tighter selector, or the bench —
which is the strongest argument yet for landing the harness route in the
templates.

**States and motion** — **done** (`parity states`). `captureInteractions`
enumerated every interactive descendant and stopped there. What shipped:

- **Declared motion** per interactive element: transition and animation
  longhands plus the resolved `@keyframes` bodies. Read from the CSSOM rather
  than CDP — `getComputedStyle` already resolves the cascade for these, and
  which *rule* produced a value is what `--css-source` is for. Animation names
  are not compared (they differ across stacks by nature); the keyframe steps
  are.
- **Hover effects** measured as box-tree deltas rather than screenshots: hover
  each interactive element, re-read the tree, and the difference from rest *is*
  the effect. Comparing prod's set of effects to cand's says which ones did not
  survive. This reuses §4.1's box tree instead of adding a screenshot matrix to
  eyeball.

Still open: `focus-visible` / `active` / composite states (`open:megamenu`), the
scroll-offset scrub for reveal animations and sticky-header shrink, and surfacing
either signal as a check inside `parity run`. Hover is the state the feedback was
always about, and it is the one that gates a page now.

**Component isolation** — **done** (`parity bench`). A `__parity/bench` harness
route each target adds once — `?component=X&props=<base64>`, no Storybook, no new
dependency, resolved through the registry the target already has:

```bash
parity bench --component Header \
  --target-dir <candidate repo> \
  --props .parity/captures/Header.props.json \
  --states default,hover:nav-item,focus:search,open:megamenu \
  --viewports mobile,tablet,desktop
```

Isolation removes the page as a confounder: no lazy-load timing, no carousel
position, no cookie modal, no A/B flag. A bench run is seconds instead of a
full-page capture, so many components converge in parallel, and `--fail-on-diff`
makes it loopable.

Both modes shipped: one-sided (`--prod-selector` against a live page) for before
a source dev server exists, and two-sided (both harnesses, identical props) which
is the only way to isolate the ORIGINAL component at all — a live page cannot be
asked to render one component on its own. The harness contract and a reference
implementation per target are in `skills/knowledge/parity/bench-harness.md`; the
route itself lands in each target's template, not here.

**Unattended convergence.** With those three the loop closes without a person in
it: port → bench → deltas → fix → bench, until deltas are under budget. A human
enters at page acceptance. This is what turns days per page into hours per store.

**The reference is captured once, not every cycle.** In that loop prod does not move, yet each
measure recaptured it: half the capture time, plus prod's own run-to-run noise in every
comparison. `parity run --record` followed by `parity run --cand … --golden <dir>` captures prod
once and measures only cand afterwards; prod-origin fetches by the checks come from the same
recording, and a request it never saw is reported as stale rather than fetched. The recording's
age is printed, and a week-old one warns. The fix loops that use `section`, `states`, `heatmap`
and `bench` still recapture prod (`NEXT.md` §22).

### 4.2 · Assets that compound (P2)

The only mechanism that makes the tenth migration cheaper than the first.

**A component library with a return path.** The FastStore target already
scaffolds by copying `deco-sites/storefront-faststore`, which ships ui atoms and
organisms, sdk, hooks, i18n runtime, section patterns and CMS schemas. Copying is
right — each migration inherits the template's current main — but nothing flows
back. Add the return leg: when a porter builds a section that is not
brand-specific, `reviewer` decides whether it belongs upstream and the run opens a
PR against the template. The plan records which components came from the library
and which were built locally. The next migration's pending list is then
measurably shorter, which is the evidence that P2 holds.

**A brand layer.** A multi-brand group can carry several design systems across
many stores and countries. Split the target scaffold into `template + brand tokens +
store overrides`, so "same brand, new country" is a parameterized run that reuses
the brand layer and captures only what differs. A second store on the same
theme should be nearly free by construction.

**A mapping catalog.** `component-map.json` maps VTEX block ids to FastStore
components per run, deterministically. Promote it to a versioned catalog in this
repo with confidence and provenance per entry, growing as migrations confirm or
correct mappings. `learned/promote.ts` already implements this lifecycle for
selectors.

**Telemetry per migration** — **partly done.** The plan now records the two
numbers that cannot be derived from anything else:

- `component.provenance` (`library` | `built`), set by the orchestrator from the
  porter's own report, and reported by `parity plan status`. `unrecorded` is
  counted separately from `built`, because "nobody said" is not evidence of
  either.
- `telemetry.touches[page]`, incremented via `parity plan touch <page>` whenever
  **the user** points at a defect the instruments missed. Deliberately not
  incremented for the tooling's own findings: the metric is about what the
  instruments failed to surface, so padding it with tool output destroys the
  signal.

Still open: wall clock per page and compute cost per run, both of which need a
timing hook in the orchestrator rather than a plan field.

### 4.3 · Depth-first closure (P1)

Built, wrongly defaulted.

- Make `stage: pages` the default and `currentPage` required. `components` becomes
  the explicit escape hatch for a from-zero scaffold. The page loop already
  refuses to open the next page; it just needs to be reachable without knowing to
  ask for it.
- Order parallelism by boundary rather than a fixed cap of 4. Globals (header,
  footer, minicart) sequential, because they own tokens and layout; page
  components parallel when their write targets are disjoint. Two porters in
  different directories cannot collide; two touching the same `theme.scss` will.
- Gate page closure on evidence: every component row settled, box-tree delta under
  budget, state matrix passing, `parity section` green. Not on an agent saying so.

A closed page is also the unit someone signs off on.

### 4.4 · Use the source where it exists (P1)

Scoped. This applies to deco/Fresh sources. On VTEX IO there is no per-component
React source by design — blocks are implemented by platform apps and the repo
holds a declarative tree plus token configs — so reading it buys structure, not
components. deco/Fresh → TanStack already has a mechanical transpiler
(`deco-migrate` in `decocms/blocks`). deco/Fresh → FastStore has none.

**Honest fallback** — **done**, from both sides. The prompt half landed on
`main` as #373: a real source ladder in `migration-discovery`, a HARD GATE in
`discovery` that will not leave the phase with `source.confirmed: null`, and
`live-only` demoted to a degraded mode the user opts into in writing. The CLI
half is here: `scout` gained `task: "find-source"` (sibling sweep, then
`gh search repos` in the known orgs, then the live page's own tells), and
`parity capture` without `--source` runs the on-disk sweep itself and reports:

> No source repo given. Searched `../`, `../../<org>/` and `gh search repos
> <slug>`; found `<org>/<repo>` (137 sections, 1217 CMS blocks). Use it as the
> source? `[use it / wrong repo / confirm live-only]`

`live-only` gains a `searched[]` field, so a plan claiming "no source code" can
show that it looked.

**The source-project reader** — **done** (`source-project.json`). Per component:
the defining file, its resolved local imports, and the verbatim exported `Props`
block. Plus the repo's real token files and, per published CMS page, the section
order and prop keys. It deliberately does not parse TypeScript — the porter has
Read and Grep and reads code better than a regex does; its problem was not being
told the files exist. Written as a separate artifact so the committed plan stays
small; the plan carries the summary in `source.project`.

**The `transpile` phase** — **landed, with the boundary decided.** A phase
between `reconcile` and `porting` that picks the mechanical path per source ×
target pair and says plainly when there is none (three of the four pairs). It
does not host a transpiler: `deco-migrate` stays in `decocms/blocks`, because
its scaffold half emits files calling `@decocms/blocks` and `@decocms/tanstack`
APIs and has to version-lock to them — moved here, those templates rot silently
against a blocks release and the symptom is a scaffolded repo that does not
build.

Its transforms, though, are reusable and already importable: `@decocms/blocks-cli`
publishes all 103 `scripts/migrate/**` files, so the deco/Fresh → FastStore pair
imports the source-side transforms rather than re-deriving them. Two divergent
copies of "Preact JSX → React JSX" is a bug that surfaces only on the migration
that hits the case one copy fixed. Full reasoning, measurements and the
per-transform inventory: `docs/deco-migrate-boundary.md`.

Capture stays the oracle rather than the source: code says what a component is,
capture says what it looks like, the diff says whether the translation held.

**Tell the porter** — ~~one hour~~ **done.** `agents/porter.md` now opens with a
five-tier precedence (source file → exported schema → project tokens → capture as
the *oracle* → Tailwind IR as the live-only fallback), and every dispatch point
passes `source_dir`. A test asserts both halves, because the failure mode is
silent: a porter with no `source_dir` redraws from the capture and reports
success.

### 4.5 · Content and schema — **done**

Content entry is the second-largest human cost after visual judgement.

- **Inherit schemas** — landed with §4.4's porter precedence: the source `Props`
  interface is tier 2, above the capture. That is what makes a thousand content
  blocks portable.
- **Content migration is a phase** (`phases/content.md`), running per page
  inside the page loop rather than as a bulk import at the end — a page whose
  content is live can be shown to someone; a hundred half-migrated pages cannot.
  It reads the source content out of `source-project.json` plus the decofiles,
  maps source sections to target entries (asking whenever a field was split,
  renamed or dropped, because a silently dropped content field is invisible
  until the client opens the page), dispatches `cms-writer` one entry at a time,
  and verifies the page actually renders what was written. Writing to `main` is
  not available to it: promoting content is a human action in the Admin.
- **The write path is its own package** — `@decocms/vtex-cms` (the `decocms/vtex-cms` repo,
  mounted as `parity cms`), usable without parity or the VTEX toolbelt. Its
  branch, export/import and history commands are the Admin UI's own API calls,
  and because the platform validates almost nothing server-side, each repeats
  the check the Admin makes before calling. Open: validating entry `data`
  against the schema before a commit, as the Admin's form does (NEXT.md §17).
- **Schema quality is already graded** by `porter` rule 10 and the triager's
  editability checks — `@title` on every field, groups past ~8 fields, unions
  over free strings, no hardcoded copy past ~25 chars. Still open: reporting it
  as a number rather than as issues.

### 4.6 · A surface to watch and accept from (P5)

The human interface to a running migration is a terminal, a regenerated
multi-megabyte HTML report, and pasted screenshots. Most pieces for something
better exist: `parity serve` plus `proxy-server.ts` (strips `X-Frame-Options` and
CSP so arbitrary sites render in an iframe), `plan board` / `plan page` /
`plan notes`, and `board/studio.ts`, which already speaks JSON-RPC to Studio's
`/mcp/self`.

`parity mcp` — **done.** Exposes the migration as an MCP server over stdio, as
thin wrappers over what the CLI already computes, with no new logic. Writes are
off by default (`--allow-writes`), because an MCP client can call anything the
server lists and the plan is committed state. Ten tools:

| Tool | Returns |
| --- | --- |
| `MIGRATION_STATE` | phase, stage, round, current page, score and trend, budget |
| `PLAN_BOARD` | the per-page kanban with lanes and blockers |
| `PAGE_WORKSHEET` | one page's components by disposition, with ready commands |
| `COMPONENT_DIFF` | box tree, state matrix, screenshots for one component |
| `RUN_LIST` / `RUN_REPORT` | saved runs, and one run's verdict with its receipts |
| `SET_STATUS` / `SET_PAGE_STATUS` / `SET_PROVENANCE` / `TOUCH` | drive the loop (writes) |

Still open: `AGENT_ACTIVITY` (needs the orchestrator to report progress
somewhere the CLI can read), `BENCH_COMPONENT` (running a browser inside an MCP
call needs a think about timeouts), and `POST_NOTE`.

**A local cockpit shipped too** (`parity cockpit`, `docs/cockpit.md`): board,
page worksheet, component deltas and run verdict on one page, reading artifacts
already on disk. Local, single-user, read-only — the dev-time instrument, as
distinct from the client-facing board, which stays a rendering job over the MCP
server. Both call the same functions in `plan.ts`, where lanes and dispositions
are derived rather than stored, so the two cannot disagree about what "done"
means.

The four views below are the shape either surface renders:

- **Board** — pages by lane, plus the shell and no-page strips. ✅ in the cockpit.
- **Now** — each running agent, its component, elapsed time, last commit,
  current gate. Still open: needs the orchestrator to report progress somewhere
  readable.
- **Diff** — the box-tree delta table, motion findings, and prod/candidate side
  by side through the existing proxy. ✅ in the cockpit, minus scroll-sync and
  the component outline.
- **Accept** — click a region on either side, leave a note anchored to
  `{page, selector}`, landing in `plan notes`. Still open, and it is the one
  that needs the client-facing surface rather than the local one.

`parity up` boots the source dev server, the target dev server and the cockpit
behind one URL. Studio already exposes `SANDBOX_START` / `SANDBOX_DELETE`, so a
hosted cockpit lets a client watch and accept with nothing installed.

**Ownership — resolved by the shape rather than by a decision.** parity owns the
engine and the MCP surface; the host owns the rendering. The server needs no
agreement with anyone: it is parity's own data over a standard protocol, and
building it is what makes the view a small piece of work instead of a
reimplementation. The lane rules, dispositions and taxonomy stay in
`plan.ts`, derived rather than stored, so there is nothing for a second board to
diverge from. parity ships no kanban.

### 4.7 · Trust in the number (P5)

- **The score now publishes its band.** `parity run` prints the spread of the
  last few comparable runs beneath the score and names any check that reported
  differently across them, and `report.json` carries it as `scoreBand`. From a
  live migration: 57 → 62 → 53 → 54, where one of those steps was a CSS corner
  radius and a width class — a nine-point swing that change cannot cost, from an
  LLM-judged check flipping warn/fail. The team abandoned the score as a
  steering signal, which was the right response to a bare integer and the wrong
  outcome. The spread alone would discredit real progress, so the flipping check
  is the finding: it turns "the score is unreliable" into "this check is
  unreliable".
- ~~`parity run --repeat N`~~ — **done, as `parity variance <runIds...>`.**
  Consuming saved runs rather than re-capturing keeps the expensive part in
  `parity run` and lets it be pointed at runs you already have. It reports the
  score spread and, more usefully, WHICH checks reported differently: the spread
  is the symptom, the named check is the cause. Status flips outrank count
  wobbles and are disqualifying at any budget; runs of different host pairs or
  score versions are refused rather than averaged.
- Site profiles (`commerce` / `content` / `catalog-only`) gating which of the 43
  checks fire (`NEXT.md` #254/#255). A content site has no PDP; reporting one as
  missing costs the score its authority. #274 has the measured
  case it answers: prod drifting ~1.7x between runs of the same command, which
  makes a single run useless for attributing a change to the candidate.
- ~~Site profiles gating which checks fire (#254/#255).~~ **Shipped.**
  `--profile commerce|content` scopes modules, flows and CEP. #409/#418 then
  closed the hole in it: a deco storefront in front of VTEX was being profiled
  as `content`, which silently dropped the whole `e2e` module — 0 criticals
  reported on a store that had 10. `catalog-only` is still unbuilt; add it only
  if a run needs it.
- **Compared / passed counts and a tolerance table — shipped (first cut).** The report
  could only list failures, so "142 of 147 pairs passed" was unsayable and an empty run read
  like a clean one. Checks with an unambiguous unit now report `compared` / `passed` /
  `inconclusive` / `unit`, summed per module one row per unit and rendered in the CLI, HTML
  and PR comment (`—` when a check does not count, `nothing compared` when it counted zero);
  the score and findings are untouched. Every pass/fail tolerance in `src/checks` and
  `src/diff` moved into `src/checks/tolerances.ts` with a unit, a basis (`measured` / `spec`
  / `assumed`) and a note. Still open: the remaining checks (`NEXT.md` #21), counts in the
  deck.
- Provenance on every issue: which check, which sample, which side, which
  artifact. Mostly true today. Make the report refuse a claim without a receipt.
- ~~Replace the `runner` prose-with-a-JSON-tail contract~~ — **done.** Every
  agent now ends with a single `PARITY_RESULT: {…}` line and the orchestrator has
  one parse rule. A test in `tests/plugin/manifest.test.ts` fails if an agent
  drops the prefix or reintroduces the old rule.

### What to cut

- ~~**The 856-line orchestrator**~~ — **done.** Split into a ~200-line phase
  router plus `phases/*.md` loaded by explicit path on entry. The "never load
  more than one skill reference per turn" rule was the symptom; the router now
  names exactly one file per phase.
- **The elected theme, when config tokens exist.** `theme.ts` elects colors by
  frequency from the DOM. With a Tailwind config or platform style configs
  available that is a third competing token set, and `target-tanstack-deco`
  already warns that three parallel token sets is worse than none.
- ~~**Commerce-shaped checks on non-commerce sites.**~~ **Cut** — see site profiles in §4.7.
- ~~**`parity extract` versus `parity capture`.**~~ **Half done.** #414 measured
  the difference — on the same page `extract` returned 55 components (every
  carousel `<li>` its own "component", all `name: undefined`) against `capture`'s
  10 named ones — and gave `extract` the same collapsing pass. The two commands
  still share one capture engine; making `extract` internal is still open.

## 5. Sequencing

**Arc 1 — instruments (≈2 weeks).** Box-tree diff. Source hunt with the honest
fallback. Porter precedence rewrite. Per-migration telemetry written to the plan.
Then re-run that FastStore migration. Acceptance test: human touches per page, not
wall clock.

**Arc 2 — unattended convergence (≈4 weeks).** States, motion, real matched CSS.
Component bench, one-sided then two-sided. Depth-first default, parallel by
boundary, evidence-gated page closure. `SourceProject` for deco/Fresh and the
`transpile` phase.

**Arc 3 — volume (≈4–6 weeks).** Library return path, brand layer, mapping
catalog. Content migration as a phase. `parity mcp` and the Studio views.
Variance, site profiles, the runner contract. Orchestrator split.

The next multi-store migration is the pilot for the library return path — the
first chance to show P2 holding rather than asserting it.

## 6. What to measure

parity reports a parity score and nothing about itself. Five numbers per run,
written to the plan:

| Metric | Today | Target |
| --- | --- | --- |
| Human touches per page (a person pointing at a defect) | ~14 on one page | ≤1 |
| Elapsed time per store | about a month | days |
| Components reused from the library vs built | 0 | rising, store over store |
| Compute cost per store | unmeasured | tracked, and the dominant cost line |
| Score delta across two runs of unchanged code | 0 for the same input replayed twice (`tests/determinism/`, enforced); two live captures of an unchanged site still unmeasured | <1 point |

If Arc 1 does not move the first metric, the ordering in §4 is wrong.

## 7. What compounds

Worth stating because it decides what to build deliberately rather than
incidentally. Run enough migrations and the project holds four things that cannot
be reconstructed afterwards:

1. A component library covering the sections real storefronts actually use, each
   one verified against a production original.
2. A block → component mapping catalog with confidence scores, built from
   confirmed migrations rather than documentation.
3. A corpus of prod-versus-candidate ground truth: what a correct storefront looks
   like, per page kind, with numbers.
4. Per-run telemetry — where time goes, which checks catch real defects, which
   transforms move which metric.

(3) and (4) are also the evaluation substrate for any agent that has to operate a
storefront it did not build. Build the collection paths now; they cost little
during a migration and cannot be backfilled.

The collection path for (3) now exists: `parity run --record` saves a run's checked input,
`parity replay` re-runs the checks on it with no browser, and `tests/corpus/corpus.test.ts` replays a
reviewed corpus kept in a separate private repository. The corpus itself still has to be filled.

## 8. The landing page

The ask was something in the style of [`decocms.com/studio`](https://decocms.com/studio).
That page's section grammar:

```
HeroOS             eyebrow + motif icon · two-line headline (lead + colored accent)
                   · one-sentence sub · [primary][outline] CTAs · product preview
                   framed by floating brand-motif tiles
TrustBar           logo wall, caption 50% opacity, logos 35%
PillarsBento       eyebrow + headline + sub · 8 bento cells, one `span: wide`
PersonaShowcase    the agent library, shown rather than described
CustomApps         eyebrow + headline-with-highlight + body · one large visual
DataConnections    "Connect the most used tools, right out of the box"
ObservabilityStrip "Every agent visible. Every cost attributed."
FinalCTATryFree    headline + sub + the same two CTAs
```

Accents: `#A595FF` violet, `#8CAA25` olive, `#FFC116` amber, with the brand motifs
as eyebrow marks. Every section shows the thing instead of claiming it.

### `decocms.com/migrate`

Same section kit, so it ships as content rather than a new codebase.

**Hero** — `HeroOS`

> eyebrow: `Source-available · Migration agent` (motif `arabela`, `#A595FF`)
> **Replace your storefront's stack.**
> **Keep every pixel.** ← accent `#8CAA25`
> Point it at your live store. It ports every component, then proves the result
> matches — component by component, page by page. Free for noncommercial use, runs on your
> machine.
> `[See a live migration]` `[npm i -g @decocms/parity]`

The preview is the Diff view mid-convergence, captured from a real run: prod
left, candidate right, component under work outlined, box-tree delta table
shrinking. Requires Arc 1.

**TrustBar** — the standard logo wall, filtered to stores already migrated with
it (the same logos already on `decocms.com`). Caption: `stacks already replaced,
in production`.

**The numbers** — one full-bleed stat row, the only section that needs adding to
the kit.

> **43** checks on every commit · **9.2s → 0.66s** PDP navigation after the perf
> pass · ⟨components reused from the library⟩ · ⟨time to first page at parity⟩

Two are real today and cited (`docs/checks.md`,
[`docs/vtex-performance-learnings.md`](./docs/vtex-performance-learnings.md)). Two do not exist yet. Ship whatever the Arc 1 re-run produces, including an
unflattering number; a figure nobody can back does more damage than a modest one.

**How it works** — `PillarsBento`, eyebrow `What actually happens`

| # | Title | Body |
| --- | --- | --- |
| 1 | Every component, inventoried | Your live store, read page by page: components, content, tokens, selectors. You get the list before anyone writes code. |
| 2 | Built on a library, not from scratch | Sections your brand already has come from a library that grows with every migration. The second store starts further along than the first. |
| 3 | Your content comes with it | Every published block moves with its schema, editable by a non-developer on day one. |
| 4 · wide | Proven, not asserted | 45 checks — UI, functional, SEO, visual, console, network, cache, Web Vitals — on every commit, production against candidate, with a 0–100 score that only rises when something is actually fixed. |
| 5 | Down to the pixel | A box-tree diff, not an impression. `margin-top: 32 → 24`. Hover, focus and animation compared as behaviour. |
| 6 | Tests included | Every ported component ships with an e2e spec generated from your live site's own behaviour. |
| 7 | Faster than what you had | The performance pass is part of the migration, not a follow-up project. |
| 8 | You watch it happen | A live board of pages and components. Comment on a screen and it becomes work. |

**The cockpit** — `CustomApps` shape, eyebrow `You are never in the dark`

> **See every screen while it's being built.** ← highlight `#8CAA25`
> A live board of every page and component: what's built, what's blocked, what we
> changed on purpose and why. Click any difference and leave a note — it becomes a
> decision in the plan, not a message in a thread.

**Stacks** — `DataConnections` shape. A from-to matrix, proven pairs marked as
proven and the rest marked honestly.

> **From VTEX IO or deco/Fresh. To FastStore, FastStore Next, or TanStack Start.**
> Same commerce backend. Same content. New frontend.

**Trust strip** — `ObservabilityStrip` shape

> **Every difference visible. Every decision recorded.** ← highlight
> A difference is a defect, an accepted divergence, or a deliberate improvement.
> Each one is written down with its reason and its reference, in a file that ships
> in your repo.

**Final CTA** — `FinalCTATryFree` shape

> **Run it on your hardest page.**
> One command, one page, one report. Then decide about the rest of the site.
> `[Get started]` `[GitHub]`

One page is the right unit: it is small enough to try in an afternoon and it is
the proof a skeptic asks for.

Avoid "AI migrates your site" — everyone claims that. The checkable claim is
narrower: it proves the result matches, and it shows the proof.

## 9. Open questions

1. ~~**Who owns the cockpit UI?**~~ — **answered by building the server half.**
   `parity mcp` is parity's own data over a standard protocol and needed no
   agreement. What is left is a rendering job in whichever host consumes it,
   with the lane rules staying on this side so there is nothing to diverge
   from.
2. ~~**Does `transpile` belong to parity or `blocks-cli`?**~~ — **decided:**
   the phase is parity's, the transpiler stays in `blocks-cli`, and the second
   pair imports its transforms. `docs/deco-migrate-boundary.md` has the
   reasoning and the one non-blocking ask on `blocks` (declare the transforms in
   `exports`). Still unbuilt: the deco/Fresh → FastStore pair itself.
3. **Who owns the shared component library?** A return path from client migrations
   into `deco-sites/storefront-faststore` needs a reviewer with authority over
   that template and a rule for what is brand-specific and stays out.
4. **Which source stacks next?** Today: VTEX IO and deco/Fresh. Shopify,
   Salesforce Commerce and VTEX Legacy each need a `Source` adapter, and adding
   one changes Arc 2's scope. Worth deciding from demand rather than
   opportunistically.
5. **What is the isolated-component command called?** §4.1 calls it
   `parity bench`, and `parity benchmark` already exists as the user-journey
   timing report. On `parity/09-bench` the repo carries
   `src/commands/bench.ts` and `src/commands/benchmark.ts` side by side, three
   characters apart, measuring unrelated things — the exact failure #415
   ("command names that say what they do") spent a PR removing elsewhere, and
   the test it used applies: *would an agent that read only the name pick the
   wrong one?* Here it would.

   Renaming `benchmark` instead is the more expensive half of the trade: it has
   12 references across `agents/`, `skills/`, `commands/` and
   `packages/parity/docs/`, plus an npm-published surface, while `bench` has 3
   files and is unmerged. And `benchmark` does not lie — it times a journey and
   reports it. Neither name is wrong; they are mutually confusable, which is a
   different defect, and the tiebreaker is cost, not correctness.

   Two options, both leaving `benchmark` alone:

   - **`parity component`.** Own command, own inputs (`--component`, `--props`,
     the harness route), name free and descriptive.
   - **`parity section --bench`.** Recognises that this is `section`'s job in a
     different setting — both compare one component on both sides, both call
     `diffBoxTrees`, and `bench.ts` already imports `parseViewport` from
     `section.ts`. The cost is a signature where `--component`/`--props` are
     only valid together with `--bench`, and `--selector`/`--prod` only without.

   The distinction the docs must carry either way, because it is what an agent
   gets wrong: **`capture` discovers, `section` compares in place, the harness
   compares in isolation.** The first two are already written down in
   `skills/knowledge/parity/commands.md`; whichever name wins adds the third row
   to the same table rather than inventing its own guidance.

   Deciding before the stack lands is cheap; after it, the rename touches ~19
   branches.
6. **Does the loop keep running after go-live?** `parity pr` in CI already works
   as a post-migration regression gate. If that is a supported use, it deserves
   its own documented path rather than being a side effect of the migration
   tooling.

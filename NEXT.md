# Next steps — work for larger agents after the plugin MVP

This file tracks what needs a full-context agent (Opus or Sonnet with room to
think) to do properly. Things that were deliberately left minimal or as stubs
in the initial PR, and that will break or disappoint in a real migration run.

---

## 1. Skills audit — round 2

**Why:** The audit in `SKILLS-AUDIT.md` was done from the index level (names +
descriptions). No agent actually READ the kept skills end-to-end and checked for
contradictions, gaps, or stale references.

**What to do:**
- Read every file under `skills/` and cross-check against the phase machine in
  `skills/migration-orchestrator/SKILL.md`.
- Each skill should: (a) point to exactly one "source of truth" when a topic is
  covered elsewhere, (b) not repeat what the orchestrator already says, and (c)
  have no stale upstream references (functions/files that no longer exist in the
  vendorized source repos).
- `skills/knowledge/tanstack/hydration-fixes.md` and `navigation.md` are stubs —
  pull the full files from `decocms/blocks` and evaluate whether they're still
  accurate against the current `@decocms/start` version.
- Check `scripts/sync-skills.ts` entries: run `--check` against live upstream,
  update anything that drifted.

---

## 2. Agent definitions — model choices and tool sets

**Why:** Model assignments in `agents/*.md` were reasonable guesses, not
benchmarks. The wrong model on a hot path (runner too heavy, porter too light)
burns tokens or produces bad output.

**What to do:**
- Run a dry-run migration on a small real site (e.g. a simple deco-fresh site
  with 5–10 sections) and trace which agents bottleneck.
- `runner`: haiku is correct for bash dispatch — validate the JSON contract
  actually works (Claude Code subagents return text, not structured JSON; the
  orchestrator must parse `{"ok":...}` from prose output).
- `porter`: Sonnet may be too heavy for trivial atoms (Button, Icon) and too
  light for complex sections (ProductDetail). Consider a tiered approach:
  component complexity score → model choice.
- `parity-specialist`: the "write a `pages.txt` file then read the report"
  two-step assumes file I/O that may not work cleanly in a subagent context.
  Validate or simplify to a direct command string return.
- Add `reviewer` agent (defined in the plan but not written in `agents/`).

---

## 3. Orchestrator flow — gaps found in the phase machine

**Why:** `skills/migration-orchestrator/SKILL.md` was written top-down from
the plan. Several phases have open questions that need design decisions before
a real run.

**Open items:**

### 3a. `reconcile` phase — matching logic
The current description says "mark matching components as done" using
case-insensitive name matching. This will false-positive on name collisions
(e.g. a VTEX IO `product-summary` block vs a FastStore `ProductSummary`
section that's actually a different component). Define a stricter matching
policy: role + scope + approximate visual footprint from the capture.

### 3b. `porting` parallelism
The skill says "parallel where safe, sequential when global scope dependency".
It doesn't define the dependency graph. Globals (Navbar, Footer) must complete
before pages that reference them. Write the actual ordering algorithm or
simplify to: all globals first (sequential), then all page components
(parallel, capped at 4).

### 3c. `fix` phase — PR merge gate
Fixers create PRs but the orchestrator doesn't wait for CI or merge them before
the next parity run. In a real project with branch protection the PRs sit open
and the dev server stays unpatched. Add a step: after each fixer creates a PR,
check if auto-merge is enabled; if not, pause and ask the user to merge.

### 3d. `template-bootstrap` for FastStore
The skill says "user must provide the repo (created via VTEX Onboarding)". This
is correct but needs a cleaner UX: the orchestrator should detect if the target
dir already exists and skip the question; if not, give the user the exact
Onboarding URL and wait. Currently it would just stall.

### 3e. State file location
`.parity/migration.json` is created in "the TARGET repo". When the user runs
`/parity:migrate` from a different directory (e.g. the parity repo itself), the
file goes in the wrong place. The orchestrator should walk up from `cwd` looking
for a `package.json` that matches `target.repo`, or ask explicitly.

---

## 4. Tests

**Why:** There are zero tests for the plugin layer (agents, skills, orchestrator).
The parity CLI has 1131 tests; the plugin has none.

**Partially covered (v0.33.0):** `scripts/check-refs.ts`, wired into `ci.yml`,
fails when a `skills/**`/`agents/**` path, a relative `](./x.md)` link, a
`packages/parity/src/**` path or a `subagent_type` mentioned in the prose does not
exist. That is the one failure mode the plugin layer actually had in the wild
(INDEX rows for unwritten files; `invoke.md`'s four phantom sub-documents) and it
was invisible: a broken path makes an agent work without the knowledge instead of
erroring. 4a-4d below are still open.

**What to add:**

### 4a. Unit tests for `migration-plan.ts`
`buildMigrationPlan` is new logic. Test:
- Source-only components are tagged `source-only` when not in the live bundle.
- Live-only components are tagged `live-only` when not in the source.
- Name matching survives case and separator differences.
- An empty source inventory (live-only mode) still produces a valid plan.

### 4b. Unit tests for `sources/`
- `decoFresh.detect()` returns true on a dir with `deno.json` + `@deco/deco` + `fresh.gen.ts`.
- `decoFresh.detect()` returns false on a dir without `fresh.gen.ts`.
- `vtexIo.detect()` returns true on a dir with `manifest.json` + `store` builder.
- `decoFresh.inventory()` finds all `.tsx` files under `sections/` and none elsewhere.
- `vtexIo.inventory()` parses a `.jsonc` block file correctly (strips `// comments`).

### 4c. Integration test for the `run.ts` pair syntax (already partially done)
Extend `tests/commands/run-page-pairs.test.ts` to cover:
- A `--pages-file` with mixed simple and arrow entries produces the right `PagePathPair[]`.
- `resolveExplicitPages` with both `pagesFile` and `pagesList` set: file wins.

### 4d. Integration smoke test for `parity migrate --source`
Add a test that creates a temp dir with a minimal `deno.json` + `fresh.gen.ts` +
`sections/Hero.tsx`, runs `detectSource`, and checks that the inventory returns
`Hero` with `role: "section"`. No network call needed.

---

## 5. Real migration dry-run

Before the plugin is usable, run it on an actual site:

**Suggested target:** a deco-fresh site with 5–10 sections → TanStack.
1. `parity migrate --url <prod> --source <repo-dir> --target tanstack-deco`
2. Verify `migration-plan.json` lists all sections with correct `origin`.
3. Run `/parity:migrate` from the target dir; step through discovery + reconcile
   manually and confirm state is written correctly.
4. Let the orchestrator run `migrate-script` (deco-migrate) and check the output.
5. Run `parity run --prod <prod> --cand http://localhost:5173` and verify the
   `prod->cand` path pairs work on a real PDP pair.

Document any failures as issues in `decocms/parity` with label `plugin-dryrun`.

---

## 6. FastStore v4 — template bootstrap automation

The current `target-faststore-v4/SKILL.md` says "user must provide the repo via
VTEX Onboarding". Investigate whether the starter repo can be cloned and
configured programmatically:
- `gh repo clone vtex-sites/starter.store <name>` as a starting point.
- Inject `discovery.config.js` with the store ID / workspace from the migration
  state.
- Or: provide a documented checklist for the user to do manually, with exact
  CLI commands and expected outputs at each step.

---

## 7. `perf/n-plus-1.md` and `perf/variant-selection.md` — RESOLVED

**RESOLVED** (v0.32.0): both written, condensed from
`deco-loader-n-plus-1-detector` and `deco-variant-selection-perf`. `n-plus-1.md`
leads with the "is this data already in the product object?" table (most N+1s
delete rather than batch); `variant-selection.md` splits same-product
(`replaceState`, zero fetch) from cross-product, and kills the
`preload="intent"` double-fetch. `triager` check 15 now greps for the N+1
pattern, so the doc has a consumer.

Still open in the same area (no reported symptom yet, so not written):
a SEO/head/JSON-LD knowledge doc, and analytics/GTM porting guidance —
both confirmed absent, both currently only measured (`parity` checks), never
explained to an agent that has to write the code.

---

## 8. Source playbook never wired into MIGRATION_PROMPT.md — RESOLVED

**RESOLVED** (PR #222, commit `481a80a`): `migrate.ts` now passes
`source.playbook` + `sourceInventory.notes` into `buildMigrationPrompt`.

**Why it matters:** Each source (`deco-fresh`, `vtex-io`, `live-only`) has a
`.playbook` string defined in `src/migrate/sources/*.ts` (e.g. "Fresh/Deno
sections are Preact + signals; don't copy `$fresh/` imports"). This is exactly
the context a migration agent needs at the top of the prompt. But
`buildMigrationPrompt` in `src/migrate/prompt.ts` only appends the TARGET
playbook (`--target faststore` → appends `faststore-v4.ts` string). The source
playbook is never passed in.

**Fix:** In `src/commands/migrate.ts`, after resolving `source`, pass
`source.playbook` to `buildMigrationPrompt`. In `prompt.ts`, accept an optional
`sourcePlaybook` param and prepend it before the target section. Also: the
`sourceInventory.notes` are logged to the terminal but never included in the
prompt — append them too.

---

## 9. `PlanComponent.status` not updateable by the orchestrator — RESOLVED

**RESOLVED** (schema in PR #222, commit `481a80a`; orchestrator loop finished in
the `plugin-installable`/`orchestrator-plan-loop` PRs): `PlanComponent.status`,
`loadPlan`/`savePlan`, `setComponentStatus`, and the `parity plan set-status`
command exist. The plan is pinned at `<target>/.parity/migration-plan.json` and
the orchestrator flips status via the CLI, never by hand-editing.

**Why it matters:** `migration-plan.json` is written once by `parity migrate`
with all components as `origin: "both" | "source-only" | "live-only"` but NO
`status` field. The orchestrator skill says it marks components `status: "done"`
after porting, but there's no field for it in the schema (`src/migrate/plan.ts`).
The reconcile phase's "mark matching components done" instruction is unimplementable
without this field.

**Fix:** Add `status: "pending" | "done" | "skipped"` to `PlanComponent` in
`src/migrate/plan.ts`. Default all to `"pending"` at creation time. The
orchestrator updates the file in-place as components are ported. Add a helper
`loadPlan(dir)` / `savePlan(dir, plan)` that reads/writes `migration-plan.json`.

---

## 10. `reviewer` agent not written

**Why it matters:** The plan table included a `reviewer` agent (Sonnet, read-only,
gates auto-merge before the benchmark phase). The orchestrator skill references it
in the `fix` phase ("gate of review before merge"). The agent file `agents/reviewer.md`
doesn't exist.

**Fix:** Write `agents/reviewer.md`. It receives a PR number + branch diff, checks
for: (a) no new `:global()` in `.module.scss`, (b) no hardcoded hex/px in FastStore
CSS, (c) no edits to `.faststore/` or `*.gen.ts`, (d) all gates listed in
`conventions.gates` have a passing status in the PR checks. Returns
`{"approved": bool, "blockers": [...]}`.

---

## 11. `commands/resume.md` not written

**Why it matters:** The plan listed four commands: migrate, status, validate,
resume. `resume.md` was never created, so `/parity:resume` doesn't exist.

**Fix:** Write `commands/resume.md`. It reads `.parity/migration.json`, finds the
last completed phase, and re-enters the orchestrator from the NEXT phase. Useful
when a session is interrupted mid-run (the most common case, as migrations take
many turns).

---

## 12. Root `AGENTS.md` / `CLAUDE.md` missing

**Why it matters:** Claude Code reads `AGENTS.md` / `CLAUDE.md` at the repo root
to orient itself. After the monorepo move the root has none — so any agent working
in this repo starts cold, not knowing the `packages/parity` structure or the
plugin layout. The `packages/parity/AGENTS.md` only covers the CLI.

**Fix:** Write a root `AGENTS.md` (≤ 60 lines) covering: where the parity CLI
lives (`packages/parity/`), where the plugin lives (root-level `skills/`,
`agents/`, `commands/`, `.claude-plugin/`), that `bun run check/test` delegates
via `--filter`, and that `scripts/sync-skills.ts --check` validates vendorized
knowledge files.

---

## 13. TanStack template — RESOLVED

The canonical template is **`deco-sites/storefront-tanstack`** (public), not the
private `decocms/tanstack-storefront`. `template-bootstrap` **copies its code**
into the new repo (clone → copy tree → re-init) rather than `gh repo create
--template`, so each migration inherits the template's latest improvements.
Workflows: `deco-fresh` gets them from `deco-migrate` (the `migrate-script`
phase); the template scaffold carries `deploy.yml` + Cloudflare Workers Builds.
See `skills/target-tanstack-deco/SKILL.md` + the orchestrator `workflows` phase.

---

## 14. `sourceInventory.components` not merged into `MigrationBundle` — RESOLVED

**RESOLVED** (PR #222, commit `481a80a`): `syntheticSourceComponents(plan)` emits
source-only rows as synthetic `MigratedComponent`s (`synthetic: true`) and
`migrate.ts` pushes them into `bundle.components` for the exporters.

**Why it matters:** The plan says "with `--source`, the inventory comes from CODE
and complements the scrape". In the implementation, `sourceInventory` goes into
`migration-plan.json` but the `MigrationBundle` (and thus the markdown/HTML
exporters) still only contain live-captured components. An agent reading
`bundle.json` / `MIGRATION_PROMPT.md` doesn't see source-only components (those
that exist in code but weren't in the DOM snapshot).

**Fix:** After building the plan, merge `source-only` components into the bundle's
`components` array with a synthetic `MigratedComponent` (empty HTML/styles/tailwind,
role from `SourceComponent.role`, scope from `SourceComponent.scope`). Tag them
with a `synthetic: true` flag so exporters can render them differently (e.g. "from
source code, not captured live").

---

## 15. `sync-skills` not in root workspace scripts

**Why it matters:** `sync-skills` and `sync-skills:check` were added to
`packages/parity/package.json` but not to the root `package.json`'s scripts. From
the repo root, `bun run sync-skills:check` doesn't work — you have to `cd
packages/parity` first, which is easy to forget.

**Fix:** Add to root `package.json`:
```json
"sync-skills": "bun run scripts/sync-skills.ts",
"sync-skills:check": "bun run scripts/sync-skills.ts --check"
```

---

## 16. `parity heatmap` — what the first real run left open

The zero-tolerance gate and the `qa` agent shipped and were run against a live
migration (farmrio prod × candidate). These are the findings that survived that
run and the review that followed it, none of them blocking, all of them real.

### 16a. Shared `settlePage` — DONE

`settlePage(page, opts)` lives in `engine/collect.ts`; the five hand-copied
variants are gone (`section`, `states`, `heatmap`, `migrate` ×2). Navigation
stays with the caller — they use different timeouts and disagree about what an
HTTP error means, and folding that in would make it a second, worse `goto`.

Every step is opt-OUT, not opt-in: the safe default is to wait longer, and a
caller skipping one has to say so — which is also what makes the real
differences between the call sites readable instead of guesswork. `states`
never scrolls (it measures hover on one component), `migrate` skips the font
reload and the layout-stable read (it predates both, and turning them on is a
behaviour change for someone measuring capture stability, not for the
extraction that moved the code), `section` scrolls only when it will screenshot,
and `heatmap` scrolls only when the target is below the fold.

Also removed a `sleep` helper in `migrate.ts` that the extraction left with no
callers.

### 16b. Web Animations + media freeze — DONE

Shipped inside the in-page hook (`engine/carousel-stabilizer.ts`), not inside a
shared `settlePage`: the hook is what all seven call sites already invoke, so
putting it there reached every one of them with no call-site change. That
**inverts 16a's dependency** — 16a is now hygiene, not a prerequisite.

Verified against farmrio: 3 Web Animations entries pinned to frame 0 and paused,
1 media element paused and rewound, and the element's computed styles identical
across two reads 600ms apart.

**It did not fix the case that motivated it.** The Alert Tipbar still reads as
100% unstable against itself, for a different reason entirely — see 16h. The
"the tipbar is animated" reading in the original write-up was wrong; the
animations were real but they were not what moved those pixels.

Still open from the original idea: pinning `Math.random` / `Date.now`.

### 16h. `position: fixed` elements are captured unreliably — DONE

`captureSectionScreenshot` took a full-page screenshot and cropped it by
`boundingBox()`. For a viewport-anchored element the two do not agree: the page
coordinates the box reports and the place a full-page capture paints the element
depend on the scroll offset at capture time. A live storefront's promo bar came
out BLANK on the first capture and correct on the second, and that — not
animation — was the whole of its "98% / 100% unstable against itself" reading.

Two things were wrong and both had to be fixed:

1. **Wrong tool.** `locator.screenshot()` clips in the space Playwright painted,
   so it is right where the crop is wrong. Measured on three elements of one
   page: `fixed` → the two paths DIFFER (crop blank, locator correct);
   `relative`, 104px → byte-identical; `static`, 783px → differ by one pixel of
   height, from rounding a fractional box. So nothing is traded away by
   preferring the locator. The `preCapturedFullPng` crop path is kept for
   `extract` (N components, one screenshot), but a fixed/sticky element falls
   back to the locator even there.

2. **Wrong moment.** For a viewport-anchored element the SCROLL POSITION IS
   PART OF ITS STATE. The settle sequence ends with `scrollFullPage`, and a
   hide-on-scroll bar is gone by then — the second attempt photographed the
   hero image the bar had been covering. Fixed by pinning to the top first, and
   asking repeatedly: one `scrollTo(0, 0)` is not enough, a real page sat at
   229px four hundred milliseconds after being told to go to zero.

Result: the element went from 100% unstable (unmeasurable at any tolerance,
forever) to `identical`, 0 pixels, against itself.

### 16c. Sweep default — DONE

Default is now `mobile,desktop`; `--viewports all` expands to the six. Measured
on a live storefront section: **90s for the full sweep, 36s for the default**.

Two changes got there. The default itself, and skipping the 30s `scrollFullPage`
when the target section is already inside the first viewport — it has already
loaded, so scrolling the whole document to photograph a header was pure cost,
paid twice per viewport on every dispatch. Page mode still always scrolls.

`phases/pages.md` now asks for `--viewports all` at page closure, which is the
moment worth paying for it.

Found while measuring: masking ran BEFORE the prod/cand size comparison, so a
candidate of a different size made `applyMask` throw and the run reported
"prod's self-check failed" — blaming the reference for the candidate's defect,
on the single most important verdict this command gives. Fixed and tested.

### 16d. Box-tree caps and the explainer's tolerance — DONE

Three fixes:
- **The delta cap now counts as truncation.** `diffBoxTrees` sliced to
  `maxDeltas: 200` without setting `truncated`, so a hotspot whose owning delta
  fell off the end reported "no box-tree delta explains it" — a false negative
  the disclaimer did not cover. `truncated` is the one flag that says absence
  is not proof, so every way of producing absence has to set it.
- **Page mode reads a bigger tree.** `<body>` blows the 400-node / depth-12
  defaults on any storefront. `heatmap` passes 4000/25 in page mode only: the
  tree is transient (it never reaches the JSON), and an unattributed hotspot
  costs the fixer a whole investigation round.
- **`tolerancePx: 0` for the explainer.** The default drops deltas of ≤1px
  while the gate fails a verdict on one differing pixel, so the explainer was
  routinely silent about exactly what the verdict was rejecting for. Left alone
  for the human-facing commands, where 0.5px rows are noise.

### 16e. The mask coverage ceiling — measured once more, still a guess

`MAX_MASK_COVERAGE = 0.2` with a 2px dilation. Data after 16b/16h/#433 landed,
on one site:

| subject | masked coverage |
| --- | --- |
| a section (`header`) | **0.0%** |
| the home page | 11.5% on one run, 19.4% on another |

The section reading is the one that matters most and it is clean. The page
readings straddle uncomfortably close to the ceiling, and they move by eight
points between runs — so 20% is neither obviously right nor obviously wrong,
and picking a different number off one site would be replacing a guess with a
guess. Needs several sites before anyone touches it.

Worth remembering when it is touched: dilation is a large share of the number
(it grew one page's raw noise from 1.83M to 2.99M px, +64%).

### 16f. Server-side variance in the noise floor — MEASURED, NOT BUILDING

The idea was to make prod's second capture a fresh navigation rather than
`+600ms` on the same page, so the mask would also cover rotating banners and
other server-side variance. Measured both ways on the same site:

| subject | same page, +600ms | fresh navigation |
| --- | --- | --- |
| a section | 0.0% | 0.0% |
| the home page | 11.5% | **11.2%** |

The fresh navigation is not better. It is three tenths of a point *lower*,
which is noise, not signal — so the premise does not hold here, and the cost is
a whole extra page load per viewport on every dispatch of a command that runs
in a loop.

Not building it. Revisit only if a site turns up where a banner demonstrably
rotates per request; the measurement above is the thing to re-run there, and it
takes ten minutes.

### 16g. Smaller findings — mostly DONE

Done:
- **No minimum comparable area.** A selector landing on a collapsed wrapper gave
  a crop of a handful of pixels that matched trivially, and the gate returned 0
  and exit 0 — a green verdict from comparing almost nothing. Floor at 100px,
  the analogue of `isBoxTreeInconclusive`.
- **Full-page clipping unchecked.** Chromium's screenshot surface tops out near
  16384px and clips silently, and both sides clip identically — so a page whose
  lower half was never photographed came back clean. The captured height is now
  compared to `scrollHeight × dpr`.
- **`differs (0 pixels in total)`.** A count that argued with the verdict beside
  it. The number is only printed when it supports the sentence.
- **Duplicate `--viewports` entries** shared artifact paths, so the second run
  overwrote the first's images while both verdicts still pointed at the file.
  Now an argument error.
- **No test that `subagent_type` resolves.** There is one: it walks `skills/`
  and `commands/`, cross-checks every dispatch against `agents/`, and has a
  floor so an empty scan cannot pass (verified by pointing it at nothing).

Still open:
- **Naming.** `parity heatmap` (a command that decides) sits one word away from
  `parity section --heatmap` (a flag that renders an artifact) in the table
  agents pick commands from.
- **Overlap with `parity variance`.** Both answer "is this attributable to the
  code?" by measuring the same thing twice, with two vocabularies. At minimum
  `heatmap` should emit its noise number in a shape `variance` reads.
Done since: **`parity plan verify` carries three verdicts.** `inconclusive`
collapses no longer. Found while wiring it: `disposition()` settled a row on
ANY recorded verification, so an `inconclusive` would have dropped off the
worksheet having compared nothing — the exact outcome the page loop refuses. A
`fail` still settles (it becomes an issue, which is somewhere else); only "we
could not look" keeps the row open.


## Priority order for a follow-up PR

Done: **8, 9, 14** (orchestrator plan-state loop) and **10, 11, 12, 13** (reviewer
agent, resume command, root AGENTS.md, TanStack template). Remaining:

**§16 is closed.** Everything in it is either shipped, or measured and
deliberately not built (16f), or waiting on data nobody has yet (16e). Two
judgement calls are left and they belong to a person, not a queue: the
command's **name**, and whether `heatmap`'s noise number and `parity variance`
should become one concept.

What the chain of §16 fixes bought, on the site it was all measured against:
its home page went from **unmeasurable** (23.3% of the frame in motion, over
the ceiling, inconclusive forever) to measurable — and immediately reported a
candidate **1198px shorter than prod**, which no amount of tolerance tuning
would ever have surfaced.

1. **Tests 4a–4d** — catch regressions in the new code.
2. **15** (sync-skills at root) — convenience, low risk.
3. **Everything else** in any order.

(#5 agent end-to-end dry-run: a real site was migrated successfully in a separate
session — the flow is validated.)

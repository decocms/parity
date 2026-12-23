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

> **Status (2026-09-29 audit):** `runner`'s JSON contract is done (`agents/runner.md` — the
> `PARITY_RESULT:` last line, parsed by the orchestrator); `reviewer` exists; the
> `parity-specialist` two-step is gone (`--pages` takes `prod->cand` pairs inline — the agent has
> no Write tool). **Still open:** porter model tiering, and it should wait for bottleneck data
> from a traced run (§5).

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

### 3a. `reconcile` phase — matching logic — DONE

> **DONE.** `phases/reconcile.md` step 4: match by concept, and a concept match must also agree
> on role and scope; ambiguous rows stay `pending`.
The current description says "mark matching components as done" using
case-insensitive name matching. This will false-positive on name collisions
(e.g. a VTEX IO `product-summary` block vs a FastStore `ProductSummary`
section that's actually a different component). Define a stricter matching
policy: role + scope + approximate visual footprint from the capture.

### 3b. `porting` parallelism — DONE

> **DONE.** `phases/porting.md`: globals one at a time, then page components in parallel only
> when their write targets do not overlap.
The skill says "parallel where safe, sequential when global scope dependency".
It doesn't define the dependency graph. Globals (Navbar, Footer) must complete
before pages that reference them. Write the actual ordering algorithm or
simplify to: all globals first (sequential), then all page components
(parallel, capped at 4).

### 3c. `fix` phase — PR merge gate — DONE

> **DONE.** `phases/triage-fix.md`: `gh pr merge --auto` when available, else pause and ask; never
> advance to `parity` on an unmerged fix.
Fixers create PRs but the orchestrator doesn't wait for CI or merge them before
the next parity run. In a real project with branch protection the PRs sit open
and the dev server stays unpatched. Add a step: after each fixer creates a PR,
check if auto-merge is enabled; if not, pause and ask the user to merge.

### 3d. `template-bootstrap` for FastStore — OBSOLETE

> **OBSOLETE.** `phases/repo-setup.md` Step 0 checks/clones/creates the repo, and FastStore now
> copies `deco-sites/storefront-faststore` — there is no Onboarding question to stall on.
The skill says "user must provide the repo (created via VTEX Onboarding)". This
is correct but needs a cleaner UX: the orchestrator should detect if the target
dir already exists and skip the question; if not, give the user the exact
Onboarding URL and wait. Currently it would just stall.

### 3e. State file location — DONE

> **DONE.** `SKILL.md`: `target.dir` if set, else walk up to a `package.json`/git remote matching
> `target.repo`, else ask.
`.parity/migration.json` is created in "the TARGET repo". When the user runs
`/parity:migrate` from a different directory (e.g. the parity repo itself), the
file goes in the wrong place. The orchestrator should walk up from `cwd` looking
for a `package.json` that matches `target.repo`, or ask explicitly.

---

## 4. Tests — DONE

> **Status (2026-09-29):** 4a–4d are all covered — `tests/migrate/plan.test.ts`,
> `tests/migrate/sources.test.ts` (incl. `detectSource`), and `resolveExplicitPages` in
> `tests/commands/run-page-pairs.test.ts`. The plugin layer's own guard is `check-refs` plus
> `tests/plugin/manifest.test.ts`.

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

### 4c. Integration test for the `run.ts` pair syntax — DONE
Extend `tests/commands/run-page-pairs.test.ts` to cover:
- A `--pages-file` with mixed simple and arrow entries produces the right `PagePathPair[]`.
- `resolveExplicitPages` with both `pagesFile` and `pagesList` set: file wins.

### 4d. Integration smoke test for `parity migrate --source`
Add a test that creates a temp dir with a minimal `deno.json` + `fresh.gen.ts` +
`sections/Hero.tsx`, runs `detectSource`, and checks that the inventory returns
`Hero` with `role: "section"`. No network call needed.

---

## 5. Real migration dry-run

> **PARTIAL.** Real runs happened (VTEX IO → FastStore v4, #230; a deco/Fresh store, #181 and §16). Not yet
> traced end to end: deco/Fresh → TanStack through `deco-migrate` + `/parity:migrate`, with
> per-agent time/tokens — which is what §2's porter tiering is waiting on.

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

## 6. FastStore v4 — template bootstrap automation — RESOLVED

> **RESOLVED.** `phases/repo-setup.md` + `target-faststore-v4/SKILL.md`: copy
> `deco-sites/storefront-faststore`, set the store via env or `discovery.config.js`.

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

Both follow-ups named here are now written:
`knowledge/faststore/seo-metadata.md` (metadata, the title-template trap, JSON-LD,
two sitemaps, robots on preview hosts) and `knowledge/analytics/gtm-porting.md`
(tag inventory, the load-gate vs send-gate seam, `dataLayer` timing, consent
mechanics, the deploy-ordering invariant). Both were previously only measured by
`parity` checks and never explained to an agent that has to write the code.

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

## 10. `reviewer` agent not written — RESOLVED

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

## 11. `commands/resume.md` not written — RESOLVED

**Why it matters:** The plan listed four commands: migrate, status, validate,
resume. `resume.md` was never created, so `/parity:resume` doesn't exist.

**Fix:** Write `commands/resume.md`. It reads `.parity/migration.json`, finds the
last completed phase, and re-enters the orchestrator from the NEXT phase. Useful
when a session is interrupted mid-run (the most common case, as migrations take
many turns).

---

## 12. Root `AGENTS.md` / `CLAUDE.md` missing — RESOLVED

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
phase); the template scaffold gets no deploy workflow — the deco control plane
deploys on push, set up by the `deployer` agent (`SITE_CREATE` over MCP).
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

## 15. `sync-skills` not in root workspace scripts — RESOLVED

> **RESOLVED.** Root `package.json` has `sync-skills` and `sync-skills:check`.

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
migration (store-g prod × candidate). These are the findings that survived that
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

Verified against store-g: 3 Web Animations entries pinned to frame 0 and paused,
1 media element paused and rewound, and the element's computed styles identical
across two reads 600ms apart.

**It did not fix the case that motivated it.** The Alert Tipbar still reads as
100% unstable against itself, for a different reason entirely — see 16h. The
"the tipbar is animated" reading in the original write-up was wrong; the
animations were real but they were not what moved those pixels.

Still open from the original idea: pinning `Math.random` / `Date.now`.

Measured since: the checks themselves are deterministic on a frozen input (a recording replayed
twice is identical, `tests/determinism/`), so any run-to-run score movement comes from capture.
Two live captures of an unchanged site have not been compared.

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


## 17. `vtex-cms` — what the extraction left open

The Content Platform CLI moved to its own package (`@decocms/vtex-cms`, PR #446) and then to its
own repo, `decocms/vtex-cms`, which is where the open items below get worked on. Its read and
branch calls are the Admin UI's own, read off its bundle, and several were verified read-only
against a live account. What is still open:

### 17a. Validate entry `data` against the schema before committing
The platform validates almost nothing server-side; the Admin's entry **form** does, before it
commits. `push`/`import`/`create` only check that every section is published (`unrenderableSections`)
and read the result back from the data plane. They do not check field types, required props or
locale keys. The form-page bundle (`/content-platform/branches/[branchId]/form/...`) was not in
the capture that produced the branch calls — save that page's JS and port its validation.

### 17b. Browser login, verified end to end
`vtex-cms login` reimplements the toolbelt's OAuth loopback (`src/auth.ts`) and is covered against
a faked VTEX ID. It has not yet been run against real SSO. The refresh path (`refreshtoken/admin`)
is likewise only tested against a fake.

### 17c. Response shapes not pinned
- `branch validate` prints the pre-publish check raw; its shape has not been seen.
- `branch create` falls back to finding the new branch by name when the POST does not echo it —
  whether it does is unconfirmed.
- `rm --branch` (delete-on-merge) refuses entries with pending branch changes. That rule is
  stricter than anything observed in the Admin; relax it once the Admin's own guard is read.

### 17d. Not built on purpose
`merges` (publish a branch) and scheduled publishing (`PUT branches/{id}` with `mergedAt`) exist in
the Admin's API. Publishing stays a human action; `open --branch` gets them to it.

---

## 18. Studio task board — reading it, not just writing to it

`parity studio tasks|show|take|move|comment` (PR #449) made the board readable; before it,
`plan board --board studio` only pushed parity's page cards. Open:

- **Assignee.** `take` cannot set `assigneeId`: the token in use cannot list org members
  (`ORGANIZATION_MEMBER_LIST` answered empty), so there is no reliable user id. The name goes in a
  comment instead. Needs a "who am I" from the Studio side, or a member-list permission.
- **Write-side lanes.** Pages still map onto five columns (`LANE_TO_STUDIO`). The board now has
  nine (`approved`, `merged`, `post_deploy_validation`, `archived`); nothing parity does maps onto
  them yet, and a page card should probably never claim `merged`.
- **The orchestrator does not read the board.** A migration could take its next page from the
  client's board instead of only publishing to it — decide whether that is a direction worth
  having before wiring it.

## 19. `parity sweep` — the monthly QA sweep (shipped) and what is still open

`parity sweep` (crawl + flows + account-area/adversarial/checkout + Studio cards + trend), the
`sweeper` agent, `/parity:sweep`, `packages/parity/Dockerfile` and the `docker` publish job landed
together. Left open, by dependency rather than by effort:

- **Scheduling on the control plane is blocked on platform features, not on code.** `sweep
  schedule` builds the `JOB_CREATE` payload (k8s cron job, `ghcr.io/decocms/parity`), but the
  tenant identity this repo's users have reports `jobs: false`, and a container job's secrets
  (`secretRefs`) are super-admin only. Ask the control-plane team for: `jobs` on the org, the
  `ghcr.io/decocms/` image prefix allowed, a Secret `parity-sweep-<host>` with
  `PARITY_LOGIN_*` + `PARITY_STUDIO_*`. Until then the sweep runs anywhere with a browser.
  `E2E_RUN --schedule` (the `@decocms/qa` journey) already covers a monthly deterministic smoke.
- **Checkout is VTEX checkout-ui only.** Custom/headless checkouts get `inconclusive` at the
  first unknown step. A second driver (FastStore checkout, Shopify) is a new file in
  `engine/flows/`, same `ProbeOutcome` contract.
- **Evidence on cards is a path unless `--artifacts-url` is given.** Nothing uploads the run dir
  yet; in the k8s job the screenshots die with the pod. Either upload `screenshots/` to the E2E
  artifact bucket the control plane already has (`E2E_RUN_GET` returns presigned URLs) or attach
  them via a Studio upload tool if one appears.
- **The `sweeper` agent's exploration is unmeasured.** No run has yet shown how many of its new
  issues survive a human look; `/parity:sweep` should record `confirmed/dropped/new` per run so
  the budget (`explore_minutes`) can be tuned on data.
- **One QA for sweep and migration (partly resolves PLAN.md's "does the loop keep running after
  go-live?").** A migration now files through the same core (`parity qa file`, board cards, not
  GitHub issues), fixes with the plugin's `fixer` or — `state.qa.fixMode: "board"` — the board's
  Super Agent, and ends with a sweep of the candidate that leaves `tests/qa` and the first monthly
  baseline. Still open: the monthly job itself (scheduling, above), and whether `parity pr` in CI
  is the documented per-change gate next to `sweep regress`.
- **Selector discovery is the sweep's weakest link** (the user's own warning). Every probe that
  depends on a selector reports `inconclusive` rather than guessing, so misses are visible in
  the summary card — the next step is to read those lists across sites and add defaults.

## 20. `parity drift` — the scheduled canary is still open

`parity drift` (read-only; exit 0/1/2; JSON brief of commits, files and path groups) replaced the
raw git the `source-drift` phase and `/parity:status` used to run in prose. Not built, by
dependency rather than effort: a scheduled job that runs it and opens an issue when drift appears.

- **`.parity/migration.json` is gitignored in target repos** by the recommended rule, so a
  workflow in the target cannot read the cut (`snapshot.sha`, `reconciledTo.sha`). Either pass
  `--base` from a value the workflow can see, or decide where the cut is published.
- **The target's CI needs read access to the source repo.** `parity drift` needs a local clone
  with an upstream; a CI job has neither the credentials nor the clone today.
- Nothing here writes state: advancing `reconciledTo` stays at the end of a reconcile round.

## 20b. `parity gate` — what it leaves out

`parity gate` judges a page as it LOADS. Left out on purpose or for lack of data:

- **Interaction regressions are not caught.** A drawer that opens but ignores clicks, a cart that
  does not add, a menu that does not expand: nothing is clicked. The click probe only sees an overlay
  that is already blocking at first visit. Those stay with `parity run`'s flows and `parity states`.
- **`--golden` is used for the page list and prod's page height only.** Prod's click and first-viewport
  probes are recorded in the golden but not compared: every other rule is candidate-vs-its-own-baseline.
- **Tolerances are `assumed`** (5% / 100 px height, 10% / 3 elements, 50% document size) and have only
  been exercised on fixtures. Calibrate on a real catalog: run the gate twice on unchanged code on a
  few real pages and read the spread (the way `parity variance` does for the score).
- **The scroll is shortened** (`scrollFullPage(..., quick)`), so a lazy section that lands late can make
  height noisy on a real listing; the fix is a per-page settle, not longer waits for everyone.
- **A remote candidate is not primed**, so a page that never answers there is `inconclusive`, never
  `regressed`: the gate has no proof the server was up.
- **No CI run of the browser path**: CI installs no browser, so only the pure decision functions and
  the command wiring (browser injected) are tested; the real-browser run is a manual check.

## 21. Compared / passed counts — what still reports none

`CheckResult.compared | passed | inconclusive | unit` (`src/checks/lib/counts.ts`) landed for the
checks whose unit is an unambiguous page pair or flow step: http-status-parity, html-structural-diff,
network-summary-delta, image-loading-health, lazy-section-presence, web-vitals-mobile,
banner-aspect-ratio, visual-regression-keyframes, purchase-journey-flow, and lighthouse-scores
(which runs only under `parity vitals`, not in `ALL_CHECKS`). These still report none:

- **Page-pair checks left for a per-check read of their `continue`s** — each skips pairs for
  reasons that are "not applicable", not "not judged", and counting them as passed would overclaim:
  `section-order-parity` (skips when prod/cand sets differ — "a presence issue, not ours"),
  `third-party-scripts-parity` (skips pairs with no network on either side; its staging-vendor issues
  are inconclusive but also a finding), `picture-missing-dims` (scans cand only, no prod unit),
  `meta-seo-parity`, `content-structure` (editorial pages only, others not a unit),
  `analytics-beacon-parity`, `console-errors-baseline`, `redirects-parity`, `favicon-parity`,
  `font-parity`, `ssr-no-js`, `not-found-parity`, `plp-pagination`, `pdp-gallery-related`,
  `pdp-breadcrumbs`, `cookie-cep-modal-cls`. Each needs a decision on what "judged" means for it.
- **Flow checks judged per viewport/term, not per step**: `search-presence`, `search-autocomplete`,
  `search-results`, `search-no-results`, `cart-interactions-flow`, `login-flow`, `plp-sorting`,
  `spa-navigation-flow`, `serverfn-hover-flood`, `cart-reveal-mode-divergence`, `sweep-flows`. The
  natural unit is a (flow, viewport) or a probe, and `Issue.page` is not set for them (`plp-sorting` aside), so
  attribution would go through issue ids as purchase-journey's does. Mixed units inside one check
  (a viewport and a step) were not worth guessing.
- **No natural unit** (one-shot or aggregate): `cache-coverage`, `seo-deep-audit` (site-level files
  plus per-page audits), `footer-links-health` and `nav-links-health` (units are links, probed once
  from the home page).
- **Deck**: `report/deck-model.ts` does not read the counts yet.
- **Accepted findings on flow checks**: `recountPassed` attributes a page-less live issue by its id,
  which is right for purchase-journey (one live issue per step) and would need a `unitOf` hook for
  a flow check with several issues per unit.

Also open: single-site runs (`parity e2e`) pair nothing, so every counting page-pair check there
reads `nothing compared`. That is true, but the table has no way to say "not applicable".

## 22. `parity run --golden` — what stays open

`--golden` (prod from a recording, cand captured live) shipped for `parity run` only.

- **`section`, `states`, `heatmap`, `bench` still recapture prod.** Each has its own capture
  function, so each needs its own recorded shape; the loop that fixes one component recaptures
  prod on every measure.
- **The golden's `rc` and CEP win over today's flags.** A run uses the recording's resolved rc;
  a `--cep` typed now overrides it for cand only, so the sides can differ. Nothing warns.
- **Prod-side learning is skipped.** `learned-selectors.json` is not promoted from the golden's prod
  flows (they were promoted when it was recorded).
- **A stale golden is whole-run, not per check.** The run exits 2 and names the requests; it does
  not mark which checks rested on them.

## 23. Local dev candidate priming — what stays open

- **`cand-degraded` has known blind spots.** (1) Only URLs priming loaded have a baseline, so a
  flow-discovered PLP/PDP or a flow step cannot be marked degraded; flow-step checks still judge
  what a wedged server returned. (2) The re-request runs once, after the passes; there is no
  between-pass check and no wait-and-re-prime recovery (a server that wedges in pass 1 is only
  noticed at the end, and the later passes still run against it). (3) Capture-level evidence
  compares the document with the priming baseline of the first viewport; an unusually different
  mobile SSR would need a per-viewport baseline. (4) The link probes of `nav-links-health` and
  `footer-links-health` still fire up to 25 HEADs at once at a local candidate (only their abort
  was removed); a bounded pool would need the check to know the candidate is local.
- **Flow-discovered pages are not primed.** Flows pick their PLP/PDP at run time, so only `/` is
  primed before them; two viewports can still cold-compile a discovered route at once. Flow
  captures are not retried either.
- **Warm-up failures are not split by side.** The `cand-cold` caveat counts warm-up loads of both
  sides plus priming, so a flaky prod can raise it.
- **Priming time equals the server's compile time.** A candidate with many heavy routes pays that
  once, up front, as the `prime-cand` line; there is no cap on the number of primed URLs.

---

## 24. `click-blocker-parity` — what stays open

The check judges one state: first visit, top of the page, after settle. Not covered, on purpose:

- **Blockers that appear later** — after scroll, after a timed popup, on hover or after a click.
  The probe runs once, before the autoscroll; a newsletter modal that opens at 8s is invisible to it.
- **Low-contrast or tiny controls** — a confirm button that paints at alpha 0.1 counts as visible
  (`TOLERANCES.clickProbe.paintAlpha`). The check says "the layer paints something", not "a person
  can read it".
- **Non-modal `dialog[open]`** is judged by its box coverage like any other layer, so a small
  empty one is not a blocker. Only `showModal()` dialogs count as page-wide.
- **Single-site mode** (`parity e2e`/`audit`) skips: there is no prod to say what "usable" means.
  An absolute version (any invisible full-viewport layer is a defect) is a small follow-up.
- **Grid** is 5x5 and unmeasured; a thin blocker strip (under 20% of the grid) is dropped as noise.
- **Stack-variant guard** (`withSameVariant`) is not applied: a Fresh-vs-TanStack A/B pair is judged.

---

## 25. `first-viewport-ssr` — what stays open

The check compares the final DOM with the raw navigation response, section by section. Not covered,
on purpose or for lack of data:

- **`ssr-no-js` is unchanged.** Its pass threshold (200 chars, or 30% of prod's text) is not what let
  a deferred header through: it measures the whole page, and a footer plus body copy carry the number.
  No page-wide threshold can see one deferred section, so this check does it per section. A
  stricter `ssr-no-js` would only add false positives.
- **Sections without a manifest key or a landmark.** A stack that emits neither (a bare `div#root`
  SPA with no `header`/`main`) yields no sections, so the pair is inconclusive, not clean. A
  fallback that segments `body` by its top-level children is the follow-up if such sites show up.
- **Sections still skeletons in the final render** (the deferred section never resolved before the
  probe ran) have the same content on both sides and are not judged; that is a blank-section problem
  for the visual checks.
- **Server HTML for bots vs people.** Deferral can be disabled for crawlers; the probe reads the
  response the capturing browser got, which is the human one.
- **Dev servers.** "Whole page deferred on a localhost cand" is inconclusive; the rule is inferred
  from what `ssr-no-js` protects against, not measured against a dev build of every framework.
- **Thresholds are `assumed`** (`TOLERANCES.firstViewportSsr`): 5% viewport share, mean server
  share <= 0.5, 20 chars of text. A calibration over several storefronts is the follow-up.
- **One finding per page x viewport x section**, so a deferred header on 5 pages and 2 viewports is
  10 medium findings (one issue group). The score divides by pages, so it costs a few points, not a
  cap; if that is too loud for a flaw prod shares, weight the `improve:` family lower in `verdict.ts`.
- **Single-site mode** (`parity e2e` / `audit`) skips: the "prod has it too" distinction needs a prod.
  An absolute version (any deferred first-viewport section is a medium) is a small follow-up.
- **Sections the server renders but the client replaces with something else** (an A/B swap) read
  as rendered; the probe compares quantity of content, not identity of it.

---

## 26. Dev-server findings — what stays open

- **Detection is marker-based.** `?v=<hash>` module URLs and the HMR websocket are not used (the
  first is common on prod assets, the second is not in `network`). A dev server whose framework
  leaves none of the listed markers is judged as a normal host. Add the marker to
  `checks/lib/dev-server.ts` when one turns up.
- **Run-level, not per page.** One dev marker anywhere in cand's captures marks the whole cand side.
- **Not touched:** `serverfn-hover-flood` and the flow timing in `purchase-journey-flow` read
  request counts/timings on cand; no false finding seen from a dev server yet.
- The `cand-staging-host` caveat still fires for any loopback cand (it is about noindex / vendors,
  a different claim); a local production build keeps that leniency.

---

## 27. `parity capacity` — what it assumes instead of measures

- **Per-agent footprint is assumed.** 1.5 GB / 2 cores / 1 GB disk per agent come from one
  laptop (3 agents tipping 16 GB into swap), not from sampling an agent's process tree. Measuring
  the resident set of a real fixer (dev server + Chromium + gate) and replacing the `assumed` basis
  in `src/commands/capacity-tolerances.ts` is the next step.
- **Admission, not scheduling.** It answers "now"; two orchestrators checking in the same second can
  both be admitted. Fine for one orchestrator re-measuring before each start.
- **Containers.** Memory is capped by cgroup v2 `memory.max`/`memory.current`; cgroup v1 is not read.
  Cores come from `os.availableParallelism()`, but `os.loadavg()` is the host's, so on a shared
  host the load term over-counts other tenants (conservative, never optimistic).
- **Not measured:** GPU and thermal throttling (a hot laptop is slower at the same load), memory
  pressure beyond swap ratio (macOS `memory_pressure`), disk IO saturation, and Windows swap/load
  (both read as unknown, so Windows always runs one at a time).
- **Worktree hygiene is prose.** The orchestrator removes a fixer's worktree after merge/close via
  `runner`; there is no `parity` command that lists stale worktrees and their size.

## Priority order for a follow-up PR

**Audited 2026-09-29** — every item was checked against the code, not against its own label.
Closed since the last pass: 3a–3e, 4a–4d, 6, 15, and §2's runner/reviewer/specialist bullets.

What is actually left, most useful first:

1. **17a — schema validation before a CMS commit.** The platform does not validate; today a
   wrong field type or locale key commits and breaks the page. Needs the Admin form's bundle.
2. **§1 — skills round 2.** Nobody has read the kept skills end to end. Includes replacing the
   two `tanstack/*` stubs with the upstream files (checked against current `@decocms/start`) and a
   live `sync-skills:check` (needs `gh auth`).
3. **§5 — a traced deco/Fresh → TanStack run**, with per-agent time and tokens. Unblocks §2's
   porter tiering with data instead of a guess.
4. **17b/17c — verify `vtex-cms login` against real SSO** and pin the unseen response shapes.
5. **§18 — Studio board follow-ups** (assignee, the new lanes, whether the orchestrator reads it).
   **§19 — sweep follow-ups**: platform `jobs` feature for the cron job, artifact upload for card
   evidence, a non-VTEX checkout driver.
6. **16e** — the heatmap mask ceiling, once more than one site has been measured.
7. **Unbounded pages, what the first fix leaves out.** `scrollGrowth` bounds pages that append
   on SCROLL. Not covered: "load more" BUTTONS that need a click (the scroll never triggers
   them, so the page reads as bounded and the two sides can still differ by what was clicked);
   virtualised lists that REMOVE nodes as they leave the viewport (counts then depend on the
   final scroll position, not on batches); the other count-based checks (`lazy-section-presence`,
   `content-structure`, `plp-pagination`) which still read an unbounded snapshot as-is; and the
   visual comparison of the common region when heights differ (today the pair is inconclusive
   instead of cropped to the shorter side). The cap values (`TOLERANCES.scrollGrowth`) are
   `assumed`: measure them on a few real listings before moving them.

8. **Token failover, what the first cut leaves out.** (a) Unconfirmed in the docs: whether a
   `--bg` session honours a `CLAUDE_CODE_OAUTH_TOKEN` exported by the dispatcher (the docs say
   background sessions take credentials from the supervisor), so the failover resume is a plain
   `claude --resume <id> -p` child, whose output goes to `.parity/resume.log`, not a `--bg` job
   visible in `claude agents`. (b) Only unambiguous reset times are parsed (epoch after `|`, ISO);
   "resets 3pm (tz)" falls back to a 5h window. (c) `.limits.json` is read-modify-write without a
   lock. (d) The existing hook reads `error_type`/`error_message`, the docs name the fields
   `error`/`last_assistant_message`; only the new code falls back to both, so `paused`/`gave-up`
   events still carry an empty `errorType` on current Claude Code. (e) Nothing detects a revoked
   or expired token file; the pool just keeps selecting it.

9. **`parity gate`: what the fixed-depth read does not see.** The gate reads height, element count
   and first-viewport controls over the first `gateDepthViewports` (4) screens; a regression below
   that (a footer, a lower shelf, the 2nd batch of a feed) is not seen, and a page shorter than the
   depth that appends on scroll is still bounded only by the growth cap. Interaction regressions
   (drawer, menu, cart, a "load more" that no longer loads) are invisible to it: those are `run`'s
   flows and `parity states`. A header hidden on mobile is not flagged when it holds fewer than
   `viewportDropMin` of the first screen's controls (measured: the first-screen count moved 23% between
   two captures of an unchanged listing, which bounds how low `viewportDropRel` can go). Depth 4 and
   the tolerances are `assumed`: measured on one storefront, not a corpus. Time is ~3 s per cell, of
   which ~1.5 s is the navigation and the fixed `settleMs`; shaving it further needs a readiness
   signal instead of a timer.

Two calls belong to a person, not a queue: the name of the isolated-component command
(`PLAN.md` §9.5) and whether `heatmap`'s noise number and `parity variance` become one concept.

(#5 agent end-to-end dry-run: a real site was migrated successfully in a separate
session — the flow is validated.)

## `parity timeline` — what is left open

- **Rework** (commits touching a file the previous round touched, findings that reappear) is not
  reported: `commit` events carry no file lists and findings are not logged per round. Needs the
  commit hook to record changed paths, or a findings event from `parity run`.
- **Findings closed per token** is not derivable for the same reason.
- **Machine load over time** is only the `capacity` snapshot at each `agent-start`; no sampling.
- **Tokens are read after the fact** from the transcripts the events point at, not by the hook:
  whether the subagent transcript is flushed when `SubagentStop` fires is undocumented. A migration
  whose transcripts were deleted shows "not measured". Per-tool sizes are an estimate.
- Unconfirmed in the docs: that `PostToolUse.tool_response.agentId` equals `SubagentStop.agent_id`;
  if it does not, background agents appear as unmatched.
- The cockpit feed shows the new event types with its generic row; icons are not added.

## `parity run` speed — what is left open

Profiled with `parity run --timings` on one storefront (4 pages x 2 viewports, `--golden`); the
skeleton wait was the one cost that was waste, and it is gone. What remains, in the order the profile
ranks it (summed effort of the captures after the change, which still add up to far more than the
wall-clock because they overlap):

- **The scroll steps themselves** (about 150 s summed, the largest cost left): 400 ms per step plus a
  bottom and a top wait, on a page of 40-60 steps. It exists so lazy images land before the
  screenshot; shortening it blindly changes screenshots. An adaptive step (go on once the images in
  the viewport are `complete` and the DOM has been quiet for a tick) is the candidate, and it needs
  its own equivalence run: it changes what is on the page at each screenshot.
- **Settle (2 s in a flow, 4 s in the visual pass) and `networkidle` (6 s cap, plus a 3 s one after the
  scroll)**: every page that never goes idle (analytics beacons) pays the whole cap, about 60 s
  summed. Same trade: they decide what a capture looks like. A cap that ends when only third-party
  beacons are in flight is the candidate.
- **Vitals warm-up** (one throwaway load per page and capture, about 35 s summed): it exists so a cold
  first hit is not read as a regression. A visual-pass capture reads its vitals too, which is why it
  warms; skipping it where nothing reads those vitals needs the check that reads them to say so.
- **Concurrency.** A local candidate gets 2 contexts in the visual pass (`--golden` leaves prod's 4
  unused), and the collect phase is one chain per viewport, so the mobile chain ends at 35-60 s and
  the desktop one at 120 s. Running the visual pass during collect would hide most of the shorter
  of the two, but both would then compete for a dev server that wedges when requests overlap; it needs
  the candidate to be known as a production build, which is only visible after the first capture.
- **The flow pages and the visual-pass pages are the same pages, captured twice** (home always; the
  listing and product when `--pages` names the flow's own). They differ on purpose (settle, timeout,
  device scale, scrollbars), so the second is not a copy of the first. Merging them needs a capture
  that satisfies both.
- **Listings that append on scroll are still cut at the 45 s scroll budget** when the growth cap is
  not reached first; the height of such a page is still a function of machine speed. The verdict
  does not read it (not compared), but a pair where one side is cut by time and the other by growth
  events says only `other`. Recording the golden with the same build as the candidate keeps both
  sides on the same rule.
- **`--flows none` has no per-flow form**: `--flows` names the flows to run, so keeping the cheap
  `homepage`/`plp`/`pdp` ones and dropping only the purchase journey is `--flows plp,pdp`, which also
  changes which pages the flow-fed checks see.
- **The 173 s "step"** in the original report is a flow's elapsed time, not one step: the failed
  add-to-cart itself took 13 s; the rest was the three full captures (home, listing, product) that
  precede it in the chain. Faster captures shorten it; no step-level timeout was changed.

## Autonomous loop — what is left open

- **Restart the orchestrator with a clean context.** Measured on a real run: the orchestrator's own
  context was 65% of all tokens after 13 minutes, and an agent whose only job was waiting for a
  process cost 140k tokens. This change shortens what it writes (round files, no pasted files, one
  blocking wait) but its context still only grows. Next step: when it passes a threshold, end the turn
  after writing the round file and let a fresh session continue through `/parity:resume`, which
  already reads everything from state.
- **`/parity:sweep`, `/parity:report` and `/parity:catalog`** still ask their own questions: they are
  standalone commands, not the migration loop, and are not covered by the contract.
- **Unconfirmed against the docs:** that the Stop hook's `decision: "block"` fires on every turn of a
  `claude -p` session (the headless page says plugin hooks load unless `--bare`; the Stop page does not
  mention `-p`), and whether `background_tasks` lists a background subagent from the Agent tool. The
  hook falls back to the lifecycle events when the list is absent.
- The parked-question file is written by `runner` with a heredoc, so a malformed line is possible;
  `parity` has no `question` command yet. Readers count malformed lines and `/parity:status` shows
  the count.
- The cockpit renders `question-parked`, `question-answered`, `run-parked` and `stalled` with its
  generic row.

## `parity probe`: left out

- Hover, typing and multi-step flows (one interaction only: `--click`); those stay with `states` / `run` flows.
- Layout-visible text: `--text` reads HTML text blocks, so CSS-hidden text counts. `--select` reads the live DOM.
- Geometry from a recording: sections, boxes and clicks need `--prod` live; the recording could store section tops/heights.
- Cand priming/cold-start handling (the gate has it): a cold dev server answers late, warm it first.
- `--golden` defaults to `--scroll full`, which walks a feed for ~20 s; a recorded depth would let both sides stop at the same place.

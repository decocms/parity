# Phase: stage + the page loop + CMS content

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

## Stage — what the run is allowed to care about

A migration is not one undifferentiated pile of work. `state.stage` scopes what
`triage` reports and what gets imported from the target's backlog, so the run
works on the CURRENT goal instead of everything at once.

**`pages` is the default.** `[ask:contract]` The stage is a contract item: `discovery`
shows it with its default, so a different answer is one word away, and nothing here
asks again:

> Scope: stage `pages`, closing one page at a time, starting with `/`.
> Say `components` if the target is a fresh scaffold with nothing built, or
> `polish` if every page is already closed.

Why `pages` and not `components`: with a global queue you get five issues from
five different places and no page ever finishes, which is the state every real
run has been complained about in. A closed page is something you can show
someone. `components` exists for the from-zero scaffold, where there is no page
to close yet, and `--stage` overrides in either direction.

Never silently default to something the user did not see — the contract message is
where they see it. The stage decides what
work is even allowed to surface, so an invisible default is how the wrong queue
shows up with nobody knowing why.

| stage | goal | triage reports ONLY | explicitly deferred |
|---|---|---|---|
| `components` | build the missing sections — for a from-zero scaffold, where no page exists to close | build failures, runtime errors, missing/partial components, FastStore 3-point invariant breaks | CSS tokens, i18n, CLS, perf optimization, bundle, analytics/GTM, SEO, a11y contrast (a perf **regression** is never deferred) |
| `pages` **(default)** | close pages **one at a time** (see "The page loop") | above, plus pages `pending`/`code` (route missing, or content unpublished), whitelist gaps blocking a page — scoped to `state.currentPage` | same as above, plus anything belonging to another page |
| `polish` | parity/quality pass | everything: CSS tokens, i18n, CLS/LoadingFallback, bundle, analytics, SEO, a11y (perf optimization is not a stage: it runs once pre-go-live, in any stage) | — |

**Why this exists.** A mature target's repo and backlog are full of polish work.
Run an unscoped survey on it and you get a queue of bundle-size, Lighthouse,
GTM/analytics and color-contrast issues — real, but not what the user is doing
right now — while "component X is not built" and "page Y has no content" never
surface at all. Deferred items are NOT filed as issues: they stay in the backlog
file until the stage reaches them. Say what was deferred; never silently drop it.

## CMS content

A page can be `code` (route built) and still render empty, because the content
lives in the target's CMS and nobody typed it. That is a phase of its own now —
load `skills/migration-orchestrator/phases/content.md` when a page's code is
green and its content is not. It runs per page, inside this loop, before the
page closes.

## The page loop — `stage: pages`

While the stage is `pages`, the unit of work is **one page**, not a global queue.
Set `state.currentPage` and work it to closure before moving on.

**Why.** With a global queue you get five issues from five different places and
no page ever finishes. The stage tells you what KIND of work counts; it never
tells you WHERE. A page that closes is something you can show someone.

**Order — globals first.** Global components (header, footer, nav) are NOT page
members in the capture, so they never show up in a page worksheet. Settle every
component with `scope: global` before walking pages, then walk the **active
milestone's pages** (`state.milestones[activeMilestone].resolved`, in that order),
then the remaining milestones', then the rest of the site by `kind`:
`home` → `plp` → `pdp` → the rest. With no milestone recorded, the default
milestone applies (see below), which is that same `home` → `plp` → `pdp` order plus
`cart` and `checkout`. Skip this and a global fix reopens pages you
already closed.

**The cycle**, per page, replacing the global `triage → fix` while the stage is
`pages`:

1. Read the worksheet, via `runner`:
   `parity plan page <path> --dir <target.dir>/.parity --cand <cand url> --json`
2. `build` rows → one `porter` each, dispatched with a Task brief (same fork as `porting`;
   `source_dir` and the row's failing checks go in the brief). Flip each with
   `parity plan set-status <name> done` when it lands. `done` alone reads "unmeasured" on the
   hub: the `validate` step below (or `parity plan audit --only "<name>"`) is what records the
   verdict.
3. `validate` rows → **make sure the candidate is serving the current code
   first** (the `qa` agent cannot verify that for you outside a PR: `pull` and
   restart the dev server via `runner` if anything landed since the last round).
   Then invoke the Task tool with `subagent_type: "qa"`, passing:
   `scope: "component"`, `name`, the row's `selector`, `prod_url`, `cand_url`,
   `target_dir`, `plan_dir`. The plan has no cand-side selector — pass
   `cand_selector` only if a porter reported one.

   It runs `parity heatmap` (zero tolerance), looks at the diff
   images, records `parity plan verify` itself (`pass` / `fail` /
   `inconclusive` — the third keeps the row on the worksheet instead of
   settling it), and returns `approved` or not.
   **Do not re-run `plan verify` after it** — it already did, and a second write
   with a different note is how the plan starts disagreeing with itself.

   The worksheet's own `command` is still the right thing to run by hand when
   you want to UNDERSTAND a delta — `parity section` explains, `parity heatmap`
   decides. And a `qa` verdict of `inconclusive` is not a pass: it means nothing
   was measured, so the row stays open.
4. A `fail` becomes a card, through the same filing as `triage`
   (`phases/triage-fix.md`): pass the `qa` reply to `triager` as `qa_findings`
   with `page`, `issues_path: <target.dir>/.parity/qa/pages-<page-slug>.json`, then
   `card-reviewer` on the `parity qa file --json` dry run, then `parity qa file
   --yes`. Its `page` MUST be set (rubric: "Migration findings" in
   `skills/board-task-writing/SKILL.md`) — the board dedups by title, so two pages
   sharing a component would collide otherwise. Who fixes it follows
   `state.qa.fixMode`.
4b. **Whenever the USER points at a defect the tooling did not surface**, record
   it before fixing it: `parity plan touch <page> --dir <target.dir>/.parity`.
   That counter is the one number that says whether this loop is converging —
   one real page took fourteen rounds of pasted screenshots. Do not record your
   own findings; the metric is specifically about work the instruments missed,
   so inflating it with tool output destroys the signal.
5. `as-is` and `upgrade` rows → **no issue, ever**. They are decided. Report them
   in the round summary so the user sees they were considered, not skipped.
6. Page closes on **evidence**, not on an agent saying so. All four:
   - the worksheet returns `ready: true` (nothing left to build or validate);
   - every component on the page has a recorded `verified` verdict;
   - `parity section --box-tree` on the page's own root selector is clean, or its
     remaining deltas were explicitly accepted (an `as-is` decision — the user's, or
     a recorded delegated one — with the numbers in the note — "close enough" without the numbers is how a
     page reopens two rounds later);
   - `parity states` on the page's interactive components reports no LOST hover
     effect and no `missing-transition`. Layout parity with dead hovers reads as
     finished and is not: it is the complaint that arrives after sign-off;
   - the build is green at the commit that closes it;
   - and the page's own components pass `qa` with `--viewports all`. The
     per-component loop runs two viewports to stay fast; closing a page is the
     moment to pay for the full sweep, because a breakpoint that only breaks at
     1024px is invisible to both of them.

   Then set the page status:
   `done` if content is live, `code` if the route works but the CMS has nothing
   published.
7. Refresh the board (`parity plan board`, with `--board studio` when that is the
   destination) so the closed page moves lane and the client sees it. Then next
   page — **one page at a time**: do not open work on the next until this one
   closes or the user explicitly deprioritizes it (`[ask:contract]`: only a contract
   change or a `/parity:decide` answer deprioritizes; a page that cannot close is
   parked, with its blocker, and the next page starts).

### Milestones — what ships first

The owner picks what ships first (`intake.scope.milestones`; absent: the default
**"Fluxo de compra"**, id `purchase` = kinds `home`, `plp`, `pdp`, `cart`, `checkout`
+ flows `purchase-journey`, `checkout` up to `select-payment`). At discovery/plan time,
run `parity milestones --dir <target.dir>/.parity --json` (via `runner`) and record the
result in `state.milestones` (`[{id, name, pages, flows, resolved, missing}]`), with
`state.activeMilestone` = the first id. `missing` holds entries no plan page matched (a
checkout the crawl cannot reach): they are kept, never dropped, and said out loud in the
next round summary under their own heading.

- The page loop and `triage-fix.md` order work **active milestone first, then reach**.
- A milestone closes when `parity readiness --milestone <id>` exits 0 (and, if it has a
  `target`, `done` is true, see below), or the owner accepts it (`/parity:decide`). Then advance `activeMilestone` to the next one, emit
  `parity event milestone-change --dir <target.dir>/.parity --data '{"from":"<id>","to":"<id|null>","reason":"readiness-pass|owner-accepted"}'`,
  and move on; after the last milestone the rest of the site follows the old order.
- **A milestone with a `target`** (a score every page of it must reach together) is
  delivered only when `parity milestones --dir <target.dir>/.parity --json` says
  `done: true` for it. Read that field; never judge the score yourself, from the round's
  headline score or from one page's number: `done` also needs ONE run that compared every page of the milestone (`attainment.together`: its `runId`, and
  how many pages are at target in that run), because a per-page reading can be rounds old and a shared
  component (header, footer, card) may have regressed it since. When the per-page numbers all close but
  `together` does not (`runId: null`, or `atTarget < total`), the next step is a `parity run` over
  ALL the milestone's pages (`--pages`), not a fix; its result is what `done` reads.
  `done` is false for any page not measured yet
  (`score: null`), for an entry in `missing`, and for an empty milestone, and none of those is
  a pass. `attainment.complete` has `atTarget`/`measured`/`total`/`pct` for the round summary
  ("11/15 pages >= 97, 15 measured"), and `attainment.pages[]` the score and run of each page.
  The pages with `atTarget: false` are what the next `triage`/`fix` round works on: pass them
  as `milestone_pages`, lowest score first; a page with `score: null` needs a measurement
  (`parity run --pages`), not a fix. `targetInvalid: true` means the `target` is not a number
  from 0 to 100: say so and ask the owner, do not treat the milestone as ungated.
- Deferred items of the closed milestone (open cards, `missing` entries, `unknown`
  readiness items) are listed in that round's summary, never dropped.
- `[ask:judgement]` A milestone that cannot pass because a page is `missing` or a flow
  is `unknown` for a reason outside the run: the conservative answer is to park it
  (`.parity/questions.jsonl`: "accept the milestone without X?") and go on to the next
  milestone, recording `reason: "parked"` in the event.

**Cap.** Same 5-issues-per-round ceiling as `fix`. What does not fit stays on the
worksheet, which is derived from the plan and regenerates — it is not a queue that
can go stale.

**Never mark `as-is` or `upgrade` on your own authority.** Both mean "stop opening
work for this", and only the user gets to say that — in the chat, in a
`/parity:decide` answer, or once, in advance, as the contract's decision policy.
`[ask:judgement]` When a component looks deliberately different or deliberately
better:

- `autonomy.decisions: "delegated"` → `onDoubt: conservative` applies: file it as a
  defect and keep matching prod. Only when it survives its cycles (2 review/QA
  cycles, or the round budget) and the numbers are in hand, settle it `as-is`, with
  the numbers in `--note`, logged `delegated: true` and shown under **Delegated
  decisions** in the round file and the final report. `upgrade` needs a reference
  site the user or the source named (`parity plan set-reference`); with none, it is
  not available to a delegate: park it.
- `autonomy.decisions: "owner"` → file it as a defect for now, **park** the question
  and carry on:

> `product-shelf` on `/` does not match prod. It looks like a deliberate
> replacement rather than a defect. Mark it `upgrade` (against which reference
> site?), `as-is`, or keep it a defect? Applied meanwhile: defect.

An agent that files these without either grant is exactly how a real gap disappears
from view; with the grant, the log is what keeps it visible.

**PR mode** (set at `discovery`, `budget.stackPrs`):
- **merge** (default) — independent PRs off `main`, merged one at a time; the
  `fix → parity` loop re-scores after each round.
- **stack** — fixes chained (each PR based on the previous), nothing merged; the
  top PR's preview shows every fix together. `fix → stack-review → done`. Choose
  this when the user asks to stack fixes / get one preview with all fixes / not
  auto-merge (`[ask:contract]`: chosen in the contract message, never mid-run).

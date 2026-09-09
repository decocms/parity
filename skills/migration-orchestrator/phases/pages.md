# Phase: stage + the page loop + CMS content

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

## Stage — what the run is allowed to care about

A migration is not one undifferentiated pile of work. `state.stage` scopes what
`triage` reports and what gets imported from the target's backlog, so the run
works on the CURRENT goal instead of everything at once.

**`pages` is the default.** Confirm it rather than asking open-ended — show the
table and say which one you are about to use, so a different answer is one word
away:

> Working in the `pages` stage: closing one page at a time, starting with `/`.
> Say `components` if the target is a fresh scaffold with nothing built, or
> `polish` if every page is already closed.

Why `pages` and not `components`: with a global queue you get five issues from
five different places and no page ever finishes, which is the state every real
run has been complained about in. A closed page is something you can show
someone. `components` exists for the from-zero scaffold, where there is no page
to close yet, and `--stage` overrides in either direction.

Never silently default to something the user did not see. The stage decides what
work is even allowed to surface, so an invisible default is how the wrong queue
shows up with nobody knowing why.

| stage | goal | triage reports ONLY | explicitly deferred |
|---|---|---|---|
| `components` | build the missing sections — for a from-zero scaffold, where no page exists to close | build failures, runtime errors, missing/partial components, FastStore 3-point invariant breaks | CSS tokens, i18n, CLS, perf, bundle, analytics/GTM, SEO, a11y contrast |
| `pages` **(default)** | close pages **one at a time** (see "The page loop") | above, plus pages `pending`/`code` (route missing, or content unpublished), whitelist gaps blocking a page — scoped to `state.currentPage` | same as above, plus anything belonging to another page |
| `polish` | parity/quality pass | everything: CSS tokens, i18n, CLS/LoadingFallback, perf/bundle, analytics, SEO, a11y | — |

**Why this exists.** A mature target's repo and backlog are full of polish work.
Run an unscoped survey on it and you get a queue of bundle-size, Lighthouse,
GTM/analytics and color-contrast issues — real, but not what the user is doing
right now — while "component X is not built" and "page Y has no content" never
surface at all. Deferred items are NOT filed as issues: they stay in the backlog
file until the stage reaches them. Say what was deferred; never silently drop it.

## CMS content — dispatch to `cms-writer`

A page can be `code` (route built) and still be empty, because the content lives
in the target's CMS and nobody typed it. On a FastStore v4 target that CMS is
VTEX's Content Platform, and `parity cms` writes to it — so "waiting on CMS
content" stops being a phase that ends in the Admin.

**You do not run these commands.** Dispatch `cms-writer`, one entry per call,
with the content type + entry id (or slug), the branch id, and the change. It
returns `{ok, entry, commit, signal, blocked}`.

Two things you own, because they are decisions and not execution:

- **The branch.** Pick one working branch for the migration and pass its **id**
  to every call. Never `main` — promoting content to the live site is a human
  action in the Admin, where whoever owns the content reviews the diff.
- **`blocked` replies.** The common one is authentication: the toolbelt token
  expires in about a day, and `vtex login` opens a browser for SSO that no agent
  can complete. When `blocked` names a login state, **stop and ask the human to
  run the command in the message**, then resume. Do not retry, and do not accept
  "I edited it in the Admin instead" — that is the manual work this removes.

Needs `PARITY_CMS_ACCOUNT` and `PARITY_CMS_STORE`. Reference: `docs/cms.md`.

## The page loop — `stage: pages`

While the stage is `pages`, the unit of work is **one page**, not a global queue.
Set `state.currentPage` and work it to closure before moving on.

**Why.** With a global queue you get five issues from five different places and
no page ever finishes. The stage tells you what KIND of work counts; it never
tells you WHERE. A page that closes is something you can show someone.

**Order — globals first.** Global components (header, footer, nav) are NOT page
members in the capture, so they never show up in a page worksheet. Settle every
component with `scope: global` before walking pages, then go by `kind`:
`home` → `plp` → `pdp` → the rest. Skip this and a global fix reopens pages you
already closed.

**The cycle**, per page, replacing the global `triage → fix` while the stage is
`pages`:

1. Read the worksheet, via `runner`:
   `parity plan page <path> --dir <target.dir>/.parity --cand <cand url> --json`
2. `build` rows → one `porter` each (same fork as `porting`, and pass
   `source_dir` the same way). Flip each with
   `parity plan set-status <name> done` when it lands.
3. `validate` rows → run the `command` the worksheet already built for you (it is
   a ready `parity section` invocation, pointed at the row's reference), then
   record the outcome: `parity plan verify <name> pass|fail --note "<what you saw>"`.
4. A `fail` becomes an issue. Title MUST carry the page (see `issue-loop`) — dedup
   is by title, so two pages sharing a component would collide otherwise.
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
     remaining deltas were explicitly accepted (an `as-is` decision by the user,
     with the numbers in the note — "close enough" without the numbers is how a
     page reopens two rounds later);
   - `parity states` on the page's interactive components reports no LOST hover
     effect and no `missing-transition`. Layout parity with dead hovers reads as
     finished and is not: it is the complaint that arrives after sign-off;
   - the build is green at the commit that closes it.

   Then set the page status:
   `done` if content is live, `code` if the route works but the CMS has nothing
   published.
7. Refresh the board (`parity plan board`, with `--board studio` when that is the
   destination) so the closed page moves lane and the client sees it. Then next
   page — **one page at a time**: do not open work on the next until this one
   closes or the user explicitly deprioritizes it.

**Cap.** Same 5-issues-per-round ceiling as `fix`. What does not fit stays on the
worksheet, which is derived from the plan and regenerates — it is not a queue that
can go stale.

**Never mark `as-is` or `upgrade` yourself.** Both mean "stop opening work for
this", and only the user gets to say that. When a component looks deliberately
different or deliberately better, **propose it and wait**:

> `product-shelf` on `/` does not match prod. It looks like a deliberate
> replacement rather than a defect. Should I mark it `upgrade` (and against which
> reference site?), `as-is`, or file it as a defect?

An agent that files these on its own is exactly how a real gap disappears from
view.

**PR mode** (set at `discovery`, `budget.stackPrs`):
- **merge** (default) — independent PRs off `main`, merged one at a time; the
  `fix → parity` loop re-scores after each round.
- **stack** — fixes chained (each PR based on the previous), nothing merged; the
  top PR's preview shows every fix together. `fix → stack-review → done`. Choose
  this when the user asks to stack fixes / get one preview with all fixes / not
  auto-merge.

# Phase: parity / performance / benchmark / qa-sweep

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### parity
Load skill `skills/parity-validation/SKILL.md`.
`parity-specialist` picks the right command, `runner` executes it.
**Measure with the cheap loop, sign off with the full run.** A fix round re-measures only what it
touched, so the command `parity-specialist` hands to `runner` for rounds 1..N is the loop form:
`parity run --cand <candUrl> --golden <dir> --pages <the plan's pages this round changed>
--flows none --vitals-pages 0` (`<dir>` is a `--record` of production, made once at the start with
a full `parity run --prod … --cand … --record <dir>`; re-record it if its age warning prints).
On a 4-page storefront that is about 175 s against 290 s for the full run with `--golden` and 400 s
or more without it. Two consequences: the `e2e` checks come back `skipped` (the report says
`flows-skipped`), so a loop score says nothing about the checkout; and the last measurement before
`benchmark` is the full run, with flows, which is the one that decides whether `score >=
parity.target`. Never record the loop's score as the sign-off score.
**The per-fix loop may stay `--flows none`; the round's closing measurement may not.** The command
`parity-specialist` hands to `runner` once the round's fixes are merged is the same loop form with
`--flows plp,pdp,search` instead of `--flows none` (a listing page, a product page and the header
search, each pressed in a real browser), and the page set of every round includes at least one
listing page when the site has any. Why: with `--flows none` nothing is clicked, so a filter trigger
that does nothing and a sort that changes the URL but not the order pass every round (one migration
shipped both, and its listing page was not among the loop's pages); the same pilot shipped a dead
search autocomplete through five rounds because no closing run typed into the search. The flows
need the production recording to hold them: make it with
`--record <dir> --flows purchase-journey,plp,pdp,search`. A recording made before `search` joined
the list does not hold it, and the closing run then reads `inconclusive` (a requested flow judged
nothing): re-record the golden once, at a round boundary, instead of dropping the flow.
Extract `score` from report JSON (`parity-output/runs/<id>/report.json`).
Update `parity.lastScore`.
- **Performance regressions, every round and every stage.** The closing measurement
  carries a perf read: when cand is a deployed preview add `--vitals-pages 1` (the loop's
  `--vitals-pages 0` leaves `web-vitals` nothing to judge). From its `report.json`, take the
  non-`inconclusive` issues of `web-vitals` (vitals worse than prod beyond tolerance),
  `cache-coverage` (a miss where prod caches) and `network-summary-delta` (request or weight
  blow-up). Hand them to the next `triage` as `perf_regressions`; the `triager` files a card
  for each in that round, whatever the stage, and `fix` routes it `perf-optimizer` →
  `benchmark` → `reviewer` → merge. A localhost candidate's timing, cache headers and
  request volume are not judged (`inconclusive`: dev server): say "perf not judged, dev
  server" in the round file, never "no perf regressions". `parity gate` already blocks a
  commit that grows a page's JS/HTML weight on a deployed candidate.
- If `score >= parity.target` and the pre-go-live optimization source has not run (see
  `performance` below) → run it; otherwise → advance to `benchmark`.
- **Hunt, then decide.** After the closing measurement, and before going back to `triage`,
  run the `hunter` (below) unless `autonomy.contract.huntMinutes` is `0`. Its drafts
  join the next triage; they do not change `parity.lastScore`, which is a measurement, not a hunt.
- **Plan catch-up, before the round summary** (every round close): through `runner`,
  `parity plan reconcile --apply --dir <target.dir>/.parity`. Pages in `pagesClosed` and
  components with merged+approved PRs move on the plan, so the hub and board show the
  progress the round made. It is forward-only and leaves `as-is`/`upgrade` rows alone.
- **Round summary, after the hunt and before the handover** (every round close, and the
  final round when the run leaves the loop for `benchmark`, `qa-sweep` or `done`). Through
  `runner`, write `.parity/rounds/<n>.md` as always AND emit one event built from the same
  facts (score event, this round's merged PRs, the queue diff, the hunt round file, this
  round's `decision` events, the deferred list):
  `parity event round-summary --data '{"round":N,"score":94,"scoreDelta":6,"golden":"golden-9","prs":[{"n":41,"title":"..."}],"cardsClosed":4,"cardsOpened":3,"hunt":{"tested":17,"found":4,"filed":4},"audit":{"identical":12,"differs":5,"inconclusive":3,"located":2},"decisions":[{"surface":"...","decision":"..."}],"deferred":[{"item":"...","reason":"..."}],"next":["...","...","..."],"text":"3-6 plain sentences: what was done, what changed for a visitor, what is still wrong"}'`.
  Add `"perf":{"regressions":<n filed this round>,"optimization":"ran|enabled-next|not-yet|skipped"}`
  to say which perf source ran (regressions always; optimization only on its round, and
  `skipped` with a `deferred` entry when the budget left no round to verify it).
  **Mandatory**: the Stop hook blocks once at the round boundary if no `round-summary`
  event exists for the round just closed, and logs `round-summary-missing` if it still
  does not. A field you cannot know is omitted, never invented (no hunt run: no `hunt`). Keep it short;
  the handover below still exists for the next session.
- **Before the handover, clear the background list.** List the background agents
  (the footer / `/tasks`) and stop every one from an earlier round, plus the shells
  and servers they hold (`TaskStop`; a shell by pid through `runner`). A finished agent
  that still holds a dev server stays "running" to Claude Code for days, and a
  Stop hook cannot tell it from live work: the run sits idle. Do not stop an agent
  dispatched in this round that has not reported.
- If `round < budget.fixRounds` → go back to `triage`, and **write the handover**
  as the last step of the round (after `phase` is `triage` and its `phase-change`
  event is emitted): `.parity/rounds/handover.md`, through `runner`, a few lines
  rather than a paste, holding: the round, merged PRs, open PRs with their gate
  state, open cards, parked questions, the goldens and the measuring command in use,
  ports in use, and the next three actions. Stop dev servers and shells you no
  longer need. An autonomous run's Stop hook restarts the session with an empty
  context at this boundary (`autonomy.contextRestart`, see SKILL.md) and the new
  session resumes from this file; if it is missing or older than the round's last
  commit/score the hook asks for it once, then gives up and the run goes on as it was.
- Else → `[ask:judgement]` the round budget is spent. Conservative: do not raise it
  and do not loop (the budget is the owner's: you never raise it, delegated or not; an
  owner `budget` request arrives through the inbox and is applied as SKILL.md says); record the score and what is still open, `parity event decision`
  (`"surface":"fix-round budget","decision":"advance to benchmark at <score>","delegated":true,
  "reversible":true`) and advance to `benchmark`. Under `decisions: "owner"` do the
  same and park the question "raise the budget or accept `<score>`?" (`applied`:
  advanced). Raising `budget.fixRounds` later and resuming re-enters `triage`.

### hunt — the round-closing hunter

Parity measures what it is told to measure; the `hunter` clicks through both sites and
compares the resulting states, with memory across rounds in `.parity/hunt/`. It runs
once per round, after the closing measurement, in every phase that closes a round. It
never fixes; you dispatch it and file what it drafts, nothing more.

0. **Audit first.** Via `runner`: `parity plan audit --prod <prod_url> --cand <cand_url>
   --dir .parity --limit 30 --max-minutes 15 --order never-verified,touched,rotation
   --touched <files this round's PRs changed> --json > .parity/qa/plan-audit-round-<n>.json`
   (exit 1 = something differs, 2 = nothing could be compared; neither stops the round).
   It measures inventory components on both sides and records each verdict in the plan;
   `--resume` continues an interrupted run. Pass the file as `audit_path` to the hunter.
1. Dispatch `hunter` with `audit_path`, `target_dir`, `prod_url`, `cand_url` (the candidate the closing
   measurement used), `round`, `budget` = `autonomy.contract.huntMinutes` (default 30;
   `0` skips this step and says so in the round file), `report_path` (the closing
   `report.json`), `merged_prs` (this round's, each with the files it touched, from
   `gh pr view <n> --json files` through `runner`) and `repo` (`target.repo`). Never pass
   `mode`: the hunter derives it from `known.json` and `coverage.json`.
2. Read its `PARITY_RESULT`. `verdict: "inconclusive"` or `"partial"` goes in the round
   file as it is, never as "no findings"; so do `capped`, `possibleDuplicates` and `gaps`.
3. Its `issues_path` (`.parity/qa/hunt-round-<n>.json`) is consumed like the triager's
   drafts: `card-reviewer` on the `parity qa file --issues <issues_path> --url <cand_url>
   --repo <target.repo> --min-severity low --json` dry run, then via `runner` the same
   command with `--yes`. Ids start with `hunt:`; a reopen carries the original card's id,
   so the board updates one card. For each `reopen[]` entry, move the card back with
   `parity studio move <task> <column> --comment "<hunter evidence>"` via `runner`.
4. `looksFixed[]` and `possibleDuplicates` go to the next `triage` as input: a
   `looksFixed` card is verified by `qa` before it is closed, never closed on the
   hunter's word. A `contradicts[]` entry against an `as-is` decision is
   `[ask:judgement]` parked in `.parity/questions.jsonl`; the decision stays in force
   until the owner changes it.
5. The round-summary carries the audit counts (`audit` above, from the audit file's
   `identical` / `differs` / `inconclusive` / `located`); no audit file means no `audit`
   field, never zeros.
6. Its `gaps[]` (until `parity gap` exists) are listed in the round file for the user's
   backlog; do not file them yourself.

When `qa` approves a PR it returns `verification`; write it onto that card's item in
`.parity/hunt/known.json` (`runner`, `jq`) so the next hunt tests only the coverage gap.

### performance — the pre-go-live optimization source

Two perf sources feed the loop, and only one of them waits:

- **Regressions** (cand worse than prod beyond tolerance) are a verification source in
  **every round, every stage**; they are read in `parity` above, not here.
- **Optimization** (beat prod: Lighthouse opportunities, cache tuning, weight reduction that
  is not a regression) is **this phase**. It runs once, **pre-go-live, inside the loop**:
  never while the components or pages are still being built (it would measure the wrong
  thing), and never after the last verification of the run.

**When it runs.** At a round close, when `score >= parity.target` AND every plan page is
closed (or the next round is the budget's last round, `round + 1 === budget.fixRounds`),
and `state.perf.optimizeRound` is unset. It is the only thing that keeps the run from
advancing to `benchmark`: set `state.perf.optimizeRound = round + 1`, emit `phase-change`
to `performance`, run this phase, then go to `triage` for round `round + 1`. That round's
cards go through the normal route and the closing measurement runs after them as always;
when it comes back at target, `parity` advances to `benchmark`. If no round is left
(`round >= budget.fixRounds`) do NOT optimize: nothing would verify it. Record the
skipped source in the round summary and the final report (`deferred`), say so out loud.

**Two legs, and the second one is not optional.** Lighthouse measures the browser,
so it is blind to server-side work that is resolved and discarded: a conditional
prop the section never renders, deferral silently off on SPA navigation, a cached
entry too large to stay cached. Those arrive as one undifferentiated TTFB number
with no audit id attached, which is why "nothing over the noise floor" must never
end this phase on its own.

1. Via `runner`: `parity vitals --prod <prodUrl> --cand <candUrl> --json 2>&1 | tail -40`
   (Lighthouse mode, ~40s/page — scope it to the pages that matter; against a localhost
   candidate the timing is not judged, so run it against a deployed preview). Read
   `opportunities` from `runs/<id>/vitals.json`, deduped and biggest-first.
2. **The render-location leg, always.** Load
   `skills/knowledge/perf/render-location.md` and check the two signals it opens
   with — small bytes on the wire against a long wait, and whether the
   `/_serverFn` navigation response carries the same `data-deferred="true"`
   skeletons the document does. Also pick up any `category: "performance"` issue
   the `triager` filed (checks 16-19: eagerly-resolved conditional props, no-op
   `asResolved` stubs, a tracking denylist applied to only one of the two cache
   keys, JSON-LD with a `@type` outside schema.org). None of these show up in
   `opportunities`.
3. Nothing over the noise floor (no opportunity worth more than ~200ms or ~50KB)
   AND no finding from leg 2 → leave `state.perf.optimizeRound` set, say "nothing to
   optimize" in the round summary and advance to `benchmark` (no extra round). Do not
   invent work to fill the phase. But a clean Lighthouse pass alone is not a clean phase.
4. Otherwise hand `opportunities` and leg 2's findings to the next `triage` (as
   `perf_opportunities` and `perf_findings`); the `triager` files them as `perf-optimization`
   cards, and `fix` dispatches `perf-optimizer` per card, with the same review + merge gate
   as any card (route: `perf-optimizer` → `benchmark` → `reviewer` → merge). It matches each
   audit id to a transform from its catalog and applies one per commit; it is told to skip
   what it cannot attribute to our own code (third-party JS is parity, not waste).
5. A transform that did not move the metric gets reverted, not kept. **For a leg-2 fix,
   `vitals` is the wrong instrument** — re-measure what the finding was about:
   bytes-vs-wait on the affected route, or the cached entry size via `/deco/invoke`. Both
   commands are in `render-location.md` and `edge-caching.md`.

**Before blaming the page, request the same URL several times.** A route that
swings between 0.19 s and 3.6 s across requests is cold-start variance, not a
slow page, and no transform fixes it — see the cold-start section of
`skills/knowledge/perf/edge-caching.md`. Reporting a per-page cost from a single
sample is how this phase invents work.

One optimization round per run. A second one belongs to a new run with a fresh
`parity vitals`, not to a loop here. A timing regression found by `benchmark` is a
regression, not optimization: it loops back here (below) and is not capped by this rule.

### benchmark
Pin the pages from the plan (`<target.dir>/.parity/migration-plan.json`,
`pages[]`), so the benchmark times the pages this migration actually closed
instead of whatever the scout scrapes off the home nav:

- **Content site** (no `plp`/`pdp` pages in the plan): pass every page whose
  `kind` is not `home`/`auth`/`search` and whose `status` is `done`, in plan
  order, as `--pages /a,/b,...`. The first two that load on both sites are used.
- **Storefront**: pass the first `done` page of kind `plp` as `--plp <path>`.
- No qualifying page → omit the flag; the scout picks one and says which.

Via `runner`: `parity benchmark --prod <prodUrl> --cand <candUrl> [--pages <list> | --plp <path>] 2>&1 | tail -60`
Put the result in the round file. If there are regressions, loop back to
`performance` — that is where the transforms and the render-location/cache legs
live; `triage`'s checks are static and will not see a timing regression. This is a
regression, so it runs even if the optimization round already ran; its cards
(`perf-regression`) go through `triage` → `fix` → `benchmark` again, once more at most
(then `[ask:judgement]` park it as a deferred item in the final report: the conservative
answer is to say it, not to loop). Otherwise → `qa-sweep`.

### qa-sweep — the shared QA on the candidate
Parity says the candidate matches prod; it does not say nothing is broken where
the two never differed (a coupon, the account area, a double-click on "add").
Before handing off, run the same QA the store will get every month, in migration
mode. These are `/parity:sweep`'s steps, so there is nothing else to load; pass
`skills/board-task-writing/SKILL.md` to the agents by path:

1. Via `runner`, detached: `parity sweep --url <cand_url> --repo <target.repo> --json`.
2. `sweeper` with `url`/`cand_url`, `run_dir`, `prod_url`, `plan_path`, `target_repo`
   (its "Migration mode"): a defect prod has too is filed `low` as pre-existing or
   left out, never as a migration regression; decided plan rows are never filed.
3. `card-reviewer` on `parity sweep file --run <runId> --board studio --repo <target.repo> --json`,
   then via `runner` the same command with `--yes`.
4. The cards it filed go through `fix` like any other — `state.qa.fixMode` decides
   who fixes. Each fix commits its card's spec into the target's `tests/qa/`.
5. Once those land: `parity sweep regress --url <cand_url> --specs <target.dir> --json`.
   Exit 0 → report "regression suite: all passed (N tests)"; 1 → a fix regressed,
   back to `fix`; 2 → the suite did not run — say why, it is not a pass.

The site leaves the migration with its `tests/qa/` suite and its first sweep on
record, which is the baseline the monthly `/parity:sweep` trends against (the
trend matches by host, so run this against the URL that goes live when it already
serves the candidate, and say so when it does not). Then the next phase
(`source-drift`, then `done`).

### Go-live — the migration is proven finished, then the human cuts over
Go-live is "parity shows the migration is finished, and everything that can be done
before the human cutover is done". The orchestrator never does the cutover itself.

1. **Readiness.** Via `runner`: `parity readiness --dir <target.dir>/.parity --json`
   (exit 0 ready, 1 not ready, 2 could not judge; an exit 2 or an `unknown` item is
   not a pass). For each failing/unknown item that is automatable, dispatch the work
   through the normal route (`triage` → `fix`, or the phase that owns it): the final
   full `parity run` with all flows (login/account, checkout test), `qa-sweep` if it
   has not run, the site index finished and the legacy candidates listed for the owner,
   `source-drift` reconciled, components in use re-audited. Re-run readiness after each
   batch; loop until it passes or nothing automatable remains. Emit
   `parity event go-live --data '{"ready":<bool>,"failing":["<item id>",...]}'` after each run.
2. **Final report.** Generate it with the stakeholder-report skill (pass
   `skills/stakeholder-report/SKILL.md` to the dispatched agent by path). It wears the migrated
   brand (`.parity/report-brand.json`); the agent checks that file's `flags` first.
3. **Human-only cutover.** Park each as `[ask:hard-stop]` in `.parity/questions.jsonl`,
   with the exact command or place, never doing it yourself: the DNS / domain switch;
   **enable Actions** (`gh api -X PUT repos/<owner>/<repo>/actions/permissions -F enabled=true`,
   Actions have been off since `repo-setup`; if `autonomy.authorized` holds
   `enable-actions:<repo>` do it, cite the contract and set `target.actions: "enabled"`);
   production analytics ids; deploy/publish to the production CMS; and anything in
   `autonomy.hardStops`. List them all in the final report.
4. **Phase.** `done` only when readiness passes AND the owner confirmed the cutover.
   Otherwise stay in `go-live` and say which: "ready, waiting for the owner" or
   "not ready: N items" (the failing ids).

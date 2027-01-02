# Phase: parity — the verification step of every round

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

The run is setup (`discovery` … `nav-strategy`, once) and then **one loop of rounds**:
`triage` → `fix` → `parity`. `parity` is the id of the verification phase (kept for the hooks,
the hub and old runs); it asks every **source of findings** enabled for this round. There are
no side loops: a finding from any source becomes a card in the **next round's** `triage`, never
a detour. Benchmark, perf optimization, qa-sweep and source-drift are sources here, not phases.

### Which sources run

| id (events, hub) | Source | Runs |
| --- | --- | --- |
| `measure` | closing measurement (`### Source: measurement`) | every round |
| `hunt` | hunter + plan audit (`### Source: hunt`) | every round (unless `huntMinutes` is 0) |
| `performance` | perf regression (`### Source: perf regression`) | every round, every stage |
| `benchmark` | `### Source: benchmark` | pre-go-live |
| `performance` | perf optimization (`### Source: perf optimization`) | pre-go-live, once |
| `qa-sweep` | `### Source: qa-sweep` | pre-go-live |
| `drift` | source-drift (`phases/source-drift.md`) | when the source repo moved, or pre-go-live |
| `hunt` | `### Source: design frames` | every round, only when `source.kind` is `figma` |

**Pre-go-live** is true when `score >= parity.target` AND every plan page is closed, or this is
the last budgeted round (`round >= budget.fixRounds`). Once true it stays true for the rest of
the run. Source drift is checked every round with `parity drift --json` (a cheap fetch and
diff, `phases/source-drift.md` Step 2); it is *run* (manifest, cards) when it reports commits.

### Running the verification

1. Run the enabled sources in the order above. `measure` first: its score is the number
   the rest is read against. Independent sources may run in parallel through `runner`.
2. After each source, through `runner`, emit one event so the hub shows real data (a source that
   did not run emits nothing; a source that ran and found nothing emits `found: 0`):
   `parity event source-run --data '{"round":N,"source":"hunt","found":4}'`.
   `found` counts the findings it hands to the next triage (for `measure`: the issues, not
   the score). A source that could not judge (exit 2, localhost candidate) says so in the round
   file and emits no `found`: nothing was compared is not zero findings.
   The `measure` event **declares the closing run**: add its id,
   `--data '{"round":N,"source":"measure","found":3,"runId":"<closing run id>"}'`. That run is
   the score of record on every surface (readiness, the cockpit tiles, `parity readiness`);
   without it they fall back to the newest full run against prod and flag it "not a declared
   closing measurement". Never declare a diagnostic run (a grid check, an A/B or old-site
   reference, a single-card re-measure): those are not the round's score.
3. Hand every source's findings to the next `triage` as its inputs (`perf_regressions`,
   `perf_opportunities`, `perf_findings`, `hunt_path`, `qa_findings`, `drift_findings`, `design_findings`, the
   benchmark regressions). Do not fix, port or re-run anything on a finding inside the
   verification: that is the next round's `fix`.
4. Plan catch-up, hand-over and round summary as in "Closing the round".
   Every round, through `runner`, also run the two loop gates and put both verdicts in the round file:
   - `parity budget --dir <target.dir>/.parity --json` (the token budget, `budget.tokens`, when
     the contract set one). Exit 1 = spent: `[ask:hard-stop]` park "raise `budget.tokens`?"
     with `used` and `limit` in `.parity/questions.jsonl`, emit `run-parked` (`hard-stop`) and
     end the turn; the Stop hook stops the loop on the same record. Only the owner raises it,
     never you, delegated or not. `warn` (80%) is a line in the round file and the cheapest
     route per card from here. Exit 2 (no budget, or nothing measured) is said as such, never
     as "under budget".
   - `parity loop stagnation --dir <target.dir>/.parity --json`. Exit 1 = two rounds filed no
     finding the board had never seen and the score did not rise: read by the exit test
     below. Exit 2 (a round with no `findings-filed` or no score) is said as such.
5. **Exit test.** A stagnant loop (step 4) counts as pre-go-live, as the last budgeted round
   does, and when not ready is handled like the spent fix-round budget below, with
   `"surface":"stagnation"` in the decision: another identical round will not change the result. Only when pre-go-live: through `runner`, `parity readiness --dir
   <target.dir>/.parity --json` (exit 0 ready, 1 not ready, 2 could not judge: not a pass).
   - Readiness passes → set `phase` to `go-live` (`phase-change` event).
   - Not ready and `round < budget.fixRounds` → the failing items and every source finding
     are the next round's cards: back to `triage`. A failing `coverage` item is capture work,
     not a card: its uncovered pages are compared next (Go-live, "Coverage").
   - Not ready and the budget is spent → `[ask:judgement]` do not raise it and do not loop (the
     budget is the owner's: you never raise it, delegated or not; an owner `budget` request arrives
     through the inbox and is applied as SKILL.md says). Record the score and what is still open,
     `parity event decision` (`"surface":"fix-round budget","decision":"go-live with <n> items
     open at <score>","delegated":true,"reversible":true`), list the open items as `deferred`
     and set `phase` to `go-live`, which proves what is finished and says what is not. Under
     `decisions: "owner"` also park "raise the budget or accept `<score>`?" (`applied`: went
     to go-live). Raising `budget.fixRounds` later and resuming re-enters `triage`.
   Not pre-go-live (readiness is not asked yet) → back to `triage`.

### Source: measurement — always
Load skill `skills/parity-validation/SKILL.md`.
`parity-specialist` picks the right command, `runner` executes it.
**Measure with the cheap loop, sign off with the full run.** A fix round re-measures only what it
touched, so the command `parity-specialist` hands to `runner` for rounds 1..N is the loop form:
`parity run --cand <candUrl> --golden <dir> --pages <the plan's pages this round changed>
--flows none --vitals-pages 0` (`<dir>` is `<target.dir>/.parity/golden`, the ONE recording of production: made at the start with a
full `parity run --prod … --cand … --record <scratch>` then `parity golden replace <scratch> --score <n>`,
which also drops the previous one; re-record it the same way if its age warning prints, never keep both).
On a 4-page storefront that is about 175 s against 290 s for the full run with `--golden` and 400 s
or more without it. Two consequences: the `e2e` checks come back `skipped` (the report says
`flows-skipped`), so a loop score says nothing about the checkout; and the measurement of a pre-go-live verification
is the full run, with flows, which is the one that decides whether `score >=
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
`--record <scratch> --flows purchase-journey,plp,pdp,search` and `parity golden replace <scratch>`. A recording made before `search` joined
the list does not hold it, and the closing run then reads `inconclusive` (a requested flow judged
nothing): re-record the golden once, at a round boundary, instead of dropping the flow.
Read the result with `parity summary <id> --json [--vs <previous id>]` (score, verdict, top issues, delta), never by opening `report.json`.
Update `parity.lastScore`.

### Source: perf regression — always

Every round and every stage. The closing measurement
carries a perf read: when cand is a deployed preview add `--vitals-pages 1` (the loop's
`--vitals-pages 0` leaves `web-vitals` nothing to judge). From its `report.json`, take the
non-`inconclusive` issues of `web-vitals` (vitals worse than prod beyond tolerance),
`cache-coverage` (a miss where prod caches) and `network-summary-delta` (request or weight
blow-up). Each is a finding: hand them to the next `triage` as `perf_regressions`; the `triager` files a card
for each in that round, whatever the stage, and `fix` routes it `perf-optimizer` →
`benchmark` → `reviewer` → merge. A localhost candidate's timing, cache headers and
request volume are not judged (`inconclusive`: dev server): say "perf not judged, dev
server" in the round file, never "no perf regressions". `parity gate` already blocks a
commit that grows a page's JS/HTML weight on a deployed candidate.

### Source: hunt (and the plan audit) — always

Parity measures what it is told to measure; the `hunter` clicks through both sites and
compares the resulting states, with memory across rounds in `.parity/hunt/`. It runs
once per round, after the closing measurement, in every round. It
never fixes; you dispatch it and file what it drafts, nothing more.

0. **Audit first** (the plan audit is part of this source; its `differs` count and the hunter's drafts are the `found`). Via `runner`: `parity plan audit --prod <prod_url> --cand <cand_url>
   --dir .parity --limit 30 --max-minutes 15 --order never-verified,touched,rotation
   --touched <files this round's PRs changed> --json > .parity/qa/plan-audit-round-<n>.json`
   (exit 1 = something differs, 2 = nothing could be compared; neither stops the round).
   It measures inventory components on both sides and records each verdict in the plan;
   `--resume` continues an interrupted run. Pass the file as `audit_path` to the hunter.
1. Dispatch `hunter` with `audit_path`, `target_dir`, `prod_url`, `cand_url` (the candidate the closing
   measurement used), `round`, `budget` = `autonomy.contract.huntMinutes` (default 30;
   `0` skips this step and says so in the round file), `deadline` = now + `budget`, as an absolute ISO UTC
   timestamp (compute it through `runner`: `date -u -v+30M …` / `date -u -d '+30 min' …`; a hook enforces it,
   so a hunt that runs over loses its tools and reports `partial` with a `deferred` list), `report_path` (the closing
   `report.json`), `merged_prs` (this round's, each with the files it touched, from
   `gh pr view <n> --json files` through `runner`) and `repo` (`target.repo`). Never pass
   `mode`: the hunter derives it from `known.json` and `coverage.json`.
2. Read its `PARITY_RESULT`. `verdict: "inconclusive"` or `"partial"` goes in the round
   file as it is, never as "no findings"; so do `capped`, `possibleDuplicates` and `gaps`.
3. Its `issues_path` (`.parity/qa/hunt-round-<n>.json`) is consumed like the triager's
   drafts: `card-reviewer` on the `parity qa file --issues <issues_path> --url <cand_url>
   --repo <target.repo> --min-severity low --json` dry run, then via `runner` the same
   command with `--yes --dir <target.dir>/.parity --round <n> --source hunt` (the proof gate
   and the `findings-filed` record, as in `phases/triage-fix.md`). Ids start with `hunt:`; a reopen carries the original card's id,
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

### Source: perf optimization — pre-go-live, once

Two perf sources feed the loop, and only one of them waits:

- **Regressions** (cand worse than prod beyond tolerance) are a verification source in
  **every round, every stage**; they are read in `Source: perf regression` above, not here.
- **Optimization** (beat prod: Lighthouse opportunities, cache tuning, weight reduction that
  is not a regression) is **this phase**. It runs once, **pre-go-live, inside the loop**:
  never while the components or pages are still being built (it would measure the wrong
  thing), and never after the last verification of the run.

**When it runs.** In a pre-go-live verification (see "Which sources run") when
`state.perf.optimizeRound` is unset and a round is left to apply it (`round < budget.fixRounds`).
Set `state.perf.optimizeRound = round + 1`, run the two legs below inside this verification, and
hand what they find to the next `triage` as cards; that round's closing measurement judges them.
If no round is left, do NOT optimize: nothing would verify it. Record the skipped source in the
round summary and the final report (`deferred`), say so out loud.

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
   optimize" in the round summary (found 0, no extra round). Do not
   invent work to fill the phase. But a clean Lighthouse pass alone is not a clean phase.
4. Otherwise hand `opportunities` and leg 2's findings to the next `triage` (as
   `perf_opportunities` and `perf_findings`, in the next round's triage); the `triager` files them as `perf-optimization`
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
regression, not optimization: it becomes a `perf-regression` card and is not capped by this rule.

### Source: benchmark — pre-go-live
Pin the pages from the plan (`<target.dir>/.parity/migration-plan.json`,
`pages[]`), so the benchmark times the pages this migration actually closed
instead of whatever the scout scrapes off the home nav:

- **Content site** (no `plp`/`pdp` pages in the plan): pass every page whose
  `kind` is not `home`/`auth`/`search` and whose `status` is `done`, in plan
  order, as `--pages /a,/b,...`. The first two that load on both sites are used.
- **Storefront**: pass the first `done` page of kind `plp` as `--plp <path>`.
- No qualifying page → omit the flag; the scout picks one and says which.

Via `runner`: `parity benchmark --prod <prodUrl> --cand <candUrl> [--pages <list> | --plp <path>] 2>&1 | tail -60`
Put the result in the round file. Each regression is a finding: a `perf-regression` card in the
next round's triage (`perf-optimizer` → `benchmark` → `reviewer`: the transforms and the
render-location/cache legs live there; `triage`'s checks are static and will not see a timing
regression). It runs in every pre-go-live verification, so a fixed regression is re-timed. A
regression still there when the budget is spent is `[ask:judgement]` parked as a deferred item
in the final report: the conservative answer is to say it, not to loop.

### Source: qa-sweep — the shared QA on the candidate, pre-go-live
Parity says the candidate matches prod; it does not say nothing is broken where
the two never differed (a coupon, the account area, a double-click on "add").
Before handing off, run the same QA the store will get every month, in migration
mode. These are `/parity:sweep`'s steps, so there is nothing else to load; pass
`skills/board-task-writing/SKILL.md` to the agents by path:

1. Via `runner`, detached: `parity sweep --url <cand_url> --repo <target.repo> --json`.
2. `sweeper` with `url`/`cand_url`, `run_dir`, `prod_url`, `plan_path`, `target_repo`
   (its "Migration mode"): a defect prod has too is filed `low` as pre-existing or
   left out, never as a migration regression; decided plan rows are never filed.
   A `sweeper` that answers `blocked` for absent browser tools ran no exploration: record the
   round's sweep as incomplete in the round summary; it is not evidence of a clean source.
3. `card-reviewer` on `parity sweep file --run <runId> --board studio --repo <target.repo> --json`,
   then via `runner` the same command with `--yes`.
4. The cards it filed enter the next round's triage like any other finding (`state.qa.fixMode`
   decides who fixes). Each fix commits its card's spec into the target's `tests/qa/`. Copy the
   sweep's issues file to `.parity/qa/sweep-r<round>.json` so the hub counts what it found.
5. In the verification after those cards land, run the regression suite instead of a new sweep:
   `parity sweep regress --url <cand_url> --specs <target.dir> --json`. Exit 0 → report
   "regression suite: all passed (N tests)"; 1 → a spec failed: each failing spec is a finding
   (a card in the next triage); 2 → the suite did not run — say why, it is not a pass. The full
   sweep runs once (first pre-go-live verification); later ones run only `regress`.

The site leaves the migration with its `tests/qa/` suite and its first sweep on
record, which is the baseline the monthly `/parity:sweep` trends against (the
trend matches by host, so run this against the URL that goes live when it already
serves the candidate, and say so when it does not).

### Source: design frames

Only when `source.kind` is `figma`. The design is the oracle, so the frame is what the candidate
is judged against, in place of (new site) or besides (redesign) prod. Through `runner`:

1. Components with a design node: `parity plan audit --cand <cand_url> --dir <target.dir>/.parity --json`
   (add `--prod` only on a redesign; components with a `reference.designNode` are judged against
   the node either way). Tie a component to its node first with `parity plan set-reference <name>
   --design-node <file>#<nodeId> --selector '<css of the built element>' --note "<why>"` (the selector
   is required with a design node).
2. Whole frames, once the page route exists: `parity design diff --frame <node> --cand <page url>
   --dir <target.dir>/.parity --json` (exit 0 identical, 1 differs, 2 inconclusive).

0. First, every round: `parity design changes --dir <target.dir>/.parity --json`. Exit 1 means the
   design was re-imported since the sections were built: each changed node is a
   `design_findings` entry for the section that draws it, ahead of any pixel finding, and the
   steps for it are in `skills/source-figma/SKILL.md` ("A new version of the file"). Exit 2
   (no earlier version) is the normal case and not a finding.

A `differs` is a `design_findings` entry for the next triage: the frame or component, the real
error pixel count, and the `approve.png` path (`parity-output/design/...`). For a frame, pass the
fixer `result.json`'s `aligned` block as it is: one entry per `offsets` run (a height or margin
to fix above that y) and one per layer in `aligned.layers` (the design node id to inspect). The
full-page percentage alone tells a fixer nothing. An `inconclusive`
(size mismatch, capture failed, no selector) says so in the round file and is not a finding and
not a pass: the instrument needs fixing first. Emit `source-run` with `"source":"hunt"` and `found` = the `design_findings` count (the hub has no design column yet; `design_findings` tells the two apart).

### Source: source-drift

Load `skills/migration-orchestrator/phases/source-drift.md` only when this round's `parity drift --json` reports commits or the verification is pre-go-live. Its findings are `drift_findings` for the next triage.


### Closing the round

- **Plan catch-up, before the round summary** (every round close): through `runner`,
  `parity plan reconcile --apply --dir <target.dir>/.parity`. Pages in `pagesClosed` and
  components with merged+approved PRs move on the plan, so the hub and board show the
  progress the round made. It is forward-only and leaves `as-is`/`upgrade` rows alone.
- **Round summary, after the sources and before the handover** (every round close, and the
  final round when the run leaves the loop for `go-live`). Through
  `runner`, write `.parity/rounds/<n>.md` as always AND emit one event built from the same
  facts (score event, this round's merged PRs, the queue diff, the hunt round file, this
  round's `decision` events, the deferred list):
  `parity event round-summary --data '{"round":N,"score":94,"runId":"<closing run id>","scoreDelta":6,"golden":"<state.golden.recordedAt>","prs":[{"n":41,"title":"..."}],"cardsClosed":4,"cardsOpened":3,"hunt":{"tested":17,"found":4,"filed":4},"audit":{"identical":12,"differs":5,"inconclusive":3,"located":2},"sources":[{"id":"measure","ran":true,"found":3},{"id":"hunt","ran":true,"found":4},{"id":"performance","ran":true,"found":0},{"id":"benchmark","ran":false}],"decisions":[{"surface":"...","decision":"..."}],"deferred":[{"item":"...","reason":"..."}],"next":["...","...","..."],"text":"3-6 plain sentences: what was done, what changed for a visitor, what is still wrong"}'`.
  `sources` lists every source of the table above with `ran` and, when it ran and could judge,
  `found` (the same numbers as the `source-run` events); `ran: false` is a source this round's
  conditions left out. Add `"perf":{"regressions":<n filed this round>,"optimization":"ran|enabled-next|not-yet|skipped"}`
  to say which perf source ran (regressions always; optimization only on its round, and
  `skipped` with a `deferred` entry when the budget left no round to verify it).
  Timing: run `parity time --dir .parity --round <n> --json` through `runner` first and copy
  `wallMs`, `activeMs` and `haltMs` (`{"totalMs":..,"byReason":{..}}`) into the event as they
  are. `unknown` in `byReason` is time nobody recorded a cause for, not work. If it prints
  `no data` (exit 2), omit the three fields; never write 0. The same output carries `gate`
  (`commits`, `gated`, `ungated`, `noBaselineRuns`): copy it into the event and put one line in
  `.parity/rounds/<n>.md` ("gated commits N of M"). `ungated > 0` or `noBaselineRuns > 0` is never
  left out of that line: it means commits went in, or gates ran, with no recorded baseline.
  `runId` is the run that produced `score`; leave it out only when you do not know it: `parity event`
  then stamps the newest full paired run, and says so when there is none. A summary with a score and
  no run is what left the hub showing an earlier round's number.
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
- When the exit test sends the run back to `triage`, **write the handover** as the last
  step of the round (after `phase` is `triage` and its `phase-change`
  event is emitted): `.parity/rounds/handover.md`, through `runner`, a few lines
  rather than a paste, holding: the round, merged PRs, open PRs with their gate
  state, open cards, parked questions, the current golden (`state.golden`) and the measuring command in use,
  ports in use, and the next three actions. Stop dev servers and shells you no
  longer need. An autonomous run's Stop hook restarts the session with an empty
  context at this boundary (`autonomy.contextRestart`, see SKILL.md) and the new
  session resumes from this file; if it is missing or older than the round's last
  commit/score the hook requests it once, then gives up and the run goes on as it was.

### Go-live — the migration is proven finished, then the human cuts over
Go-live is "parity shows the migration is finished, and everything that can be done
before the human cutover is done". The orchestrator never does the cutover itself.

1. **Readiness.** Entered from the verification's exit test. Via `runner`:
   `parity readiness --dir <target.dir>/.parity --json` (exit 0 ready, 1 not ready, 2 could not
   judge; an exit 2 or an `unknown` item is not a pass). Work that is not a finding to fix is
   done here: the final full `parity run` with all flows (login/account, checkout test), the site
   index finished and the legacy candidates listed for the owner, components in use re-audited.
   A failing item that needs a code change is a card, and cards only move in a round: when
   rounds remain the exit test would have sent the run back to `triage`, so here it is
   `deferred`, said out loud, until the owner raises the budget. Emit
   `parity event go-live --data '{"ready":<bool>,"failing":["<item id>",...]}'` after each run.

   **Coverage.** Go-live waits on the `coverage` item like every other: it fails while any plan
   page is `partial` or `unseen` (one side, some viewports, or never compared), and a plan with no
   pages fails as nothing compared. It is not a question for the owner: the uncovered pages are the
   next queue. Through `runner`, `parity coverage --dir <target.dir>/.parity --json` lists them
   (`pages.rows` whose `state` is not `covered` and with no `waived`, with `gap` saying what is
   missing); dispatch `parity-specialist` + `runner` to compare exactly those paths on both sides and
   every viewport (`parity run --pages <paths>`, `skills/parity-validation/SKILL.md`), then re-run
   readiness. What that comparison finds goes to triage like any other finding. A page that cannot
   be compared (gone from prod, behind a login with no test account) is `[ask:judgement]`: under
   `autonomy.decisions: "delegated"` waive it with the reason, through `runner`:
   `parity coverage waive <path> --reason "<why>" --delegated --dir <target.dir>/.parity` (refused
   without the grant; it records the `decision` event and `state.decisions` entry itself, and the
   final report lists it under the delegated decisions); under `"owner"` park "waive `<path>`?" and
   keep comparing the rest. The owner waives with the same command without `--delegated`, or with
   *Dispensar* in the cockpit. Route coverage beyond the plan blocks only when `migration.json` sets
   `coverage.minRoutes`; when it does, the never-compared routes in `routes.unseenPaths` are the
   queue, in the same way.
2. **Host it, if the contract said `end`.** `target.hosting: "end"` → dispatch `deployer`
   now, exactly as `phases/workflows.md` Step 2 (the contract authorised `create-site:<slug>`),
   then Step 3's verification. The site must exist before the cutover items below. A
   `start` run already did this in `workflows`; check `SITE_LIST` is still `hosted`.
3. **Final report.** Generate it with the stakeholder-report skill (pass
   `skills/stakeholder-report/SKILL.md` to the dispatched agent by path). It wears the migrated
   brand (`.parity/report-brand.json`); the agent checks that file's `flags` first.
4. **Human-only cutover.** Park each as `[ask:hard-stop]` in `.parity/questions.jsonl`,
   with the exact command or place, never doing it yourself: the DNS / domain switch;
   **enable Actions** (`gh api -X PUT repos/<owner>/<repo>/actions/permissions -F enabled=true`,
   Actions have been off since `repo-setup`; if `autonomy.authorized` holds
   `enable-actions:<repo>` do it, cite the contract and set `target.actions: "enabled"`;
   before enabling, the scaffolded `perf`, `playwright` and `react-doctor` workflows must be
   opt-in (label) or `main`-only, see `phases/porting.md`, "Post-`deco-migrate` checklist");
   production analytics ids; deploy/publish to the production CMS; and anything in
   `autonomy.hardStops`. List them all in the final report.
   **Cutover items.** What can only be verified while the site switches over (a tag, a health probe
   path, a canonical prefix) goes in the checklist, never in a new state key: `parity qa checklist
   add <id> --section cutover --label "<what to verify>" --dir <target.dir>/.parity`. Record each
   verdict with `parity qa checklist record`. They do not block readiness; they block `done`.
   **Milestone targets.** For every milestone with a `target`, the gate reads
   `parity milestones --dir <target.dir>/.parity --json`: its `done` must be `true`. Not
   judged from the headline score or from a page's number here. A milestone with `done: false`
   is "not ready" with its `attainment.complete` ("11/15 pages >= 97"); the pages with
   `atTarget: false` are what the next triage/fix round takes (`deferred`, said out loud, when
   no round remains), and a page with `score: null` is not measured yet, not passing. When every page reads at target
   but `attainment.together.runId` is `null` or `together.atTarget < together.total`, the next step is a
   `parity run` with all the milestone's pages, not a fix: a per-page number can be rounds old.
5. **Phase.** `done` only when `parity readiness --cutover` exits 0, every milestone `target` is `done: true` AND the owner confirmed the cutover.
   Otherwise stay in `go-live` (the phase id) and say which: "ready, waiting for the owner" or
   "not ready: N items" (the failing ids).
6. **Share lessons.** On entering `done`, via `runner`: `parity lesson promote --dir
   <target.dir>/.parity`. With no shared home configured it prints so and writes nothing; it is
   not a question (`docs/lessons.md`). Never add `--include-learned`: a person reads those first.

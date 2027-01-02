# Phase: triage / fix / stack-review

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### triage
**Precondition:** `<target.dir>/.parity/migration-plan.json` must exist (the
`reconcile` gate). Without it the triager cannot know what is missing and will
only report lint-level findings.

**First triage of the run: audit first.** The loop is entered from setup with only the
porting close's measurement; the plan audit lives in `parity`, which has not run yet. So
every `done` row porting set has no verdict, and the hub reads them "unmeasured" for the
whole first round (a real run went into round 1 with 15 `done` rows and zero verdicts). Before
the first `triage`, via `runner`, run the audit step of `phases/parity.md` (`### Source: hunt`,
step 0): it records each component's verdict in the plan, and its `differs` rows reach this
triage through the plan the triager already reads. Later rounds already have it.

**Do not idle on the triager.** Cards already on the board from earlier rounds (queued, not
deferred or parked) do not wait for this triage: dispatch `fixer`s for them under the
admission rule below while the triager and card review run. Only the new cards wait.

Spawn `triager` with `stage` (see "Stage" above), the plan path,
`source_root: <state.source.repo>` so every finding can point at the original
component instead of describing a visual diff, and `issues_path:
<target.dir>/.parity/qa/triage-<stage>.json`. It surveys the migrated repo and writes
its drafts there in the shared QA `Issue` shape. Then file them through the same QA
core as the monthly sweep — findings go to the deco Studio board as cards, not to
GitHub issues:

1. **Card review.** Invoke the Task tool with `subagent_type: "card-reviewer"`,
   passing the issues file, `cand_url`, `prod_url`, `plan_path`, `target_repo`
   (its "Migration mode") and the dry run
   `parity qa file --issues <issues_path> --url <cand_url> --repo <target.repo> --min-severity low --json`.
   It writes `card-review.json` next to the file (rewrites, held cards with reasons).
2. **File**, via `runner`:
   `parity qa file --issues <issues_path> --url <cand_url> --repo <target.repo> --min-severity low --yes --dir <target.dir>/.parity --round <state.round> --source triage`.
   `--min-severity low` because the triager's `low` findings (editor labels, dead
   code) are migration work too; the sweep's `medium` default is for a live store.
   `--dir`/`--round` record a `findings-filed` event (cards the board had never seen),
   which `parity loop stagnation` reads in `phases/parity.md`; file even when the triager
   wrote no issue, so the round still records its zero.
   It dedups against the board (an open card is updated, not duplicated), and findings
   from different sources that share a `rootCause` become one card. **Proof gate:** a
   finding with neither an evidence file on disk nor a `verify` command, or citing
   evidence that is not on disk, is printed as `unproven` with its reason and not filed.
   Send each one back to the triager (or hunter) to attach the artifact or the command,
   or list it under **Deferred** with the reason; never drop it silently. If it
   refuses because the board's `triage` column has an automation, `[ask:hard-stop]`
   park it: filing would start one agent run per card, which is the `board` fix mode's
   decision, not the filer's. Keep the drafts in the issues file and go on with what
   needs no filing.
3. Name the held cards and the triager's `deferred` list in the round summary.

**Owner tasks first.** Tasks the owner sent in (`SKILL.md`, "Owner tasks"; `parity task ls`
shows the ones not yet `done`) are cards too: add each to the issues file as an owner card,
high severity, before the triager's own findings, whatever the stage. Triage may push one to
a later round only with a written reason: record `task-status deferred` (reason, and the
target round or condition) and list it under **Deferred** in the round summary. A task taken
now gets `task-status queued` (or `in-progress` once a fixer has it).

**Every source's findings are inputs.** The previous round's verification (`phases/parity.md`,
"Which sources run") hands over what each source found: `perf_regressions`, `perf_opportunities`,
`perf_findings`, the benchmark's regressions, the qa-sweep's filed cards and failing regression specs,
and `drift_findings` (ids `drift:…`). Pass them to the `triager` as inputs; they are cards of this
round like the rest, there is no other route for them.

When the previous round ran the `hunter` (`parity.md`, "hunt"), also pass
`hunt_path` (`.parity/qa/hunt-round-<n>.json`) and `known_path` (`.parity/hunt/known.json`):
the triager treats the hunt's drafts as its own, keeps their `hunt:` ids unchanged, orders
them with its other findings by severity and buy-path reach, and files nothing that
matches an item there (by `fingerprint`) a second time.

When `stage: pages`, also pass `page` (`state.currentPage`) and that page's
component list from the worksheet. Anything outside the page goes to the
triager's `deferred` list — same mechanism the stage filter already uses. Do not
let a survey of one page file work for another; that is how the queue goes global
again.

Work is ordered **milestone first, then reach**: findings on the active milestone's pages
(`state.milestones[activeMilestone].resolved`; pass them as `milestone_pages`) go before
everything else, then the other milestones', then the rest. A finding off the milestone is
not dropped: it goes to `deferred`. Within each tier, component work is ordered by `reach` (the plan's per-component count of pages it appears on,
from the background site index): high reach first (header, footer, product card, shelf), because one
fix lifts every page that uses it; `reach: 1` rows are single-page and go late; a missing `reach`
is unknown, not low. Page progress follows the components, so close components before polishing
one page. A `legacyCandidates` entry is never queued as work.

Order the queue by the stage's goal: missing/partial components and unpublished
pages first, never polish while `stage !== "polish"` (a perf regression is not polish: it is filed in
every stage). If the triager returns
nothing for the stage, say so in the round file and do not invent work.
`[ask:judgement]` Advancing the stage (`pages` → `polish`) widens the contract's scope:
the conservative answer is to stay in the stage, go on to `parity`, and park
"advance the stage?" (`applied`: stayed). Otherwise advance to `fix`.

### The queue in `migration.json`

**Cards are created in the queue before dispatch.** `parity queue sync` adds an `observed` row (`from: "observed"`, in `.parity/queue-sync.json`) for any card an agent ran on that has no queue row: a safety net so the board shows it, not a workflow. Adopt each one (write the real row, with its route) and treat a non-zero observed count in the sync output as a readiness warning.

Write each new card as an object, never free text:
`{"id": "R5-A", "title": "PLP sort does not reorder", "status": "todo", "severity": "high", "page": "plp", "component": "SortBy", "pr": "31", "reason": "…"}`.
The triager's route rides on the card (see "Route per card"; copy it, do not recompute): `"kind": "style", "route":
[{"step":"fixer","agent":"fixer","reason":"…"},{"step":"gate","reason":"…"},{"step":"deterministic","reason":"…"},{"step":"merge","reason":"…"}], "routeReason": "CSS only, one component"`.
`status` is `todo | in_progress | in_review | done | deferred` (`reason` is required with
`deferred`; `pr` once there is one). **Update the item in place** — change `status` (and set
`pr`) — and never prefix the text with `CLOSED <date>:` or similar: the Work board and the
hub read the fields. Older free-text `{card}` items (a `CLOSED <date>:` prefix reads as done)
stay readable; do not rewrite them just to migrate the format.

### Fix mode — who fixes the cards

`state.qa.fixMode` — the user's choice (`[ask:contract]`, in the contract message), never yours; default `plugin`, kept on resume:

- **`plugin`** (default) — this plugin's `fixer` fixes each card, behind the
  `reviewer` + `qa` + `security` gates below. Everything in "fix" applies.
- **`board`** (orchestrator-only) — the board's Super Agent fixes, and you
  monitor and verify. See "Board mode" at the end of this file; "fix" below does
  not apply except the specialist routing and the merge gate's evidence rule.

### Route per card — the triager plans it, you execute it

Every card used to run the full chain (fixer, build, reviewer, qa, security, merge); a 25 px CSS
nudge took ~20 minutes and four agents. **The `triager` owns the route**: it reads the finding,
locates the file and composes the route from a step catalog, each step with its reason
(`agents/triager.md`, "Route per card": the catalog, the policies, the examples). A route is
`[{step, agent?, reason}]`; `kind` is only a label. **You never classify, compose or shorten a
route** (you dispatch, never work). You:
1. copy `kind`, `route` and `routeReason` verbatim onto the queue item, and emit through `runner`
   `parity event card-route --dir <target.dir>/.parity --data '{"card":"<id>","kind":"<kind>","component":"<name>","route":[{step,agent?,reason}…],"reason":"<routeReason>"}'`
   (the full route, not step names);
2. **verify the policy floor** and ADD what is missing, with `reason: "policy: <row>"` (never remove
   or reorder what the triager wrote): `gate` plus a step that measures the change on every route;
   `build` + `reviewer` when the change is logic; `reviewer` + `security` on the sensitive list
   (auth/session/cart/checkout/server fn/cache/env/proxies), plus `security-test` and `login-test`
   for login/session, `checkout-test` for checkout; `benchmark` + `reviewer` for perf;
   `cms-writer` + a render check for CMS data. Re-emit `card-route` when you added a step;
3. dispatch (each prompt: the `target:` line, then `card: <card id>`, per SKILL.md "Dispatch target line") and run the steps in the route's order, under the admission, capacity and batching
   rules; `agent` steps are dispatches, the rest go through `runner` as the catalog says;
4. after the PR, the escalation below, the one moment a route changes besides step 2.

A card with no `route` (older runs, free text, a triager that returned none) runs `fixer → build →
reviewer → qa → merge` (+ `security` per 3c), the full chain it ran before: a default for missing
data, not a classification.

**The `deterministic` step** runs against **the PR's preview** (never localhost, same reason as
3b): `parity heatmap --prod <prod_url><page> --cand <preview><page> --selector '<component selector>' --json`
(plus `--base <the base branch's preview><page>`: it then refuses only what the PR added. For a card whose `kind` is `logic`,
`perf` or `sensitive` that is the answer; a `style` card that is `identical` only against the base is not a pass: add `qa`,
which says whether the card's own finding is gone)
`identical`, or, when the card is about one measured value, the `parity probe` that proves the
candidate's value now equals prod's. `differs` (exit 1) goes back to the `fixer` with the diff, max
2 cycles like any gate. **`inconclusive` (exit 2) adds `qa` to the route** (reason: "deterministic
check inconclusive"): nothing was measured, and that is never a pass. It is the same zero-tolerance
engine `qa` runs, minus the agent that narrates it.

**Before EVERY merge** run, through `runner`, `parity route check --dir <target.dir>/.parity --card <id> --pr <n> --json` (`--repo` defaults to `state.target.repo`): exit 1 lists steps the floor requires that the route lacks or `state.gates` does not show resolved; add them (`reason: "escalation: route-check"`), run them, re-check; exit 2 (no route, no diff) is not a pass. It never removes a step.

**Escalation after the PR is automatic, recorded, and only adds.** Before the merge, run
`gh pr diff <pr> --name-only` and the changed lines (`gh pr diff <pr>`, `+`/`-` lines only) through
`runner`. When the diff shows a surface the route does not cover, add the policy's steps for that
surface, each with `reason: "escalation: <what the diff showed>"`: it touches logic (JS/TS
behaviour, a loader, a route) on a route with no `reviewer`; any sensitive path or content (the 3c
list) on a route with no `security`; a login/session/checkout path with no `security-test` /
`login-test` / `checkout-test`; a CMS or perf surface the route did not name; more than
`budget.maxPrLines` lines (default 40) on a route without `reviewer`; a new dependency or a changed
exported signature. Emit `card-route` again with the longer route and run the added steps before
merging. A route never shrinks after the fact: a card that grew heavier stays heavy even if a
rework shrinks the diff.

**Batching.** Waiting cards on the same component (no component: the same page) in the same round go
to ONE `fixer` as a batch: one worktree, one branch, one PR, **at most 4 cards**. Ask the tool, do not
eyeball it: `parity route batch --dir <target.dir>/.parity` (via `runner`) lists the batches and, for
every card left alone, why. A card stays alone when its route has `security`, `*-test`, `cms-writer`,
`perf-optimizer` or `benchmark`, when its kind is `perf` or `sensitive`, or when it has no route yet:
those gate on something a neighbour's diff does not share. A batch's route is the union of its cards'
routes, each card's own check (one `--selector` for `deterministic`) is run and recorded separately, and
the escalation rules above judge the batch's diff as a whole. The command also prints the budget's
`maxPrFiles` / `maxPrLines`: pass them to the batch's `fixer`. If the batch's diff goes over, the
fixer ships the cards it has finished and returns the rest in `oversize.cards`; you put those cards back in the queue and they go out in a
later batch or alone. The batch is split by card, never by trimming a card. A measured run fixed one card per agent (86 writers for 69
cards; 9 component groups held 20 cards, so 9 agents instead of 20) while the old visual-only rule was
used on 4 of 78 dispatches.

**What "approved" means** is the route's own: every step on it resolved, none skipped, and the
route includes at least one step that measured the change. A visual-only route is approved by
`gate` passed and `deterministic` identical (no `reviewer`, no `qa` agent); a logic route by
`reviewer` approved and `qa` identical; the sensitive ones add `security` (and the active tests
their policy requires) approved; perf by `benchmark` not regressed and `reviewer` approved.

### fix
Two modes, chosen by `budget.stackPrs` (see "PR mode" below). Default is **merge
mode**. In both, the review gate is identical — only the base branch and the
merge step differ.

**Not every issue goes to `fixer`.** Two kinds have a specialist that already
knows the transform — dispatching the generalist at them means it re-derives from
scratch, usually worse:
- **"deferred section without LoadingFallback" / CLS from a blank render** →
  `fallbacker` (it measures the real rect in prod with `parity section` and sizes
  the skeleton to it). Pass `{section: {name, file, manifestKey}}`, `prodUrl`,
  `candUrl`, `parity_cli`.
- **A performance card** (`perf-regression`: filed in any round; `perf-optimization`:
  only on the one pre-go-live round, see `phases/parity.md`, "Source: perf optimization") → `perf-optimizer`
  (a Lighthouse audit id such as `render-blocking-resources`, `lcp-lazy-loaded`,
  `unused-javascript`, or a regression's measured signal), not a `fixer`. Verified by
  `benchmark` then the `reviewer`, then merged. A Lighthouse opportunity that is not a
  regression and arrives outside the optimization round is not a card: defer it and say so.
Everything else is the `fixer`'s. Which gates run after the branch exists is the card's
**route** (previous section); steps 3, 3b and 3c below are the `logic` / `sensitive` route, and
a card whose route omits one records it as `"skipped"` (with the reason) in `state.gates`, never
silently.

**Admission before every parallel agent.** First, through `runner`:
`parity loop state --dir <target.dir> --json` (reads the loop.json the hook writes). Exit 1
(`"drainForRestart":true`) means the hook is draining the run for a context restart: do NOT dispatch, whatever `capacity` says; exit 2 (unreadable): dispatch nothing either and say so. Let
the agents in flight finish, handle their results, write the handover and end the turn.
"Up to 5 per round" is a ceiling, not a
target. Before dispatching EACH additional `fixer` (or `fallbacker` / `perf-optimizer`)
that would run alongside another, run through `runner`:
`parity capacity --json --dir <target.dir> --max <budget.maxParallel, default 5> --running <n agents running>`,
and dispatch only when `admit` is true (exit 0). When it is false (exit 1), do NOT queue
blindly: wait for a running agent to finish, then re-check. Exit 2 means an input could
not be read (`unknown` names it): run one agent at a time and name the input
that could not be read in the round file. Re-measure before every start, never once per round: the load average
already includes the agents that are running, so a snapshot cannot say "how many in
total". Why: each fixer runs a dev server and a headless Chromium and its gates a test
suite and a build; on a 10-core / 16 GB laptop with swap 90% used, three concurrent
agents pushed the 1-minute load to 11.8 and everything got slower, not faster. The first
agent of a round needs no check.

**Gate baseline, once per round.** Before the FIRST `fixer` of a round (and before a
`porter` batch in the port phase), through `runner`:
`parity gate --cand <cand_url> --dir <target.dir>/.parity --pages <the card/component pages> --update-baseline`
on the target's current accepted state. It refuses (exit 2, nothing written) when a page
could not be loaded: warm or restart the candidate and re-run; never dispatch fixers
without a baseline, they would get exit 2 on every commit. Pass each fixer `cand_url` and
`pages` (the paths its card touches); it runs `parity gate --only <pages>` before every
commit and stops on a regression. A fix PR whose gate passed and that intentionally moved a
page re-baselines itself. Why: a regression found by the end-of-round `parity run` costs a
whole extra round; the gate finds it before the commit, in seconds.

**What EVERY `fixer` / `porter` / `fallbacker` dispatch prompt must carry** (the agent file is
its system prompt, a long handoff file gets read with `head`, so the dispatch prompt itself is the
only place measuring instructions are reliably seen). `fixer` and `porter` get it as the **Task
brief** in the orchestrator skill (the card, its findings, target `conventions.rules` + `gates`,
1-2 reference paths); the `Run:` line and the last line of that template are this list:
- `cand_url`: its OWN preview port (`bun run preview -- --port <n> --strictPort`, one per agent), never the dev server;
- `pages`: the paths it owns (what `parity gate --only` and `probe --page` take);
- `golden_dir`: `<target.dir>/.parity/golden` (absolute: the fixer works from a worktree, where a relative `.parity/golden` does not exist), the one prod recording (`parity state get golden --json`), so prod is not hit in a fix loop (`--golden`). Only when that recording exists (its `context.json` is there): with none, leave the line out and the agent measures against `prod_url`, since a `--golden` folder with no recording makes `probe` and `gate` exit 2;
- the baseline is recorded (see above) and the agent runs `parity gate` before every commit;
- the measuring rule, verbatim: "measure with `parity probe` (run `parity probe --help` first), verify with `parity gate`; never write a browser script, and if `probe` cannot answer, say what was missing as `probeGap` in PARITY_RESULT".
Never write "a small playwright/bun script" or "optionally `parity ...`" in a prompt: three of four
fixers in one run were told to script, and none was told to gate.

**Merge mode (`budget.stackPrs: false`, default).** Independent PRs off `main`,
merged one at a time. For each card this round filed or updated (up to 5 per
round, each admitted as above; get their numbers by matching the titles `parity qa file` printed against
`parity studio tasks --repo <target.repo> --search "[QA]" --json`, via `runner`):
1. Spawn `fixer` with a Task brief for the card (`card: {number, title, body}` in `Findings`,
   `base_branch: <target default branch>` in `Run`) → it creates a commit + PR off `main`.
2. Run `runner` with the build command to catch regressions (`style` / `content` /
   `cls-fallback` routes: the pre-commit `parity gate` the fixer already ran is the regression
   check; run the build only when the escalation check below upgrades the card).
2b. **Escalation check**, before any gate (see "Route per card"). Then follow the card's route:
   the `deterministic` step for a lighter route, 3 / 3b / 3c for the others.
3. **Review gate (code).** Spawn `reviewer` with the PR number + conventions. If
   `approved: false`, re-spawn the `fixer` with the `blockers` and repeat (max 2
   review cycles per issue, then the issue escalates: see "When a gate escalates"). The one
   exception, for every gate: a second refusal whose blockers all carry an `id` or a `file` +
   `rule` that no earlier refusal of that gate named is a new defect, and gets another cycle, up
   to 4 refusals by one gate. Plain-text blockers always count as a repeat.
3b. **QA gate (pixels).** Invoke the Task tool with `subagent_type: "qa"`,
   passing `scope`, `name`, `prod_url`, `cand_url` (**the PR's preview deploy**),
   `selector`, `target_dir`, `plan_dir`, `pr` and `repo`. It posts the verdict
   and the diff images on the PR itself. Same loop as step 3: `approved: false`
   → re-spawn the `fixer` with its `findings`, max 2 cycles, then it escalates.

   Also pass `base_url`, the preview of the PR's base commit: `qa` judges the PR's delta
   against it (`parity heatmap --base`), so a difference main already had is not blamed on the PR.

   `cand_url` must be the PR's preview, never localhost: the dev server is on
   the base branch and would measure code the PR has not applied — the same
   reason step 4 refuses to advance on an unmerged fix.
3c. **Security gate.** Per `budget.securityGate` (`sensitive` default | `always` |
   `off`): run `gh pr diff <pr> --name-only` through `runner` and, when any path
   or its content touches a sensitive surface, invoke the Task tool with
   `subagent_type: "security"` (`pr_number`, `pr_url`, `target_dir`,
   `conventions`, `creds` if the user gave a test login). Sensitive means:
   auth/login/session/cookies, account/orders/addresses/wishlist, cart/checkout/
   payment, server functions / invoke / API routes, worker-entry or cache
   headers, env/secrets, proxies. `approved: false` → re-spawn the `fixer` with
   its `blockers`, max 2 cycles, then it escalates. Not sensitive → record
   `security: "skipped"`; `off` → `"off"`.

   Why all three: `reviewer` reads the diff, `qa` looks at the page and
   `security` hunts what neither can see — another customer's data. `reviewer`
   reads the diff and `qa` looks at the page. Clean code
   that renders wrong passes the first and fails the second, and it is the
   failure a client notices. A `qa` verdict of `inconclusive` is NOT a pass —
   it means nothing was measured, and it blocks exactly like a rejection.

   **Record the gates in `state.gates[<pr>]`** as they resolve, with the route:
   `{route: [...], review, qa, security, steps}`. `steps` holds the result of every route step
   that is not an agent gate (`{"security-test": "passed", "login-test": "passed", …}`). On a lighter
   route `review` and `security` are `"skipped"` and `qa` is the object the deterministic step produced:
   `qa: {mode: "deterministic", command: "<the exact parity heatmap/probe command>", verdict: "identical"}`
   (a batch: one such object per card in `qa.checks`, `verdict` identical only when all are).
   An agent `qa` stays the string it was (`"identical"`). Without it a
   compaction or a `/parity:resume` re-enters `fix` with no memory of whether
   QA ran, and "only a PR approved by BOTH gates merges" becomes a claim with no
   evidence — where the path of least resistance is to merge.

   **When a finding is `image-source`**, do not send a fixer at it. Both sides
   pulling images from different CDNs is one infrastructure decision, not a
   per-component defect, and dispatching it per component turns day one of a
   migration into an escalation storm — after which somebody stops running the
   gate, which is worse than not having it. `[ask:judgement]` Park it ONCE as a
   migration-wide blocker (`kind: judgement`, `applied`: "blocked for pixel parity
   on image-bearing components"), name the two hosts, and say plainly in the round
   file that pixel parity is unreachable until it is resolved; keep working on
   everything that does not depend on images. Anything the user then decides to accept
   is an `as-is` decision and theirs to make — including `parity accept`, which
   takes findings out of the score; never run it on your own, delegated or not.

   **When QA returns `vanished`** — prod matched the component zero times on a
   page that loaded, still zero after consent dismissal and a scroll — the
   component was live at capture and is gone from prod now (a campaign that
   ended). **Apply this rule without asking the user** (`[ask:contract]`: it is a
   standing decision, no question exists). It is a standing
   decision the user made once, recorded in decocms/parity#466, which is why it
   needs no question per component. It is NOT `as-is` or `upgrade`: those still
   stay the user's call, row by row.

   **The evidence is the only trigger.** Do NOT apply this rule, and do NOT
   set `vanished`, unless `qa` itself returned `"verdict": "vanished"` with
   BOTH re-checks (`parity section` and `parity locate --label`) finding
   nothing on prod. Your own reading of a heatmap, a fixer's report, a
   screenshot or a hunch is not that evidence. If prod still renders the
   component, or either re-check finds it, it is not gone — the selector is
   wrong: treat it as `inconclusive` and keep the card open. Applied without
   that proof, this rule ships a live component disabled and settles its row,
   which is exactly how a real gap disappears from view.

   With that verdict in hand, re-spawn the `fixer` on the same card with
   these instructions:
   1. Port the component from the capture — the screenshots, copy and asset
      URLs saved for it, plus the card body. Prod has nothing left to read.
      Take images from the component's `imageFiles[].path` (local copies made
      by `--download-component-assets` in reconcile), not the URLs, which the
      CDN may have purged. An entry with `error` or `skipped` has no local
      copy; a capture made without the flag has no `imageFiles` at all — then
      fall back to the URLs in `assets.images`.
   2. Make it CMS-editable section(s), and ship them **disabled**: saved as a
      reusable block that is not placed on the page, or placed behind a flag /
      matcher that is off. Editors turn it back on for the next campaign.
   3. Remove any starter or placeholder content occupying that slot.
   4. Write a **"How to re-enable"** section in the PR body: which block, where
      in the CMS, what to flip.

   Then, through `runner`:
   ```
   parity event decision --dir <plan_dir> --data '{"component":"<name>","rule":"vanished","capturedAt":"<capture date>","why":"<what prod shows now>","pr":<pr>}'
   parity plan set-status <name> vanished --note "<capture date>: <why it is gone>" --dir <plan_dir>
   ```
   `set-status … vanished` refuses to run without `--note`: a vanished row with
   no date reads as a forgotten gap later. The capture date is the plan's
   `timestamp`. Finally dispatch `qa` in page mode (no `selector`) to verify the
   page without the component: no regressions, and nothing compared against the
   vanished element. The merge gate is unchanged — that page-mode verdict is
   the `qa` gate for this PR.

   **When a gate escalates** (review, QA or security out of cycles, a card out of
   reruns), say what happens to the round: the PR stays open, the card stays in its
   column, it is named in the round file as deferred, and the round advances with that
   issue excluded. `[ask:judgement]` Delegated, a defect that needs a decision rather
   than more code (design call, prod-vs-spec) follows the `as-is` rule in
   `phases/pages.md`; everything else is parked (`applied`: "PR left open, issue
   excluded"). An escalation with no stated exit stalls the phase, and a "escalate to
   the user" that waits for a reply stalls the run.
4. **Merge gate.** Merge only when the PR is approved **for its route** (every step of the recorded route resolved). Logic / sensitive
   routes: `state.gates[<pr>].review === "approved"` **and** `qa === "identical"` **and**
   `security` is `"approved"`, `"skipped"` or `"off"`. Lighter routes: `route` has no
   `reviewer`/`qa` step **and** `qa.mode === "deterministic"` with `qa.verdict === "identical"`
   (every check of a batch) **and** the escalation check ran with no upgrade. A PR with no
   `state.gates[<pr>].route`, or one whose recorded route is shorter than the diff warrants, does
   not merge: only evidence merges.
   - `gh pr merge <pr> --squash --repo <target.repo>` (`--repo` is required by the guard; `--merge`/`--rebase` and
     `--delete-branch` allowed), via `runner`. Merges go through `hooks/merge-guard.mjs`, which approves exactly that
     command on its own when all hold: the PR is open against `state.target.branch`, and the latest `route-check` for
     the PR is `ok` for the PR's current head commit. If there is none for the current head, the guard runs
     `parity route check --repo <target.repo> --pr <n>` itself and re-reads the event: `ok` for the current head
     allows, a `missing` verdict denies with the steps to add (add them, run them, merge again), and anything else
     (cannot judge, a push in between, a crash, a timeout) gives no decision and the normal permission flow runs.
     A chained command, an other-repo `--repo` or a PR that is not open gets no decision; a missing `--repo` is denied
     with the exact command to use. `--admin` and `--auto` are denied.
     A merge the classifier still refuses is `[ask:hard-stop]` below, not a retry with other flags.
   - Merging into the target's default branch after the three gates is a contract item
     (`[ask:contract]`, merge mode). If branch protection blocks auto-merge,
     `[ask:hard-stop]` park "merge PR #n" (`blocks`: this issue) and exclude the
     issue from the round — do NOT continue to `parity` against an unmerged fix (the
     dev server would still be running the unpatched code). Other issues go on.
5. After the merge, pull the target so the running dev server picks up the fix.
   **Remove the fixer's worktree** (also when its PR was closed instead): through
   `runner`, `git -C <target.dir> worktree remove <worktree path>`. Disk, not CPU, was the
   silent limit once (19 worktrees of ~540 MB left 4.7 GB free), and a merged PR's
   worktree is dead weight. Never add `--force`: git refuses a worktree with uncommitted
   changes, so keep it, name it in the round summary and leave it to the user.
   This applies to EVERY merge you run, not only a fixer's: a porter's PR (`port/…`), a
   drift or hunt card and a merge a `runner` did for you all leave a worktree behind. A live
   run kept 15 worktrees (~1 GB of `node_modules` each, a `next start` in most) because this
   step only ran on the fixer path. After each merge or close, find the worktree by branch
   (`git -C <target.dir> worktree list`) and remove it. Detached `rN-main` previews of a
   finished round go the same way once the next round's preview is up. As a net,
   `parity capacity --reap` does this as a net and more: it stops servers by PID and removes the clean worktrees of every merged or closed PR and of `rN-main` previews of earlier rounds (never a dirty one, one with unpublished commits, or the active round). Run `parity capacity --reap --emit --dir <target.dir>` via `runner` at the end of each round; the hooks also run it after every agent stop. Read its `kept worktree …` lines: each names why one stayed.
6. **Close the card on evidence**, via `runner`:
   `parity studio move <card> done --comment "<pr url> — route: <kind>, review: <…>, qa: <…>, security: <…>" --yes`.
   The gate results go on the card because the client reads the board, not the PR.
   A card that came from an owner task also closes the task:
   `parity event task-status --dir <target.dir>/.parity --data '{"task":"<id>","status":"done","pr":<n>,"agent":"fixer"}'`.
7. **Queue card status**: PR titles and branches carry the card id (`fwup <card-id>: ...`; `A+B` for several), which is how the hook links a PR `runner` opened to its card; a hook sets it `done` on `gh pr merge`; do not hand-edit `queue[].status`, `pr`, `prState` or `mergedAt` for a PR-backed card: they live in `.parity/queue-sync.json` (hook and `parity queue sync`, read from GitHub) and are merged over your queue, so a stale copy of the queue in your next whole-state write cannot undo them. Read the queue with `parity queue show` (via `runner`), not by cat-ing `migration.json`.
   **Set the plan row, same turn as the merge** (`runner`; the plan is what progress bars
   read, not the card): the PR's component, `qa` approved → `parity plan set-status
   <component> done --dir <plan_dir>`; merged with a remainder → `partial`; a delegated
   `as-is`/`upgrade` merge → that status with `--note "<date>: DELEGATED — <why>"`. A card
   that `qa` or the hunter reopens → `set-status <component> partial`.

**Round summary.** First `parity queue sync --dir <target.dir>/.parity` via `runner` (a hook already moves a card on `gh pr merge`; this catches the rest), then `parity plan reconcile --apply --dir <plan_dir>` via `runner` (catches
any row step 7 missed, and fires the `status` events), then end every round by writing `.parity/rounds/<round>.md` through
`runner` — at most 15 lines, never re-stated in chat (3 lines and the path at most) —
listing each PR with its files/lines
(`gh pr view <pr> --json changedFiles,additions,deletions`) and flagging any
over `budget.maxPrFiles` / `maxPrLines`, then the score, **Delegated decisions**,
**Parked questions** and **Deferred** (the triager's `deferred` list, held cards,
escalated issues). When a single-card fixer returns `oversize`,
split by page/topic into a new branch (stacked on the previous one when
`stackPrs`) instead of growing the open PR; when a batch's returns `oversize.cards`, those cards
go back to the queue (above). Each fix round is its own commit
range, mapped to one card.

The round file also carries **minutes per card by kind**: `parity timeline --dir <target.dir>/.parity --round <round> --json`
(`agents.minutesPerCard`, joined from the `card-route` events), one line (`style 5.0 min (3), logic 24.0 min (2)`), and the
number of upgrades. That is how a route's saving is checked, not assumed.

Increment `round`. Advance to `parity` only once this round's fixes are merged.

**Stack mode (`budget.stackPrs: true`).** Nothing is merged — each fix PR is
based on the PREVIOUS fix's branch, so the **top of the stack accumulates every
fix and its preview deploy shows all fixes together**. Process issues
**sequentially** (a stack is a chain; no parallel batch). Maintain
`state.stack = [{issue, pr, branch, base}]`.
1. `base` for the first issue = the target's default branch; for issue *k* = the
   `branch` returned by issue *k-1*'s fixer.
2. Spawn `fixer` with the card and `base_branch: <base>` → commit + PR
   **based on `<base>`** (the fixer passes `--base`). Append `{issue, pr, branch,
   base}` to `state.stack`.
3. Build check + **the review gate** exactly as merge mode — the `reviewer` sees
   only the incremental diff against `<base>`, which is the right unit to review.
   Run the **security gate (3c)** per PR as well: it reads the diff, so it is
   attributable to the PR even in a stack.
   **The QA gate does not run per-PR here.** A stacked PR's preview contains its
   own fix plus every fix beneath it, so a `differs` there is not attributable to
   that PR, and with no merge gate the verdict would block nothing anyway. QA
   runs once, at `stack-review`, against the top branch.
4. **No merge gate.** Leave the PR open. Do NOT merge, do NOT delete branches.
5. The next fixer branches off the previous fix branch to continue the chain.
   Each fixer works in its own worktree, so the workspace's HEAD never moves
   and there is nothing to restore between issues.

After the last issue, go to **stack-review** (below) instead of `parity`. Never
interleave stack mode with the merge-gated `parity` loop — with nothing merged,
a re-score would measure unpatched code.

### stack-review  *(stack mode only)*
The top branch (`state.stack[last].branch`) is the cumulative candidate — so
this is where the QA gate belongs in stack mode. Dispatch `qa` against the top
PR's preview before reporting, and include its verdict below; a stack that is
about to be landed in one go deserves one pixel verdict on what will actually
ship. The final report (not a question) carries:
- The ordered stack (card → PR → branch), bottom to top, each with its
  files/lines and an over-cap flag.
- The **top PR's preview URL** — that deploy contains ALL the fixes together
  (the deco control plane's per-PR preview, posted by `deco-hosting[bot]`). This is the "one
  preview with everything" the stack exists for.
- How to land it: **merge bottom-up** (PR #1 into `main` first, then retarget/
  merge #2, …). Do NOT `--delete-branch` mid-stack — deleting a base branch
  closes its child PR. Delete branches only after the whole stack is merged.

Then write this as the final report, set `phase: "done"` and stop: landing the stack
is `[ask:hard-stop]` (merging is not in the contract of a stack run), so it is listed
under **Parked questions** as "land the stack", never attempted.

### Board mode  *(`state.qa.fixMode: "board"`)*

The cards are already on the board (triage above). The board's Super Agent fixes
them; you do not dispatch `fixer`. These are deco Studio MCP calls (the user's
Studio connector — it is not bundled in `.mcp.json`; if its tools are missing,
`[ask:hard-stop]` park a `credential` question "board mode needs the Studio connector"
and run the cards in `plugin` mode only if the contract allows it; otherwise nothing
here can advance). Card authoring and monitoring details:
`skills/board-task-writing/SKILL.md`, "Monitoring a run" — pass the path, do not
load it here.

For each filed card (same 5-per-round cap; the board's agents run in Studio, so assigning
needs no admission check, but the local verification you run per card (steps 3-4) does: check
capacity before starting each additional one; specialist issues — `fallbacker`,
`perf-optimizer`, `image-source` — keep the routing above and are not assigned):
1. **Assign:** `TASK_BOARD_ITEM_UPDATE` with `assigneeId: "super-agent"`. That
   queues a run. `TASK_BOARD_ITEM_RERUN` only works on a card already assigned
   this way, so never reach for RERUN first.
2. **Monitor:** the run is the thread `Implementer: <card title>`
   (`COLLECTION_THREADS_LIST`, then `COLLECTION_THREAD_MESSAGES_LIST` for what it
   ran); the PR and its `deco/preview` check come from `TASK_BOARD_ITEM_PRS_GET`.
   Check between other work, not in a loop.
3. **Verify on the PR preview** once the check is green — a green check means the
   preview built, not that the bug is fixed. Via `runner`, run the card's own
   `verify` command (or its regression spec:
   `BASE_URL=<preview> npx playwright test -c tests/qa/playwright.config.ts <spec>`)
   against the preview, then the `qa` pixel gate (step 3b above) with `cand_url`
   = the preview. A `qa` `inconclusive` is not a pass here either.
   Then dispatch `reviewer` on the PR diff — a passing check is not a sound fix.
   On the first board run this caught three kinds of fix the specs passed: one that
   made a category "non-empty" by pointing it at an unrelated collection (the test
   passed, the shopper would see the wrong products), two PRs fixing one root cause
   in different ways (keep the one that fixes the cause, close the other, and re-check
   the cards it also fixed), and generated files or a second lockfile committed by
   accident. Any of these → comment and hold the card (or RERUN with the reason);
   a content decision (which products a category shows) is `[ask:judgement]` and
   never delegable — it is the merchant's: hold the card, park it, go on.
4. **Comment the verification on the card** (`parity studio comment <card>
   "<command> → <output>; qa: <verdict>" --yes` via `runner`) and record it in
   `state.gates[<pr>]`, so a resume knows what was checked.
5. **Wrong fix:** comment the exact failing command and its output on the card,
   then `TASK_BOARD_ITEM_RERUN`. Max 2 reruns per card, then it escalates (above) and
   is named as deferred in the round file.
   If the target repo runs `tests/qa` on every PR preview (a CI check, usually `qa`), that
   check must have **finished and passed** before shipping — a check still running reports an
   empty conclusion, not "pending"; the first hand-run shipped a PR while it was still going. If
   the repo has no such check yet, add one (it is what stopped a merged regression from
   recurring) — the board's GitHub App cannot push `.github/workflows/`, so push it via `runner`.
6. **Ship one at a time** — `[ask:hard-stop]` promoting to production is outward-facing:
   only when `autonomy.authorized` holds `promote-board-cards`, otherwise park "promote
   card #n" and stop at `ready_for_deployment`. Authorised: move the card to `ready_for_deployment` (`parity studio move <card>
   ready_for_deployment --yes`), then `TASK_BOARD_PROMOTE_TO_PRODUCTION`. Every fix
   PR adds the same `tests/qa/playwright.config.ts` and `@playwright/test` entry, so
   after the first ships the rest conflict there: update each branch with the target's
   main (taking main's side for those shared files), wait for its preview, then
   promote. Pull the target afterwards so the dev server runs the fix, and run
   `parity sweep regress` against production once the deploy lands.

The round summary and the advance to `parity` are the same as merge mode. Board
mode does not combine with `budget.stackPrs` — the board ships each card on its
own; say so if both are set.

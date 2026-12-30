---
name: parity-validation
description: How to run parity correctly for each case in a migration. Load when running parity run / section / benchmark or interpreting the score.
---

# Parity Validation

## Before you measure anything: is the source on disk?

**A parity run tells you WHERE a page is wrong. It cannot tell you what the
component is supposed to BE.** When `state.source.repo` is set, the
implementation exists — whoever fixes the page reads it before reading computed
styles off production, so put its path in the `fixer`/`porter` prompt.

This skill is the one that gets loaded when someone says "this page looks
wrong", and everything below is pixels: scores, visual diffs, bundles. That
framing is a trap on a migration whose source is a sibling directory. The
failure it produces is specific and expensive:

- measuring prod element by element to recover values the source declares as
  literals;
- inferring structure from a screenshot when the JSX is readable;
- the same surface coming back from the user three and four times, each round
  fixing the one element they pointed at.

The division of labour:

| | answers | authority |
|---|---|---|
| source file (`source_dir`) | what the component IS — structure, props, state, every class including the ones no screenshot can show | the specification |
| parity run / screenshots | WHERE the target differs, and whether you are done | the oracle |

Use both. In that order. `porter`'s own precedence table is the long form of
this — read it (`agents/porter.md`, "Where the truth is") before a re-port.

Only when there is no source (a `live-only` capture) do the captures become the
specification, and then say so in your notes so nobody later mistakes a redraw
for a translation.

## Command selection (delegate to `parity-specialist`)

Invoke the Task tool with `subagent_type: "parity-specialist"` for the exact
command, then run it via the `runner` subagent (`subagent_type: "runner"`).
Never guess flags and never run bash from the orchestrator directly — the
`prod->cand` pair syntax and `--cand-selector` only exist since v0.22.
Full command surface (run vs e2e, section, benchmark, vitals, cache, audit) with
flags and when to use each: `skills/knowledge/parity/commands.md`.

## The loop command, and the sign-off command

`parity run` is run every fix round, and an agent waits on it. Use the cheap form in the loop and
the full form once before sign-off:

| When | Command | Why |
|---|---|---|
| each fix round | `parity run --cand <candUrl> --golden <dir> --pages <paths this round touched> --flows none --vitals-pages 0` | prod comes from the recording (no second side, no prod noise), only the touched pages are captured, no flow runs: about 175 s on a 4-page storefront against 290 s with `--golden` alone and 400 s+ without it |
| closing each round | the same command with `--flows plp,pdp,search` instead of `--flows none`, and `--pages` holding at least one listing page when the site has any | the loop clicks nothing, so a dead filter trigger or a sort that does not reorder survives every round; this one presses both on a real listing page, opens a product page and types into the search. The recording needs `--flows purchase-journey,plp,pdp,search` (re-record a golden made before `search` joined) (without a prod `plp` capture the check judges cand alone, by absolute criteria) |
| before sign-off | `parity run --prod <prodUrl> --cand <candUrl>` (or `--golden <dir>` if the recording is fresh) with the plan's pages, **with** flows | the loop's `e2e` checks are `skipped` (`flows-skipped` caveat): a loop never exercised the checkout, so its score cannot be the sign-off score |

`<dir>` is `<target.dir>/.parity/golden` (absolute: agents work from worktrees): `parity run --prod <prodUrl> --cand <candUrl> --flows purchase-journey,plp,pdp --record <scratch>`
then `parity golden replace <scratch>`, made once at the start of the migration (it holds full page HTML and
screenshots of both sides: never commit it) and made again the same way when its age warning prints or prod has
shipped. The new recording REPLACES the old one (one `golden-replaced` event is all that stays); never keep `golden-v2`. `parity run --timings` prints where a run's
time went when one is slower than this. Flags, costs and what each one gives up:
`packages/parity/docs/cli.md`, "The migration fix loop".

## Reading the score

```
parity-output/runs/<latest-runId>/report.json
→ verdict.score          // 0–100, higher = closer to prod
→ verdict.status         // "pass" | "warn" | "fail" | "inconclusive" (judged too little: read verdict.notJudgedInScope, never treat as pass)
→ verdict.modulesNotMeasured // modules whose checks judged nothing: out of the score, never a pass
→ topIssues              // one issue per root cause, by severity then breadth; first 5 are actionable
→ visualDiff.parityOk    // boolean — binary signal for visual equality
→ verdict.rawScore       // present when findings were accepted as-is: the score WITH them
→ acceptedFindings       // { count, stale } — stale = an acceptance that matched nothing
```

`verdict.score` leaves out findings the user accepted with `parity accept`. **Never run
`parity accept` yourself** — accepting is the user's call, exactly like `plan set-status as-is`.
Propose it (scope + note) and wait. Report both numbers; flag every stale acceptance to the user.

Score interpretation during migration:
- < 60: significant gaps, multiple high/critical issues
- 60–79: major sections ported, some visual/content drift
- 80–94: mostly matching, fine-grained issues
- 95–97: target threshold — the pre-go-live sources (benchmark, qa-sweep) run in the next verification
- ≥ 97: ready for the pre-go-live verification and `parity readiness`

Score and status are separate signals (score v3): a run can read `91 · FAIL` — high findings
make the status FAIL but only weigh into the score. The score is held at 79 only by a live
critical finding or a check that failed without a finding. Gate on `status`; track progress
with `score`.

## When a parity run produces issues about parity itself

A bug in parity (hanging browser, wrong selector, broken screenshot) is NOT a
site issue. File it on `decocms/parity` repo (not the migration target):
`gh issue create --repo decocms/parity --title "..." --body "..."`

## `--pages-file` format for cross-path pairs

```
# One entry per line; blank lines and # comments ignored
/                         # same path both sides
/cooktop-60/p->/ar-condicionado-12k/p   # different PDPs
```

Write the file to `.parity/pages.txt` in the target repo.

## The zero-tolerance gate (`parity heatmap`)

`parity run`'s score is a progress meter. It is not a gate: the visual check
inside it never fails on pixels, by design — an LLM gives the verdict. When you
need a yes/no that answers the same way twice, use `parity heatmap`.

```bash
parity heatmap --prod <prod> --cand <cand> \
  --selector '<prod selector>' --cand-selector '<cand selector>' --json
```

Zero differing pixels, at every viewport from mobile to 2560px, or it fails.
There is no flag to loosen that. Three verdicts — `identical` (exit 0),
`differs` (1), `inconclusive` (2) — and **`inconclusive` is not a pass**: it
means two comparable things were not compared (different sizes, the selector
matched ≠1 element, `deviceScaleFactor` differs, fonts still loading, or prod is
not stable against itself). Treat it exactly like a rejection.

Do not run this yourself in a loop — invoke the Task tool with
`subagent_type: "qa"`. That agent confirms the candidate is serving the current
commit first, runs the command, looks at the diff images, and comes back with
typed findings (which element, which property, how many px) plus, with `--pr`,
a comment on the PR. It fails closed: anything it could not measure is a reject.

## Single-section loop (a porter validating their component)

```bash
parity section \
  --prod https://prod.example.com \
  --cand http://localhost:3000 \
  --selector '.vtex-store-components-3-x-container' \
  --cand-selector '[data-fs-product-shelf]' \
  --prompt
```

The `--prompt` flag emits a `*-bundle.json` + `*-prompt.md` the fixer can
read directly to understand the delta.

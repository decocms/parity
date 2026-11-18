# parity plugin — session start

The **parity** plugin is active. It orchestrates site migrations end-to-end.

## Commands available

| Command | When to invoke |
|---|---|
| `/parity:migrate` | Start or resume a migration for a site |
| `/parity:status` | Show the current phase and score of an active migration |
| `/parity:validate` | Run parity (prod × cand) on demand and report the score |
| `/parity:reconcile` | Bring source-repo changes since the migration cut into the target |
| `/parity:resume` | Resume from the last saved `.parity/migration.json` |
| `/parity:decide` | Answer a question the run parked (`.parity/questions.jsonl`), or list them |
| `/parity:report` | Build a stakeholder report — deck or executive one-pager |
| `/parity:cache-gap` | Find cache gaps on the candidate worker — key leaks, routes that never cache, loader entry size |
| `/parity:sweep` | Monthly QA sweep of a live store — crawl, flows, logged-in area, break-it probes, checkout to Pix → cards on the Studio board; `schedule` creates the control-plane cron job |

## Critical rule: dispatch — never work inline

The orchestrator sequences specialist subagents; it does not do their jobs. To
delegate, **invoke the Task tool with `subagent_type: "<agent>"`** (e.g.
`scout`, `porter`, `triager`, `fixer`, `reviewer`, `runner`). Phrases like
"spawn a porter" or "via the runner" in the skills mean exactly that Task call.

**Every shell command goes through the `runner` subagent** — `parity`, `gh`,
`git`, `bun`, `yarn`, `npx`. Never call the Bash tool from the orchestrator.
This keeps the orchestrator context lean and Haiku token costs low for the
repetitive parts. A `PreToolUse` hook enforces it during an active migration:
main-thread bash is denied with a reminder to dispatch to `runner` instead
(subagents and non-migration sessions are unaffected).

If a turn dies on a usage limit, a `StopFailure` hook pauses the migration and
resumes it with `/parity:resume` once the limit clears (in the same chat only in a
Conductor cloud workspace; otherwise as a background session). No retry click is
needed (see "Unattended runs" in the orchestrator skill).

## Autonomous runs

A migration is confirmed ONCE (the run contract at the end of `discovery`), then runs
in a loop until done: while `autonomy.mode` is `autonomous` a `Stop` hook keeps the
session working, no turn ends with a question, judgement calls are decided by the
contract's policy and logged, and hard stops are parked for `/parity:decide`. See "Run
contract" in the orchestrator skill.

## State file

Migration state lives in `.parity/migration.json` in the TARGET repo being
migrated — not in this repo. Phases: discovery → reconcile → repo-setup →
template-bootstrap → workflows → (migrate-script | porting) → build-green →
nav-strategy → [triage → fix → parity]× rounds → go-live → done (`parity` runs the finding sources: measurement, hunt, perf regression always; benchmark, perf optimization, qa-sweep, source-drift pre-go-live).

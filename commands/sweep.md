---
description: "Monthly QA sweep of a live store — crawl, flows, logged-in area, break-it probes, checkout to Pix → cards on the Studio board"
---

# /parity:sweep

Monthly QA sweep of ONE live store: crawl it, run every flow (purchase, search, cart, coupon,
login + account area, adversarial probes, checkout up to Pix), confirm and extend the findings
with the `sweeper` agent, and file them as detailed cards on the deco Studio task board.

Arguments:
- `<url>` — the store (required for a run)
- `--repo <owner/name>` — repository to put on the cards (must be imported into the Studio org)
- `--min-severity <sev>` — lowest severity that becomes a card (default `medium`)
- `--max-pages <n>` — crawl cap (default 150)
- `--allow-order` — let the checkout flow SUBMIT the Pix order (also needs `checkout.placeOrder`)
- `--no-agent` — skip the `sweeper` pass (deterministic findings only)
- `--dry-run` — print the cards instead of creating them
- `schedule <url> [--site <site> | --org <org>] [--cron <expr>]` — create the monthly control-plane job instead of running

This is the same QA core a migration uses (`sweeper` → `card-reviewer` → board cards): a
migration runs it on the candidate before go-live (the `qa-sweep` source in
`skills/migration-orchestrator/phases/parity.md`), and files non-sweep findings (triage, the pixel
gate) with `parity qa file --issues <file.json> --url <site>`.

Dispatch everything; do not run commands yourself. Every shell command goes through `runner`.

## Preflight (runner)

1. `parity --version` — the CLI must be ≥ 0.34 (has `sweep`).
2. `test -f .parityrc.json && cat .parityrc.json | head -60` — if there is none, tell the user
   what the sweep will skip without it (login, checkout, coupon) and continue; a sweep with no
   config is still a sweep.
3. `env | grep -c '^PARITY_LOGIN_'` — `2` means login + account area + checkout can run. `0` is
   fine; say so in the report.
4. `parity studio tasks --limit 1` — proves the Studio board is reachable. If it fails, run the
   sweep anyway and file nothing; the report on disk is the deliverable.

## Run (runner, detached — this takes 20–60 minutes)

```
parity sweep --url <url> --json [--max-pages N] [--allow-order] [--repo R]
```

Do NOT pass `--board` here: the agent pass comes first. Read `runId` from the JSON line.
Exit 2 means the sweep did not finish (watchdog cut, or a post-report probe without a result):
the JSON line is printed before the probes, so read `interrupted` and `probesUnfinished` from
`parity-output/runs/<runId>/report.json` and say what did not finish. Never call such a sweep clean.

## Agent pass (unless `--no-agent`)

Dispatch `sweeper` via the Task tool with `subagent_type: "sweeper"`, passing `url`,
`run_dir: parity-output/runs/<runId>`, and any `focus` the user gave. It writes
`sweeper-issues.json` next to the report and answers with `PARITY_RESULT`.
If its `PARITY_RESULT` has `blocked` (browser tools absent) or `unattempted` entries, the sweep is NOT complete: say so in your summary, with what was left unchecked, and never call it clean.

## Card review (unless `--no-agent`)

Dispatch `card-reviewer` via the Task tool with `subagent_type: "card-reviewer"`, passing
`run_dir` and the dry-run command `parity sweep file --run <runId> --board studio [--repo R] --json`.
It is a different agent from the one that wrote the cards on purpose. It writes
`card-review.json` (rewrites + held cards with reasons) and answers with `PARITY_RESULT`.

## File (runner)

```
parity sweep file --run <runId> --board studio [--repo R] [--min-severity S] [--yes]
```

Without `--dry-run` from the user, pass `--yes`. If the command refuses because the board's
`triage` column has an automation, STOP and ask — filing would start one agent run per card.

## Report back

Severity totals, the trend line (new / recurring / resolved vs the previous sweep), the cards
created (`#keySeq` + title), the cards the reviewer held and why, the summary card, and the "não verificado" list verbatim — those
are the places the sweep could not look, and the client should know coverage was bounded.

## `regress`

`parity sweep regress --url <url> --specs <checkout> --json` runs only the store's `tests/qa`
suite. Exit 1 → reproduce each failing test in the browser and file it as a regression card
(same rubric); exit 2 → say the suite did not run and why. Exit 0 → report "regression suite:
all passed (N tests)".

## `schedule`

```
parity sweep schedule --url <url> [--site S | --org O] [--cron "0 6 1 * *"] --json
```

Take the JSON payload and call the `deco-control-plane` MCP tool `JOB_SCHEDULE_PREVIEW` with its
`schedule`, show the next fire times, then call `JOB_CREATE` with the payload. If the control
plane answers that the `jobs` feature is disabled or the image prefix is not allowed, relay the
exact message and the three platform-side requirements the CLI printed — the user has to ask
the control-plane team; there is nothing to retry here.

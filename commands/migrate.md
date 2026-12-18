---
description: "Start or resume a migration for a site"
---

# /parity:migrate

Start or resume a migration for a site.

## Trigger

Load `skills/migration-orchestrator/SKILL.md` and follow it from the current
phase in `.parity/migration.json` (or from `discovery` if no state exists).

## Arguments (optional)

- `--url <prod-url>` — skip URL discovery
- `--source <dir>` — path to the source repo (skips repo detection)
- `--target <name>` — `tanstack-deco` or `faststore-v4` (skips the question)
- `--target-dir <dir>` — path to the candidate repo (skips repo-setup)
- `--stage <name>` — `pages` (default) | `components` | `polish`. Skips the stage confirmation. `components` is for a from-zero scaffold with no page to close yet; `polish` for a target whose pages are all closed.
- `--board <where>` — `terminal` (default) | `studio` (per-page kanban destination)
- `--resume` — force resume even if last phase is ambiguous

## First turn

1. Check for `.parity/migration.json` in the current directory or any parent.
2. If found: announce the current phase and continue from it, **without asking** — a
   state with `autonomy.confirmedAt` is already confirmed, and one without it is
   supervised: `discovery` produces the contract. Same as `/parity:resume`.
3. If not found: run discovery (delegate to `scout`). It reads the intake first (`parity state get intake.json --json`) when
   one exists (`parity migrate new` and the hub wizard write it): what the intake answers is not
   asked, and one with `autonomy.confirmedBy` stands in for the message below. Its last step is the **run
   contract** (`phases/discovery.md`): ONE consolidated confirmation — source,
   target, scope, definition of done, budgets, where the candidate is measured, what
   is out of bounds, and who decides `as-is` / `upgrade` — after which the migration
   runs in a loop until `done` (see "Run contract" in the skill). Flags passed above
   pre-fill their lines of that message; they do not skip it.
4. Record the run in `.parity/migration.json` with `parity state merge --init --json '{"phase":…,"target":…}'` (one write; `--init` creates `.parity/` and an empty state on the first write; never edit the JSON by hand or with `jq`).
5. Advance phase after phase in the same turn. Never end a turn with a question while
   `autonomy.mode` is `autonomous`: judgement calls are decided by the contract's
   policy and logged, hard stops are parked in `.parity/questions.jsonl`
   (`/parity:decide` answers them). Round summaries go to `.parity/rounds/<n>.md`.

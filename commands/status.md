---
description: "Show the current phase and score of an active migration"
---

# /parity:status

Show the current phase and score of the active migration.

Locate `.parity/` from the current directory or any parent, then read ONE key at a time with
`parity state get <key> --dir <that .parity> --json` through `runner` (the file is ~200 KB: never
open it whole). Keys: `phase`, `round`, `source`, `target`, `parity`, `autonomy`, `qa`, `budget`.
Report: phase, round, source.kind, target.name, parity.lastScore, component
**the source cut** — `source.snapshot.sha` (short) and how many source
commits have landed since `source.reconciledTo.sha ?? source.snapshot.sha`
(`parity drift --json`, via `runner` — read `commits`; exit 2 means it could not tell, so report the error `message`, never a zero) —
or say plainly that no cut was recorded, which means drift cannot be
reconciled by diff; component
counts (done / pending / total) from the `status` rows (`parity plan status --json`), `qa.fixMode`, and the last 3 open QA cards on the
board (`parity studio tasks --repo <target.repo> --search "[QA]" --limit 3`).
Route that call through `runner`.

Also show **the coverage line**: `parity coverage --json --dir <target.dir>/.parity` through
`runner`, reporting covered / partial / unseen for `pages` (and `routes`, `components` when present)
next to the score, plus the first few unseen pages as the next work queue. A score is never shown
without it. Exit 2 means there is no inventory: say "nothing compared", never 100%.

Also show **the capacity line**: `parity capacity --json --dir <target.dir> --max
<budget.maxParallel, default 5>` through `runner`, reporting `slots`, `limitedBy` and
`advice` (exit 2: say which `unknown` input could not be read; exit 1 is "no headroom",
not an error).

Also show **the autonomy block**: `parity state get autonomy --json` (`mode`, `confirmedAt`,
`decisions`/`onDoubt`); the **open parked questions**
(`parity question list --json`, last line per id; each with id, question, `applied` default
and what it `blocks`, its `untrusted_client_note` quoted as the client's words when it has one, and a count of any malformed lines — a line that does not parse is
a question nobody will see); the **delegated decisions taken** (`state.decisions` entries
with `delegated: true`, each with its reason and whether it is reversible); and the last
`stalled` / `run-parked` event if it is newer than the last progress event. Answer a
question with `/parity:decide <id> <answer>`.

For where the time and tokens went, point at `parity timeline --dir <target.dir>/.parity` (through `runner`); do not summarise the event log yourself.

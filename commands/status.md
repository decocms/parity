# /parity:status

Show the current phase and score of the active migration.

Read `.parity/migration.json` from the current directory or any parent.
Report: phase, round, source.kind, target.name, parity.lastScore, component
**the source cut** — `source.snapshot.sha` (short) and how many source
commits have landed since `source.reconciledTo.sha ?? source.snapshot.sha`
(`parity drift --json`, via `runner` — read `commits`; exit 2 means it could not tell, so report the error `message`, never a zero) —
or say plainly that no cut was recorded, which means drift cannot be
reconciled by diff; component
counts (done / pending / total) from the `status` rows in the sibling
`.parity/migration-plan.json`, `qa.fixMode`, and the last 3 open QA cards on the
board (`parity studio tasks --repo <target.repo> --search "[QA]" --limit 3`).
Route that call through `runner`.

Also show **the capacity line**: `parity capacity --json --dir <target.dir> --max
<budget.maxParallel, default 5>` through `runner`, reporting `slots`, `limitedBy` and
`advice` (exit 2: say which `unknown` input could not be read; exit 1 is "no headroom",
not an error).

For where the time and tokens went, point at `parity timeline --dir <target.dir>/.parity` (through `runner`); do not summarise the event log yourself.

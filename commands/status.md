# /parity:status

Show the current phase and score of the active migration.

Read `.parity/migration.json` from the current directory or any parent.
Report: phase, round, source.kind, target.name, parity.lastScore, component
**the source cut** — `source.snapshot.sha` (short) and how many source
commits have landed since `source.reconciledTo.sha ?? source.snapshot.sha`
(`git -C <source.repo> rev-list --count <base>..@{upstream}`, via `runner`) —
or say plainly that no cut was recorded, which means drift cannot be
reconciled by diff; component
counts (done / pending / total) from the `status` rows in the sibling
`.parity/migration-plan.json`, `qa.fixMode`, and the last 3 open QA cards on the
board (`parity studio tasks --repo <target.repo> --search "[QA]" --limit 3`).
Route that call through `runner`.

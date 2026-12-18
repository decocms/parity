---
description: "Bring source-repo changes since the migration cut into the target"
---

# /parity:reconcile

Bring the source repo's changes since the migration cut into the target.

Load `skills/migration-orchestrator/phases/source-drift.md` and run it for the
active migration (`.parity/migration.json`, resolved as in the orchestrator).
It diffs the source from `state.source.reconciledTo.sha`, falling back to
`state.source.snapshot.sha` — the commit the migration was cut from.

Run it whenever the source has moved, not only at the end: on a migration that
takes weeks, several small reconciliations are far cheaper than one large one,
and the phase stops and reports if the collision count is past what one person
can review in a sitting.

Every shell command goes through `runner`; every file port through
`reconciler`, one per file.

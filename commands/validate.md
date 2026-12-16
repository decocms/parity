---
description: "Run parity (prod × cand) on demand and report the score"
---

# /parity:validate

Run parity (prod × cand) on demand and report the score.

Load `skills/parity-validation/SKILL.md` to pick the right command for the
current migration state. Route execution through `runner`. Report the score,
top 3 issues, and whether the `parity.target` was reached.

This reports; it files nothing. Findings become board cards only through the
shared QA core (`card-reviewer` → `parity qa file`), the same one `/parity:sweep`
uses — see `skills/migration-orchestrator/phases/triage-fix.md`.

Arguments:
- `--pages <list>` — same syntax as `parity run --pages` (supports `prod->cand`)
- `--selector <sel>` + `--cand-selector <sel>` — single-section comparison
- `--benchmark` — run `parity benchmark` instead of `parity run`

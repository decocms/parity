# Lessons and the self-improvement contract

Status: an evidence-gated lesson store and its read path. No loop proposes, measures or adopts
anything on its own. This file is the contract any such loop must meet before it is built, so the
first experiment cannot quietly become an unguarded rewrite loop. Adapted from ARTEX `RSI.md`; the
admission rule comes from harness2 (Google Research, arXiv 2610.14224).

## Lessons (built)

A lesson is a cue, an action, and at least one piece of evidence: the run and the finding (issue
id, sweep fingerprint, selector id, or `component:<plan name>`) that proved it. They live in
`<target>/.parity/lessons.json` and change only through `parity lesson` (`packages/parity/docs/cli.md`).

- **No evidence, no lesson.** `parity lesson add` refuses a lesson without one.
- **Reversal withdraws.** A finding accepted as-is (`parity accept add --id`), or a component whose
  verification fails (`parity plan verify <c> fail`, a `differs` from `parity plan audit`), withdraws
  every evidence row that cites it. Other reversals go through `parity lesson withdraw <ref>`.
- **No evidence left, retired.** The lesson retires with the reason and stays in the file for
  review. A lesson that still has other evidence stays active. Nothing un-retires automatically.
- **Only active lessons are read.** `parity lesson list` prints active lessons only. The orchestrator
  pastes that output into `porter` and `fixer` dispatches as data, not instructions.
- **Support is not causation.** Three runs citing a lesson are three corroborating outcomes, not a
  controlled comparison. That is why adoption below needs held-out measurement.

### Shared across migrations (opt-in)

What one migration learns can reach the next one of the same stack. Off unless a home is set:
`PARITY_LESSONS_HOME`, else `.parityrc.json` `lessonsHome` (beside `.parity/`, relative to it).
The home is meant to be a private checkout your team already uses for migration data; parity
reads and writes it but never commits or pushes it. With no home, nothing changes and nothing is
written outside `.parity/`.

- **Layout.** `<home>/lessons/<source.kind>__<target.name>.json` (both from
  `.parity/migration.json`), the local schema plus `origin` on each lesson (first promoter) and on
  each evidence row (whose run proved it).
- **Origin is a hash.** `migration.json` has no id of its own and the fields that identify it name
  the client, so the origin is `m-` plus 10 hex of sha256(`target.repo`, else the target dir). Stable
  across resumes, not a client name. It is a pseudonym, not anonymity, which is why the draft
  below drops it.
- **Promote.** `parity lesson promote` merges active lessons with live evidence. Same normalised
  cue and action as an active shared lesson unions the evidence; otherwise it is added. Only live
  rows travel, a retired shared lesson is never revived, and a rerun is a no-op. The orchestrator
  runs it on entering `done`.
- **Read.** `parity lesson list` prints local lessons, then shared ones for the same stack marked
  `shared:<origin>`, so porter/fixer dispatches get both.
- **Reversal crosses the share.** Every withdrawal (`accept`, `plan verify`, `plan audit`,
  `lesson withdraw`) also withdraws this migration's rows in the shared file. Only its own rows: the
  same ref string names a different finding in another migration. A shared lesson left with no
  live evidence retires there.
- **Toward public knowledge.** `parity lesson draft-knowledge --min N` prints a markdown draft of
  active shared lessons proved in at least N migrations: cue, action and count only. Evidence and
  origins are dropped, and URLs, emails, hostnames and `--redact` terms are replaced. There is no
  reliable pattern for a client name, so a person reviews every line and opens the PR. It never
  writes into `skills/`; adopting it falls under the contract below.

Not built: extracting lessons from findings automatically (a cue and an action are prose, so this
is a model call, and a lesson a model writes from its own run approves itself), and evidence on
learned selectors. A selector's successes are counters per run, not findings anyone reverses, so
there is nothing to withdraw.

## Self-improvement loop (not built: this is its contract)

Any change that proposes, probes or adopts edits to agent prompts, skills or knowledge from run
outcomes must satisfy all of these:

1. **Off by default.** The loop runs behind a flag in the run contract. Turning it on is an owner
   decision, checked per run, never inferred from `autonomy.decisions: "delegated"`.
2. **Live runs propose, held-out measurement adopts.** A migration can generate a candidate lesson
   or edit. It can never be the evidence for adopting it, because a live run cannot be reproduced
   and is contaminated by its own target. Adoption needs a baseline and a candidate measured on held-out
   sites with the same model, budget and judge, reported per gate with denominators.
3. **Owner approval per adoption.** The loop may prepare a branch and show the diff. Adopting it is
   one explicit owner action per edit (a `parity question` the owner answers), never a batch, and
   never the loop approving itself. Lesson status changes stay owner or CLI actions.
4. **Surfaces it never changes.** These are never in the search space: the checks and their tolerances
   (`packages/parity/src/checks/`, `expected-divergence.ts`, gate tolerances), LLM tiers
   (`src/llm/models.ts`), the untrusted-data envelope, hooks (`hooks/`), the runner and bash-denial
   policy, and the gates a card's route requires. Only skill and knowledge markdown and agent prompt
   bodies can be proposed.
5. **One-step rollback.** Every adoption is one commit in this repo, behind review like any PR, so
   rollback is one revert. No adoption writes into a skill or prompt outside git.

A future loop is acceptable only with: a held-out site set independent of the runs that proposed
the edit, a paired baseline/candidate run, a judge independent of the subject model, per-gate
results, and a written rollback path naming the flag.

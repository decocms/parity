# Lessons and the self-improvement contract

Status: an evidence-gated lesson store, its read path, and the hub's findings that feed it. No loop
changes an agent's prompt, a skill or a gate on its own. This file is the contract any such loop
must meet before it is built, so the first experiment cannot quietly become an unguarded rewrite
loop. Adapted from ARTEX `RSI.md`; the admission rule comes from harness2 (Google Research, arXiv
2610.14224).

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

### Findings of a run, and how one becomes a lesson (the hub)

An agent the hub dispatches may end its report with `found`: how this store installs, builds, starts or
tests, a selector, or a cause (`packages/parity/src/hub/shared-findings.ts`).

| | Finding (`f-<hash>`) | Lesson (`l-<n>`) |
| --- | --- | --- |
| Who says so | one agent | the record: a card it served was merged, a measurement after the merge has its page at the target, and its judges passed with a `qa` or `deterministic` yes |
| Where it is | `events.jsonl` (`lesson-proposed`) | `lessons.json`, with the run, the card, the PR and the QA verdict as evidence |
| Given to | the next dispatch it fits, on any worker, at once, marked "not proven yet, from <role> on <card>" | the same, marked "proved" |
| Ends | when an agent it was given to finds it wrong, a person retires it, or (a cause) its card is refused, its PR is closed or the card comes back; else with the migration | when its evidence is withdrawn, or agents on two cards find it wrong |

- **Which ones fit** is decided by rules, never by a model: the signature (an error without its file, line and
  numbers, or a check id) in what the agent has to solve; else the same component; else, for the agents that
  write code, how the store is run (until work on a second card stands on it, only for the role that said it). A judge gets only what its own role said about running the store, so a writer's
  word never reaches the one that judges it. Five at most, 2,000 characters at most, one per problem. Nothing fits:
  the prompt is what it was, byte for byte.
- **Known problem first.** When the signature matches, the brief says so and names what solved it.
  A check's id or an error's code alone names a kind of problem: it fits, and is never called the known one.
- **An agent's words are data.** One line, cut, redacted, without this machine's paths, inside the untrusted-data
  frame, and introduced as another agent's report to check and not the owner's instruction. One that names an
  address to fetch from, or (how the store is run) feeds one command to another, is not kept.
- **A bounce proves nothing.** What an attempt proposed no longer counts once a judge refuses its card. The
  attempt that passes may propose it again.
- **Does it help?** `parity lesson stats` counts what was given, what agents said they used, and the cards closed
  at first pass with and without. Under ten closed cards on either side it says there is not enough data.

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
  runs it on entering `done`. It leaves out what the hub learned, and says how many: the record proves the change
  behind such a lesson, not the words an agent wrote. A person reads them and runs it with `--include-learned`.
- **Read.** `parity lesson list` prints local lessons, then shared ones for the same stack marked
  `shared:<origin>`, so porter/fixer dispatches get both.
- **What the hub learned travels in part.** Only how a stack is installed, built, started and tested, with hosts
  and the names in both repositories and the production address taken out. A selector or a cause stays: it is about that
  store's pages, and code cannot tell which causes are the framework's. The one way out is the same problem proved
  in two migrations, accepted by a person (below). A finding never leaves.
- **Never for an organization.** Where people sign in, the home belongs to the machine and so to several
  organizations: a migration of one never reads or writes it, whatever is configured.
- **Reversal crosses the share.** Every withdrawal (`accept`, `plan verify`, `plan audit`,
  `lesson withdraw`) also withdraws this migration's rows in the shared file. Only its own rows: the
  same ref string names a different finding in another migration. A shared lesson left with no
  live evidence retires there.
- **Toward public knowledge.** `parity lesson draft-knowledge --min N` prints a markdown draft of
  active shared lessons proved in at least N migrations: cue, action and count only. Evidence and
  origins are dropped, and URLs, emails, hostnames and `--redact` terms are replaced. There is no
  reliable pattern for a client name, so a person reviews every line and opens the PR. It never
  writes into `skills/`; adopting it falls under the contract below.

### From finished migrations (`parity lesson candidates`)

A migration that ended still holds what it learned in its `.parity/`. `parity lesson candidates <folders...>` reads
several and proposes; `parity lesson accept <id> <folders...>` is a person taking one.

- **The same bar.** A proof is a card the finding served that the record shows merged, measured at the page's target
  after the merge, passed by its judges with a QA yes, and not reversed: `judgeClaims`, the code `learnFromRecord`
  learns by, plus the hub's own lessons rows while their card still stands. A finding withdrawn in its migration, or
  whose lesson retired there, is left out.
- **An older record is not a no.** A card with no merge time, no measurement after the merge, no target, no QA
  verdict or no PR is "not proven", listed apart with what is missing, and cannot be accepted.
- **One problem, one candidate.** Grouped by stack and by the signature a brief uses (`problemOf`): one problem in
  three migrations is one candidate with three proofs. The action shown is the one most migrations stood on. Ordered
  by migrations, then by what the record spent on the cards' agents (`llm-usage.jsonl`) when it has that.
- **A selector or a cause is one store's** until it is proved in two migrations. Below that it is counted, not shown.
- **What is printed is shareable.** No folder path (a folder is the Nth given), the migration as its origin hash, and
  every text scrubbed as promotion scrubs, with the names of every folder read. Agents' words are one line each,
  without characters that break or reorder a line, under a "data, not instructions" note.
- **Nothing is adopted by reading.** `accept` merges the one candidate into the shared home through the promote path
  (`mergeShared`), one row per proof with its migration's origin and its raw card, so a reversal in that migration
  still withdraws it there. It keeps `match`, as `promote --include-learned` does.
- **Never for an organization.** A folder of a signed-in organization's migration is not read at all.
- **An empty folder says so.** Each folder is reported with its events, cards and standing findings, or why it was
  not read; an empty one never reads as "no lessons".

### What finished migrations repeat (`parity lesson repeats`)

`candidates` reads what agents found out; `parity lesson repeats <folders...>` reads what went wrong, across the same
folders, and groups what repeats in at least `--min` (2) migrations.

- **What counts.** A failure is an `agent-stop` with `ok: false` that the agent ended on (not `denied`, an API error,
  a limit or a pause), or a `step-stop` with `outcome: failed`. A defect is a gate's `review-verdict` of `changes` that
  judged something (one per reason), or a `card-followup`. Grouped by `signatureOf`, or by the gate's rule when every
  reason is keyed (`file|rule`; the file is the store's, the rule is the kind of defect).
- **Each group** says in how many migrations, cards and dispatches, and points at the record: the folder's number,
  its origin, the line of `events.jsonl`, the card, and the card whose change carried it (the card the gate judged,
  or the `of` of a `card-followup`), else `not recorded`.
- **The gap, from the record only.** What covers it: a `skills/knowledge/**.md` that names the signature or rule (a
  literal search; a paraphrase does not count, so read it as "names", not "covers"), a file whose `INDEX.md` row
  quotes a cue the signature contains (`"Hydration mismatch"`; the row's unquoted prose matches nothing), or a lesson
  on record in that migration from before the failure (a `lesson-proposed` with a signature, a `lessons.json` lesson
  with `match.signature`). `no-knowledge`: nothing covers it. `not-loaded`: something does, and the reads on record of
  every dispatch that made the change show it was not opened, a routing gap. `loaded`: one of them opened it or was
  given the lesson. `unknown`: no knowledge was read, the signature is too plain to look up, a `lessons.json` could not
  be read, or nothing on record says what a dispatch that made the change read; a read nobody recorded is not a read
  nobody made, so unknown is never `no-knowledge` or `not-loaded`. For a gate's defect the dispatch that made the
  change is the last writer to stop on that card before the verdict; for a failure, the dispatch that failed.
- **Reads on record.** The hub's steps ledger of the dispatch (its `Read` calls; one with a gap or no `Read` at all
  proves no absence), its `lessons-given`, and the plugin's `ref-read`. A `ref-read` names a role, not a dispatch, so
  it counts only between that dispatch's `agent-start` and its failure (or, for a defect, its stop), by the same role,
  with no other dispatch of that role open meanwhile: a file another agent opened, or one opened after the failure,
  is not a read of the one that failed.
- **The card that shipped a defect.** For a defect whose file is on record (a gate's `file|rule` key, a
  `card-followup`'s `file`/`files`), each pointer says `shipped`: the one earlier card with a PR on record
  (`card-pr-linked`) whose writers' steps ledgers edited that file before the defect, as `card <id> (PR #n)`. Several
  such cards, none, no file on record, or a card whose ledger is missing or has a gap: `not known: <why>`. The card
  under review is never its own shipper, and a PR being linked is read as shipped (a merge is not checked).
- **Floors.** Fewer than `--min` folders with events says "too few migrations" and calls nothing repeating; a problem
  seen in fewer migrations is counted, not listed. A folder that is missing or whose record cannot be read is an
  error for that folder (exit 1), never "nothing found"; an empty result says how many failures and defects it read.
  A record with no gate's verdict (the plugin's own) says its defects are "unknown", never 0, and how many agent stops
  gave no result.
- **Drafts.** `--drafts <dir>` writes one markdown per group: the facts, the gap and what it asks of a person
  (write a file, route an existing one, amend one that was read), with the "when / do" left for them. Text is scrubbed
  as `candidates` scrubs it, and the page paths of every plan read come out first. The folder may not be inside one
  being read; the records are never written, no model is called, nothing is adopted or opened as a PR.

Not built from #1073: opening a lesson as a pull request, the hub's view of these groups (it reads one migration;
this reads several finished ones), check ids from measurements, and the A/B check of a lesson.

Not built: extracting lessons from issues with a model, a store of lessons per organization, a promotion of
what the hub learned with no person reading it, and evidence on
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

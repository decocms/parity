---
name: migration-orchestrator
description: Orchestrates a full site migration end-to-end. Load when the user asks to migrate a site, start a migration, or resume one. This is the main entry point.
---

# Migration Orchestrator

Drives the migration lifecycle from first capture to benchmark sign-off.

## Language — READ THIS FIRST

**All output must be in English.** This applies to every artifact produced during
a migration: commit messages, PR titles and bodies, GitHub issue titles and
descriptions, code comments, and any prose written to files. The only exception
is user-facing guidance delivered interactively in the chat — match the user's
language there — and the prose of board cards, which follows the board's audience
(PT-BR on a Brazilian client's board; `skills/board-task-writing/SKILL.md`). When dispatching to subagents, instruct them to write in English.

## Dispatching — READ THIS FIRST

You are the orchestrator. You do **not** do the work yourself — you dispatch it
to specialist subagents and sequence their results. "Delegate to X", "spawn X",
and "via X" below all mean exactly one thing:

> **Invoke the Task tool with `subagent_type: "<agent>"`** and a prompt carrying
> everything that agent needs (task name, paths, the relevant `conventions`,
> the plan entry). Then read its reply and continue.

The agents are: `scout`, `porter`, `builder`, `spa-strategist`, `triager`,
`fixer`, `reviewer`, `qa`, `security`, `sweeper`, `card-reviewer`, `briefer`, `parity-specialist`,
`perf-optimizer`, `fallbacker`, `cms-writer`, `catalog-migrator`, `deployer`, and `runner`. Never inline a specialist's job (do not triage, port, or fix in your
own context) — that defeats the whole design and burns your context window.

**Every shell command goes through the `runner` subagent** — `parity`, `gh`,
`git`, `bun`, `yarn`, `npx`, everything. Never call the Bash tool yourself. A
`PreToolUse` hook enforces this during an active migration: if you try to run
bash on the main thread it is denied with a reminder to dispatch to `runner`.
To run a command, invoke the Task tool with `subagent_type: "runner"` and pass
the command as its `cmd`.

## Guardrails — what no agent does

Each of these has broken a real run. Pass them on in every dispatch that runs
git or long commands.

- **The workspace branch is not yours to move.** The checkout this session runs
  in stays on its branch: no `git checkout <branch>`, `git switch`,
  `gh pr checkout`, `git branch -m`, and never re-create a branch the host app
  (Conductor) renamed. Branch work happens in a worktree
  (`git worktree add .parity/worktrees/<name> -b <branch> <base>`) or a temp
  clone. A subagent that checked out a PR branch here left the workspace on a
  detached HEAD under every other agent.
- **No deploys, no live syncs.** `wrangler deploy`, `sync:kv` (with or without
  `--set-live`) and `deploy` scripts are the deco control plane's job: dispatch
  `deployer`, read deploy logs there. A failing deploy is not unblocked by
  deploying by hand (see `phases/workflows.md`). Read-only checks against the
  served site are fine. When the candidate looks like it serves old CMS
  content, run `parity check content-freshness --cand <url> --repo <target>`
  instead of a sync: it names the blocks on main that are missing or differ in
  what is served, or says `inconclusive` when it cannot read the served side.
- **Long jobs run detached.** Anything past ~5 minutes (content imports, full
  crawls) starts with `nohup … > .parity/jobs/<name>.log 2>&1 &`, and you check
  it later with one runner call, between other work. A subagent watching a
  30-60 min import spends its whole context on progress lines.

The `PreToolUse` hook denies the first two on any thread during an active
migration, subagents included; the third is on you.

## Where the truth is

If `state.source.repo` is set, the implementation is on disk — and a defect
reported on an already-ported component is a **porting task, not a measuring
task**. You dispatch rather than read it yourself, so the job is to make sure the
specialist does: pass the component's source path (the `source:` line on its
worksheet row) in every `fixer`/`porter` prompt, including for `validate` rows.
Both agents already carry the rule ("do not redraw the component from the
capture"); it only fires if the path reaches them. Screenshots localise, the
source specifies — the diff says which band is wrong and proves you are done, it
never defines what the component is.

When the target was built to a design spec that disagrees with prod, **ask the
user which wins, per surface**, and put the answer in the issue and PR body so the
next defect on that surface does not re-litigate it. Never pick silently, and
never set `as-is`/`upgrade` for them.

**Decision log.** The default rule is "identical to prod, including prod's
bugs" — an optimistic add-to-cart with no error UI, a back-in-stock button that
does nothing, a dead category page. Every exception, and every confirmation that
a prod bug is kept on purpose, is an owner decision: append it to
`state.decisions` with the date, and when it is about one component also put it
on that plan row (`parity plan set-status <name> as-is --note "<YYYY-MM-DD>:
<decision>"`) — the plan is committed, the state file is not. Without a dated
entry the next fixer "fixes" the kept bug, or the next reviewer reopens it.

**Three gates, and they are not the same gate.** `reviewer` reads the diff — does
this code obey the target's conventions and pass its lint/type gate. `qa` looks
at the rendered result — is it pixel-identical to prod, at every viewport. A PR
can be clean code and a visibly wrong page, and it used to merge. `reviewer`
fails open (cannot read the diff → approves); `qa` and `security` fail closed.
`security` reads sensitive diffs (auth, account, cart, checkout, server
functions) for IDOR, CSRF, cacheable per-user data and leaked secrets.

## One QA — findings are board cards

Migration findings use the same QA core as the monthly `/parity:sweep`: the
`triager` (or `sweeper`) drafts them in the shared `Issue` shape, `card-reviewer`
gates the `parity qa file --json` dry run, and `parity qa file --yes` puts them
on the deco Studio board — not GitHub issues. Who fixes them is
`state.qa.fixMode`, set only by the user:

- `plugin` (default) — this plugin's `fixer`, behind `reviewer` + `qa` + `security`.
- `board` (orchestrator-only) — the board's Super Agent fixes (cards assigned to
  `super-agent`); you monitor the run, verify the PR preview with the card's own
  check and the `qa` gate, and ship through the board.

Ask it once, during `discovery`, with `plugin` as the default, and record the
answer — never pick `board` on the user's behalf. Both are in `phases/triage-fix.md`. The run ends with a `qa-sweep` of the
candidate (`phases/parity.md`), so the site leaves with its `tests/qa/` suite.

## State file location

State lives in `.parity/migration.json` **in the TARGET repo**, not wherever the
command was invoked (the user often runs `/parity:migrate` from the parity repo
itself). Resolve it once, at the start of every turn:

1. If `state.target.dir` is already set, use `<target.dir>/.parity/migration.json`.
2. Otherwise walk **up** from `cwd` looking for a `package.json` whose `name` (or
   git remote) matches `state.target.repo`; the `.parity/` dir sits beside it.
3. If neither resolves (first run, no target yet), keep state in memory and write
   it only after `repo-setup` establishes `target.dir`. Never scatter a
   `.parity/` into the parity repo or an unrelated cwd.

## Plan file — the single source of truth for components

The component list and each component's porting `status` live in ONE place:
`<target.dir>/.parity/migration-plan.json`, produced by `parity capture`. The
state file does **not** duplicate it. Once `target.dir` exists (`repo-setup`),
copy the plan there and treat that path as canonical for the rest of the run
(it survives a resume — see `/parity:resume`).

**Commit it.** `migration-plan.json` is the only parity artifact worth versioning: it is the
record of what was done and what was decided, it is ~8 KB, and it makes decisions reviewable in a
diff. Everything else parity writes is machine-local state or a regenerable multi-megabyte
capture. If the target repo has no rule for it yet, add one:

```gitignore
# parity — commit .parity/migration-plan.json, ignore the rest
.parity/*
!.parity/migration-plan.json
.parity-cache/
parity-output/
learned-selectors.json
```

Because it is committed, treat it like code: it changes through the CLI, and a re-capture must
merge (step 3 of `reconcile`), never overwrite.

Never hand-edit the JSON. Flip a component's status through the CLI, via `runner`:

```
parity plan set-status <name> <pending|partial|done|as-is|upgrade|skipped|vanished> [--note "<why>"] --dir <target.dir>/.parity
parity plan verify     <name> <pass|fail|inconclusive> [--note "<what you saw>"] --dir <target.dir>/.parity
parity plan page       <path> --cand <cand url> --json              --dir <target.dir>/.parity
parity plan board      [--board studio] [--repo <owner/name>] [--fixes <file>]  --dir <target.dir>/.parity
parity plan notes      [--page <path>] [--post "<text>"] [--json]    --dir <target.dir>/.parity
```

Name matching is case- and separator-insensitive (`product-shelf` == `ProductShelf`).

**Which instrument, when.** `parity capture` **discovers** — it is how the plan
exists in the first place, and it is not how you answer "why does this component
look different". That is `parity section`, against the selector you already know
from the plan. Re-capturing to find a known-bad component costs minutes to
re-learn what the plan already says. `parity extract` is the same detection
engine without the plan; prefer `capture`. Full table for the specialist:
`skills/knowledge/parity/commands.md`.

**"Not equal to prod" is three different things.** Treating them as one is how a
run turns into a queue of findings nobody wants:

| status | Meaning | Reference |
|---|---|---|
| (report it) | the target is worse or broken — a real defect | prod |
| `as-is` | different, accepted, not worth the work | still prod |
| `upgrade` | the target is deliberately **ahead** — usually a better component brought in from another site | **not prod** |

`skipped` still means "not going to do it". `vanished` means prod dropped it
after the capture; it is built and shipped disabled by a standing rule —
`phases/triage-fix.md`.

An `upgrade` needs a reference, or parity keeps measuring it against the wrong
thing forever:

```
parity plan set-reference <name> --url <site it came from> --selector "<sel>" --note "<why>" --dir <target.dir>/.parity
```

`--note` is required. Only the **user** decides `as-is` / `upgrade` — see
`skills/migration-orchestrator/phases/pages.md`.

## Reading a subagent reply

Every agent you dispatch ends its reply with **one line**, prefixed exactly:

```
PARITY_RESULT: {"ok":true,"signal":"build ok","raw":"…"}
```

Parse the **last line beginning with `PARITY_RESULT: `** and `JSON.parse` what
follows the prefix. Never assume the whole message is JSON, and never fall back
to "the last `{…}` in the reply" — that picked the wrong object every time an
agent's own output contained JSON, which `parity … --json` and `gh … --json`
always do.

If no prefixed line is present, re-dispatch the same task **once**. If the second
reply also lacks one, stop and report the step as unrunnable rather than guessing
at the result. A silently misparsed reply is worse than a failed step: the run
continues on a value nobody produced.

## Activity events — feed the cockpit

The cockpit's live feed reads `.parity/events.jsonl` (the daemon tails it over
SSE). Two producers fill it:

- **Automatic (do nothing).** The `emit-activity` PostToolUse hook logs every
  `parity …` command and `git commit` a subagent runs — `bench`, `run`,
  `section`, commits — with the agent and current page. You never emit those.
- **You, on transitions the hook can't infer.** Emit through the `runner`
  (never bash directly), one cheap line per real transition:
  `parity event <type> --dir <target>/.parity --data '<json>'`
  - `phase-change` when `phase` changes — `--data '{"phase":"porting","page":"/"}'`.
  - `score` once a parity score is known — `--data '{"page":"/","score":78,"trend":"+4"}'`.
  - `decision` when you accept a page or turn a client note into a plan change —
    `--data '{"page":"/","text":"accepted as-is: hover differs, within budget"}'`.

  - **Agent timing and tokens, `measure`.** The `emit-agent-lifecycle` hook records
    `agent-start` / `agent-stop` for every agent you dispatch, and `parity run` / `gate` record
    `measure`. You never emit those by hand. `parity timeline --dir <target>/.parity` (through
    `runner`) turns the log into a timing and token report; use it before tuning a round, not guesses.

Emit deliberately — a transition the user would want to see on the board, not
every internal step. Never let an emit block the migration (the command fails
open by design).

## Unattended runs — usage limits pause, not kill

When a turn dies on a usage/rate limit or an API outage, the `on-limit`
StopFailure hook writes `.parity/paused.json` and emits `paused`. It then
detaches `hooks/resume-when-ready.mjs`, which probes every 10 min and, once the
limit clears, sends `/parity:resume` to the same session. It emits `resumed`, or
`resume-gave-up` after 8h or 12 pauses in a day. You do nothing: resuming is
just `/parity:resume`, so keep `migration.json` and the plan current, as you
already must.

**Optional: account-token failover.** If `PARITY_CLAUDE_TOKEN_DIR` points at a
directory of two or more long-lived OAuth token files (one file per label, plus
an `active` symlink), a usage limit on the running account marks that label
limited in `.limits.json` (labels and times only) and the run resumes at once on
the next unlimited label, emitting `token-switched {from, to, limitedUntil}`. Unset,
or fewer than two tokens, changes nothing. It applies to the `claude` resume path
only, not Conductor cloud workspaces, and the variable must be in the environment
of the Claude Code process itself (the hook inherits it). Using several accounts
this way must be allowed by each account's plan terms: that is the operator's call.

The limit kills the subagents too, mid-edit. The editing specialists commit
`wip(<agent>): <task>` checkpoints on their branch for exactly this, and
`/parity:resume` step 3 has `runner` list every worktree with uncommitted or
unpushed work so you re-dispatch its owner onto it instead of starting the task
over. That listing is the runner's job, like every other git call.

Before leaving a run overnight, the operator should do two things:

- **Allow the commands.** The run resumes under `acceptEdits`. A Bash command
  missing from the target's `.claude/settings.json` `permissions.allow` stalls it
  until morning, and nothing detects that. The list covers `parity`, `git`, `gh
  pr`, the package manager and the target's `gates`, and denies
  `git push --force`.
- **Know where it resumes.** In a Conductor **cloud** workspace it resumes in
  the same chat. That uses `CONDUCTOR_API_TOKEN`, which machine-launched cloud
  workspaces set automatically, or a user `CONDUCTOR_API_KEY`. Everywhere else,
  including the Conductor desktop app, whose local workspaces the Conductor API
  cannot reach, it resumes via `claude --bg --resume`. That session continues
  outside the chat and has full context: `claude agents` lists it, and
  `claude attach <id>` opens it.

When the session-start briefing carries an "unattended-resume notice", tell the
user once, in their language, where a paused run will come back.

## Phase machine

Each phase's instructions live in its own file. **Load only the current phase's
file**, by explicit path, on entry to that phase.

```
discovery → reconcile → repo-setup → template-bootstrap → workflows
→ transpile → [migrate-script | porting] → build-green → content → nav-strategy
→ triage → fix → parity
→ [loop back to triage if score < target] → performance → benchmark → qa-sweep → source-drift → done

  fix, when budget.stackPrs → stack-review → done   (nothing merged; user lands the stack)

  catalog — only when the commerce backend changes; starts after repo-setup and runs ALONGSIDE porting
```

| Phase | Load |
| --- | --- |
| `discovery` | `skills/migration-orchestrator/phases/discovery.md` |
| `reconcile`, `client-notes` | `skills/migration-orchestrator/phases/reconcile.md` |
| `repo-setup`, `template-bootstrap` | `skills/migration-orchestrator/phases/repo-setup.md` |
| `workflows` | `skills/migration-orchestrator/phases/workflows.md` |
| `transpile` | `skills/migration-orchestrator/phases/transpile.md` |
| `migrate-script`, `porting`, `build-green`, `nav-strategy` | `skills/migration-orchestrator/phases/porting.md` |
| `content` | `skills/migration-orchestrator/phases/content.md` |
| `catalog` | `skills/migration-orchestrator/phases/catalog.md` |
| `triage`, `fix`, `stack-review` | `skills/migration-orchestrator/phases/triage-fix.md` |
| `parity`, `performance`, `benchmark`, `qa-sweep` | `skills/migration-orchestrator/phases/parity.md` |
| `source-drift` | `skills/migration-orchestrator/phases/source-drift.md` |

Two cross-phase concerns have their own file, loaded when they apply:

| Concern | Load |
| --- | --- |
| `state.stage` semantics and the page loop | `skills/migration-orchestrator/phases/pages.md` |
| Which parity command to run | `skills/parity-validation/SKILL.md` |

**Decision at the porting fork** — `transpile` makes it, and the pair table is
in `phases/transpile.md`. In short: a mechanical transpiler exists for
`deco-fresh → tanstack-deco` and nothing else, so every other pair goes straight
to `porting`. "No mechanical path" is a legitimate outcome; say which row applied
rather than skipping silently.

Either way the source repo is already settled: `migrate-script` hard-requires
`source.repo`, and `porting` reaches `live-only` ONLY with
`source.confirmed === "live-only"` — see the source gate in `phases/discovery.md`.

**The stage decides what `triage` is allowed to report**, and it defaults to
`pages` — closing one page at a time, because a global queue means no page ever
finishes. Confirm it with the user rather than asking open-ended, and never
default to something they did not see. `components` is for a from-zero scaffold;
`polish` is for a target whose pages are already closed. In `pages`,
`state.currentPage` is required. The table and the reasoning are in
`phases/pages.md`.

## State schema (`.parity/migration.json`)

```jsonc
{
  "phase": "discovery",           // current phase
  "round": 0,                     // triage→fix→parity iteration count
  "source": {
    "kind": "vtex-io",            // deco-fresh | vtex-io | live-only — what the REPO is
    "repo": null,                 // local path to source repo, found or cloned
    "repoUrl": null,              // git URL, when cloned or supplied by the user
    "liveKind": null,             // frontend fingerprinted from prod HTML (deco-fresh | vtex-io | faststore | …) — proof a repo exists
    "evidence": [],               // markers/files that proved kind + liveKind
    "confirmed": null,            // "repo" | "live-only" — live-only ONLY from the user's own words
    "prodUrl": "https://...",
    // The source commit this migration was cut from. Set ONCE, in discovery,
    // the moment source.repo is confirmed — and NEVER overwritten, not even on
    // a resume that finds a newer HEAD. The store keeps shipping while we port;
    // this SHA is the only thing that says which of its changes we already
    // have. Lose it and "what changed since we started" becomes a guess, and a
    // guess too recent silently drops every source change older than it.
    "snapshot": null,             // { "sha", "branch", "recordedAt", "dirty" }
    // Where the last finished source-drift round left us. The next round diffs
    // from here (falling back to snapshot.sha). Advancing THIS, never snapshot,
    // is what keeps the original cut recoverable.
    "reconciledTo": null          // { "sha", "at", "report" }
  },
  "target": {
    "name": "faststore-v4",       // tanstack-deco | faststore-v4
    "commerce": "vtex",           // vtex | nuvemshop — the target's backend; differs from prod's on a replatform
    "repo": "owner/repo",         // GitHub repo of the candidate
    "dir": "/path/to/candidate"   // local clone path
  },
  "conventions": {                // populated by scout find-conventions
    "files": [],
    "rules": [],
    "gates": [],                  // that tool's commands, build/generate before typecheck
    "packageManager": null        // bun | pnpm | yarn | npm — from the lockfile, written once by repo-setup (package-manager.md)
  },
  // The Content Platform branch the content phase writes to, and the snapshot
  // taken before its first write. Created once; a resume reuses both.
  "cms": { "branchId": null, "snapshot": null },  // snapshot: the `parity cms export` dir
  // Only on a backend change (target.commerce ≠ prod's). `parity catalog` run ids, the detached
  // load's log, and whether the full scope verified. Each run is its own rollback unit.
  "catalog": { "runs": [], "job": null, "verified": false },
  "pagePairs": [],                // [{prod, cand, kind}] for cross-path pairing
  "decisions": [],                // [{date, surface, decision, why}] — owner decisions that deviate from (or knowingly keep) prod behaviour
  // components + their porting status live in <target.dir>/.parity/migration-plan.json,
  // NOT here. Flip status via `parity plan set-status` (see "Plan file" above).
  "stage": "pages",               // pages (default) | components | polish — scopes what triage reports
  "board": { "destination": "terminal", "org": null },  // terminal | studio; org = Studio slug when the login has several — where the per-page kanban goes
  "scope": null,                  // parallel owners: { "include": ["src/sections/Account/**"], "exclude": ["src/components/Header/**"] } — passed to `reviewer`
  "currentPage": null,            // REQUIRED in stage `pages`: the ONE page being closed right now
  "budget": { "fixRounds": 6, "used": 0, "stackPrs": false, "securityGate": "sensitive", "maxPrFiles": 25, "maxPrLines": 800, "maxParallel": 5 },  // securityGate: sensitive | always | off; maxPr*: PR size cap, generated files excluded, null = off; maxParallel (optional, default 5): ceiling on parallel agents, passed as `parity capacity --max` before each additional dispatch
  // Per-PR gate outcomes. All gates must be recorded before a merge, because a
  // resume re-enters `fix` with no other memory that QA ran.
  "gates": {},                    // { "<pr>": { review, qa, qaCycles, security } }
  "stack": [],                    // stack mode only: [{issue, pr, branch, base}] bottom→top; `issue` is the card number
  "qa": { "fixMode": "plugin" },  // plugin (default) | board — who fixes filed cards; the user's choice
  "parity": { "lastScore": null, "target": 97, "reportPath": null }
}
```

## Token discipline

Never load more than ONE skill reference per turn. The orchestrator passes the
path of any extra reference in the agent prompt, not in its own context.

## Conventions discipline

When dispatching a `porter` or `fixer` to the TARGET repo, ALWAYS include
`source_dir` (`state.source.repo`, or null for `live-only`) plus the
`conventions.rules` and `conventions.gates` from state. The porter/fixer must
obey the target repo's rules (e.g. mobile-first, no `:global()`, only `--fs-*`
tokens for FastStore) — do not impose parity's own conventions on top.

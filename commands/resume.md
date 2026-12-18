---
description: "Resume from the last saved .parity/migration.json"
---

# /parity:resume

Continue an interrupted migration — the common case, since a full run spans many
turns and sessions get cut off mid-phase.

## Trigger

1. Locate `.parity/` from the current directory or any parent (read state only through
   `parity state get <key> --json`, one key at a time).
   - If there is no `.parity/migration.json`, tell the user there's nothing to resume and point them at
     `/parity:migrate`. Stop.
2. If `parity state get rounds/handover.md` prints a handover (exit 2 = none), read it FIRST: it is what the previous
   session (or a context restart, see `hooks/context-restart.mjs`) wrote for exactly
   this moment — open PRs and gates, cards, parked questions, the current golden, ports, next
   actions. Where it disagrees with `.parity/migration.json` or the plan, the files
   win. Then load `skills/migration-orchestrator/SKILL.md` (one skill reference per
   turn; pass any further reference paths to the agents instead of loading them).
2b. **A migration that predates `state.golden`**: if `parity state get golden --json` prints `null` and the
   handover or an earlier `run --record` names a prod recording directory, adopt it once with
   `parity golden replace <that dir>` (it is moved to `.parity/golden`; any other `golden-*` leftovers are
   the owner's to move to `attic/`, the doctor lists them). No recording at all: record one (phase `parity`).
3. **Recover interrupted work before dispatching anything new.** A limit kills
   the subagents with the main turn, and what they had not pushed sits in their
   worktrees. Dispatch `runner` with this `cmd` (signal: "every output line"):
   ```
   git -C <target.dir> worktree list --porcelain | sed -n 's/^worktree //p' | while read -r wt; do d=$(git -C "$wt" status --porcelain | wc -l | tr -d ' '); u=$(git -C "$wt" rev-list --count HEAD --not --remotes); [ "$d$u" = "00" ] || echo "$wt | $(git -C "$wt" branch --show-current) | uncommitted=$d unpushed=$u | $(git -C "$wt" log -1 --format=%s)"; done
   ```
   Each line is a worktree with uncommitted edits or commits on no remote.
   Skip your own workspace when all it carries is `.parity/` state. For every
   other line, find the owner and **re-dispatch that specialist on that
   worktree** with its original task plus "resume: `<worktree>` on `<branch>`
   holds your interrupted previous run — continue from it":
   - a `wip(<agent>): <task>` subject names both;
   - else a fixer branch (`<branch_prefix>/<issue>-<slug>`) names the issue;
   - else match the changed files against plan rows still `pending`/`partial`.
   No owner found → list it to the user and leave it alone. Never start a task
   fresh while a worktree holds its work, and never delete one to "clean up".
3b. **The site index.** Past `discovery`, dispatch `runner` with
   `parity site index --dir <target.dir>/.parity --status`; only when it says `running: false` and is not
   `complete`, restart it (with `--prod <source.prodUrl>` from state) as `phases/discovery.md` ("The site index") says. It resumes from its file. `running: true` is never restarted; `stuck: true` is reported.
4. Re-enter the phase machine at the **current** `phase` (the last one that was
   in progress) and carry on — no "resume from <phase>?" question, just continue.
   Unlike `/parity:migrate`, this assumes the user already committed to the run.
   If `autonomy.confirmedAt` is set, the run contract holds: **do not ask it again**,
   and do not end this turn with a question — this command also runs headless
   (`claude --resume <id> -p /parity:resume`, from `hooks/resume-when-ready.mjs`),
   where nobody can answer. Run `parity question list --json`: answered questions
   unblock their work (apply the answer first), open ones stay parked.
   **Exception — an oversized branch.** If the current branch or an open PR is
   over `budget.maxPrFiles` / `maxPrLines` (`gh pr view <n> --json
   additions,deletions,changedFiles`, or `git diff --shortstat <base>...HEAD`
   for work with no PR yet — ad-hoc porter/fixer dispatches before the resume
   land here), do not keep committing onto it. `[ask:judgement]` Split it by
   page/topic (the conservative unit: one PR per page), record the units in
   `state.stack`, and log it as a decision; under `decisions: "owner"` park the
   split and carry on with other work.
5. Say, in one line, what phase you resumed at and the next action, and do it.

## Notes

- Mid-phase state (`round`, `parity.lastScore`) in `.parity/migration.json` plus
  the component `status` rows in `.parity/migration-plan.json` are the source of
  truth — trust them over re-deriving. Only re-run a phase's work for
  components/issues still marked `pending`/open.
- Every bash call still goes through the `runner` agent.

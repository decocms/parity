# Phase: triage / fix / stack-review

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### triage
**Precondition:** `<target.dir>/.parity/migration-plan.json` must exist (the
`reconcile` gate). Without it the triager cannot know what is missing and will
only report lint-level findings.

Spawn `triager` with `stage` (see "Stage" above), the plan path, and
`source_root: <state.source.repo>` so every issue it files can point at the original
component instead of describing a visual diff. It surveys the migrated repo and returns issue
drafts. Create GitHub issues via `gh issue create --label parity-migrate` (skip
if title already exists — check with `gh issue list --label parity-migrate`).

When `stage: pages`, also pass `page` (`state.currentPage`) and that page's
component list from the worksheet. Anything outside the page goes to the
triager's `deferred` list — same mechanism the stage filter already uses. Do not
let a survey of one page file work for another; that is how the queue goes global
again.

Order the queue by the stage's goal: missing/partial components and unpublished
pages first, never polish while `stage !== "polish"`. If the triager returns
nothing for the stage, say so and ask whether to advance the stage rather than
inventing work. Advance to `fix`.

### fix
Two modes, chosen by `budget.stackPrs` (see "PR mode" below). Default is **merge
mode**. In both, the review gate is identical — only the base branch and the
merge step differ.

**Not every issue goes to `fixer`.** Two kinds have a specialist that already
knows the transform — dispatching the generalist at them means it re-derives from
scratch, usually worse:
- **"deferred section without LoadingFallback" / CLS from a blank render** →
  `fallbacker` (it measures the real rect in prod with `parity section` and sizes
  the skeleton to it). Pass `{section: {name, file, manifestKey}}`, `prodUrl`,
  `candUrl`, `parity_cli`.
- **A Lighthouse opportunity** (`render-blocking-resources`, `lcp-lazy-loaded`,
  `unused-javascript`, …) → `perf-optimizer` in the `performance` phase, not a
  `fixer` in this one. If such an issue is open here, defer it and say so.
Everything else is the `fixer`'s. The review + merge gates below are identical
whichever specialist produced the branch.

**Merge mode (`budget.stackPrs: false`, default).** Independent PRs off `main`,
merged one at a time. For each open `parity-migrate` issue (up to 5 per round):
1. Spawn `fixer` with the issue body and `base_branch: <target default branch>`
   → it creates a commit + PR off `main`.
2. Run `runner` with the build command to catch regressions.
3. **Review gate.** Spawn `reviewer` with the PR number + conventions. If
   `approved: false`, re-spawn the `fixer` with the `blockers` and repeat (max 2
   review cycles per issue, then escalate the issue to the user).
4. **Merge gate.** Only a reviewer-approved PR merges:
   - `gh pr merge <pr> --squash --auto` when auto-merge is enabled.
   - If branch protection blocks auto-merge, **pause and ask the user to merge**
     — do NOT continue to `parity` against an unmerged fix (the dev server would
     still be running the unpatched code).
5. After the merge, pull the target so the running dev server picks up the fix.

Increment `round`. Advance to `parity` only once this round's fixes are merged.

**Stack mode (`budget.stackPrs: true`).** Nothing is merged — each fix PR is
based on the PREVIOUS fix's branch, so the **top of the stack accumulates every
fix and its preview deploy shows all fixes together**. Process issues
**sequentially** (a stack is a chain; no parallel batch). Maintain
`state.stack = [{issue, pr, branch, base}]`.
1. `base` for the first issue = the target's default branch; for issue *k* = the
   `branch` returned by issue *k-1*'s fixer.
2. Spawn `fixer` with the issue body and `base_branch: <base>` → commit + PR
   **based on `<base>`** (the fixer passes `--base`). Append `{issue, pr, branch,
   base}` to `state.stack`.
3. Build check + **review gate** exactly as merge mode (reviewer sees only the
   incremental diff against `<base>` — the right unit to review).
4. **No merge gate.** Leave the PR open. Do NOT merge, do NOT delete branches.
5. Do NOT restore HEAD to `main` between issues — the next fixer branches off the
   previous fix branch to continue the chain.

After the last issue, go to **stack-review** (below) instead of `parity`. Never
interleave stack mode with the merge-gated `parity` loop — with nothing merged,
a re-score would measure unpatched code.

### stack-review  *(stack mode only)*
The top branch (`state.stack[last].branch`) is the cumulative candidate. Report
to the user:
- The ordered stack (issue → PR → branch), bottom to top.
- The **top PR's preview URL** — that deploy contains ALL the fixes together
  (Cloudflare Workers Builds / the platform's per-PR preview). This is the "one
  preview with everything" the stack exists for.
- How to land it: **merge bottom-up** (PR #1 into `main` first, then retarget/
  merge #2, …). Do NOT `--delete-branch` mid-stack — deleting a base branch
  closes its child PR. Delete branches only after the whole stack is merged.

Then stop and hand off — landing the stack is the user's call.

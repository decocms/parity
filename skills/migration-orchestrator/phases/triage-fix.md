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
3. **Review gate (code).** Spawn `reviewer` with the PR number + conventions. If
   `approved: false`, re-spawn the `fixer` with the `blockers` and repeat (max 2
   review cycles per issue, then escalate the issue to the user).
3b. **QA gate (pixels).** Invoke the Task tool with `subagent_type: "qa"`,
   passing `scope`, `name`, `prod_url`, `cand_url` (**the PR's preview deploy**),
   `selector`, `target_dir`, `plan_dir`, `pr` and `repo`. It posts the verdict
   and the diff images on the PR itself. Same loop as step 3: `approved: false`
   → re-spawn the `fixer` with its `findings`, max 2 cycles, then escalate.

   `cand_url` must be the PR's preview, never localhost: the dev server is on
   the base branch and would measure code the PR has not applied — the same
   reason step 4 refuses to advance on an unmerged fix.
3c. **Security gate.** Per `budget.securityGate` (`sensitive` default | `always` |
   `off`): run `gh pr diff <pr> --name-only` through `runner` and, when any path
   or its content touches a sensitive surface, invoke the Task tool with
   `subagent_type: "security"` (`pr_number`, `pr_url`, `target_dir`,
   `conventions`, `creds` if the user gave a test login). Sensitive means:
   auth/login/session/cookies, account/orders/addresses/wishlist, cart/checkout/
   payment, server functions / invoke / API routes, worker-entry or cache
   headers, env/secrets, proxies. `approved: false` → re-spawn the `fixer` with
   its `blockers`, max 2 cycles, then escalate. Not sensitive → record
   `security: "skipped"`; `off` → `"off"`.

   Why all three: `reviewer` reads the diff, `qa` looks at the page and
   `security` hunts what neither can see — another customer's data. `reviewer`
   reads the diff and `qa` looks at the page. Clean code
   that renders wrong passes the first and fails the second, and it is the
   failure a client notices. A `qa` verdict of `inconclusive` is NOT a pass —
   it means nothing was measured, and it blocks exactly like a rejection.

   **Record the gates in `state.gates[<pr>]`** as they resolve. Without it a
   compaction or a `/parity:resume` re-enters `fix` with no memory of whether
   QA ran, and "only a PR approved by BOTH gates merges" becomes a claim with no
   evidence — where the path of least resistance is to merge.

   **When a finding is `image-source`**, do not send a fixer at it. Both sides
   pulling images from different CDNs is one infrastructure decision, not a
   per-component defect, and dispatching it per component turns day one of a
   migration into an escalation storm — after which somebody stops running the
   gate, which is worse than not having it. Report it ONCE to the user as a
   migration-wide blocker, name the two hosts, and say plainly that pixel parity
   is unreachable until it is resolved. Anything the user then decides to accept
   is an `as-is` decision and theirs to make — including `parity accept`, which
   takes findings out of the score; never run it on your own.

   **When QA returns `vanished`** — prod matched the component zero times on a
   page that loaded, still zero after consent dismissal and a scroll — the
   component was live at capture and is gone from prod now (a campaign that
   ended). **Apply this rule without asking the user.** It is a standing
   decision the user made once, recorded in decocms/parity#466, which is why it
   needs no question per component. It is NOT `as-is` or `upgrade`: those still
   stay the user's call, row by row.

   **The evidence is the only trigger.** Do NOT apply this rule, and do NOT
   set `vanished`, unless `qa` itself returned `"verdict": "vanished"` with
   BOTH re-checks (`parity section` and `parity locate --label`) finding
   nothing on prod. Your own reading of a heatmap, a fixer's report, a
   screenshot or a hunch is not that evidence. If prod still renders the
   component, or either re-check finds it, it is not gone — the selector is
   wrong: treat it as `inconclusive` and keep the issue open. Applied without
   that proof, this rule ships a live component disabled and settles its row,
   which is exactly how a real gap disappears from view.

   With that verdict in hand, re-spawn the `fixer` on the same issue with
   these instructions:
   1. Port the component from the capture — the screenshots, copy and asset
      URLs saved for it, plus the issue body. Prod has nothing left to read.
      Take images from the component's `imageFiles[].path` (local copies made
      by `--download-component-assets` in reconcile), not the URLs, which the
      CDN may have purged. An entry with `error` or `skipped` has no local
      copy; a capture made without the flag has no `imageFiles` at all — then
      fall back to the URLs in `assets.images`.
   2. Make it CMS-editable section(s), and ship them **disabled**: saved as a
      reusable block that is not placed on the page, or placed behind a flag /
      matcher that is off. Editors turn it back on for the next campaign.
   3. Remove any starter or placeholder content occupying that slot.
   4. Write a **"How to re-enable"** section in the PR body: which block, where
      in the CMS, what to flip.

   Then, through `runner`:
   ```
   parity event decision --dir <plan_dir> --data '{"component":"<name>","rule":"vanished","capturedAt":"<capture date>","why":"<what prod shows now>","pr":<pr>}'
   parity plan set-status <name> vanished --note "<capture date>: <why it is gone>" --dir <plan_dir>
   ```
   `set-status … vanished` refuses to run without `--note`: a vanished row with
   no date reads as a forgotten gap later. The capture date is the plan's
   `timestamp`. Finally dispatch `qa` in page mode (no `selector`) to verify the
   page without the component: no regressions, and nothing compared against the
   vanished element. The merge gate is unchanged — that page-mode verdict is
   the `qa` gate for this PR.

   **When QA escalates**, say what happens to the round: the PR stays open, the
   issue keeps its label, it is named in the round summary as deferred, and the
   round advances with that issue excluded. An escalation with no stated exit
   stalls the phase.
4. **Merge gate.** Merge only when `state.gates[<pr>].review === "approved"`
   **and** `state.gates[<pr>].qa === "identical"` **and**
   `state.gates[<pr>].security` is `"approved"`, `"skipped"` or `"off"`:
   - `gh pr merge <pr> --squash --auto` when auto-merge is enabled.
   - If branch protection blocks auto-merge, **pause and ask the user to merge**
     — do NOT continue to `parity` against an unmerged fix (the dev server would
     still be running the unpatched code).
5. After the merge, pull the target so the running dev server picks up the fix.

**Round summary.** End every round by listing each PR with its files/lines
(`gh pr view <pr> --json changedFiles,additions,deletions`) and flagging any
over `budget.maxPrFiles` / `maxPrLines`. When the fixer returns `oversize`,
split by page/topic into a new branch (stacked on the previous one when
`stackPrs`) instead of growing the open PR. Each fix round is its own commit
range, mapped to one issue.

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
3. Build check + **the review gate** exactly as merge mode — the `reviewer` sees
   only the incremental diff against `<base>`, which is the right unit to review.
   Run the **security gate (3c)** per PR as well: it reads the diff, so it is
   attributable to the PR even in a stack.
   **The QA gate does not run per-PR here.** A stacked PR's preview contains its
   own fix plus every fix beneath it, so a `differs` there is not attributable to
   that PR, and with no merge gate the verdict would block nothing anyway. QA
   runs once, at `stack-review`, against the top branch.
4. **No merge gate.** Leave the PR open. Do NOT merge, do NOT delete branches.
5. The next fixer branches off the previous fix branch to continue the chain.
   Each fixer works in its own worktree, so the workspace's HEAD never moves
   and there is nothing to restore between issues.

After the last issue, go to **stack-review** (below) instead of `parity`. Never
interleave stack mode with the merge-gated `parity` loop — with nothing merged,
a re-score would measure unpatched code.

### stack-review  *(stack mode only)*
The top branch (`state.stack[last].branch`) is the cumulative candidate — so
this is where the QA gate belongs in stack mode. Dispatch `qa` against the top
PR's preview before reporting, and include its verdict below; a stack that is
about to be landed in one go deserves one pixel verdict on what will actually
ship. Report to the user:
- The ordered stack (issue → PR → branch), bottom to top, each with its
  files/lines and an over-cap flag.
- The **top PR's preview URL** — that deploy contains ALL the fixes together
  (the deco control plane's per-PR preview, posted by `deco-hosting[bot]`). This is the "one
  preview with everything" the stack exists for.
- How to land it: **merge bottom-up** (PR #1 into `main` first, then retarget/
  merge #2, …). Do NOT `--delete-branch` mid-stack — deleting a base branch
  closes its child PR. Delete branches only after the whole stack is merged.

Then stop and hand off — landing the stack is the user's call.

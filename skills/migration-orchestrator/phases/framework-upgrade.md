# Phase: framework-upgrade

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

## What this phase is for

Moves a deco TanStack site from `@decocms/blocks` 7 to 8. It runs **once**, in two
situations, and in both it replaces hand-porting with the script `decocms/blocks`
ships for exactly this:

| Situation | Where it runs |
|---|---|
| `state.kind === "framework-upgrade"` (a site already on deco TanStack v7, `source.framework {name:"deco-tanstack", from:7, to:8}`) | right after `repo-setup`, **instead of** `transpile` / `migrate-script` / `porting` |
| a Fresh / VTEX IO / Wake / Figma → `tanstack-deco` migration | after `build-green`, only when the target's `frameworkMajor` (from `parity migrate` / the target registry) is below 8. Until `decocms/blocks` ships a native v8 scaffold, this is how new migrations land on v8; once `frameworkMajor` is 8 the phase is a no-op: say so in one line and go on |

`state.framework = {from, to, scriptRef}` is its record. A resume that finds `scriptRef`
set and the `framework-upgrade` commit on the branch skips to the manual-step cards.

The v8 rules live in the blocks skill and `skills/target-tanstack-deco/SKILL.md`; this phase
sequences them. The script's output is **never edited by hand**: a wrong output is a card.

In the hub, the run loop does steps 1–6 in code (`packages/parity/src/hub/framework-upgrade.ts`), on the migration
branch rather than a `v8` worktree branch; step 7 is a card and a `decision`, and step 8 is `build-green`'s: after an
upgrade the run goes back to `build-green`, then on to `content`. Whether to upgrade is read from the
`@decocms/blocks` major the branch declares, not from the target's `frameworkMajor`; a major it cannot read is a
parked question.

## Intake fields

`upgrade.vtexInvoke` (`keep` | `v8`, default `v8`) and `upgrade.content` (`hosted` | `bundled`,
default `hosted`) are contract items (`phases/discovery.md`). A missing field takes its default
and the default is shown in the contract message.

## Steps (every shell command through `runner`; long ones detached, see the router)

1. **Branch.** In `target.dir`, from the frozen `main`: `git switch -c v8` inside a worktree
   (`git worktree add .parity/worktrees/v8 -b v8 <main>`), never by moving the workspace
   branch. The v7 `main` is not touched again by this migration. A resumed run reuses `v8`.
2. **Dependencies.** In the worktree: `bun add @decocms/blocks@^8.4` (never `^8`: `8.0.0` is an
   accidental v7 build), the v8 binding and `@decocms/compat-v7` at the same version, with the
   package manager of `conventions.packageManager`. **Keep the v7 `@decocms/apps-*`
   installed**: the script vendors the app loaders the content calls out of `node_modules`.
   The versions are the `tanstack-deco` target's pinned `DECO_V8_VERSIONS`
   (`packages/parity/src/migrate/targets/index.ts`, `@decocms/blocks ^8.4` and its siblings),
   never a `latest` resolved on the day. Then `parity deps --dir <worktree>`: exit 1 →
   apply its printed `bun add @tanstack/react-router@… @tanstack/react-start@…` (what the
   installed `@decocms/tanstack` is built against; an older router builds fine and 500s every
   page at runtime).
3. **Obtain the script, pinned.** Shallow-clone `decocms/blocks` at a tag, once:
   `git clone --depth 1 --branch <tag> https://github.com/decocms/blocks .parity/blocks-ref`.
   `<tag>` is the `blocks-v8.x` release matching the installed `@decocms/blocks`
   (`gh api repos/decocms/blocks/releases --jq '.[0].tag_name'` when none is recorded).
   Write `state.framework.scriptRef = "<tag>@<sha>"` before running it; a resume reuses the
   recorded ref and never re-resolves the tag. The scripts are at
   `.parity/blocks-ref/.agents/skills/deco-v7-to-v8-migration/scripts/`; run `bun install` in
   the clone so `@decocms/blocks` resolves to v8 there.
4. **Clean tree, then run it.** `git status --porcelain` must be empty. Then:
   `bun .parity/blocks-ref/.agents/skills/deco-v7-to-v8-migration/scripts/main.ts --root <worktree> --vtex-invoke <upgrade.vtexInvoke>`
   (add `--decofile <file>` only when the site has no `.deco/blocks` and serves `/.decofile`).
   Without a `--vtex-invoke` the script stops listing the keys: that is the contract item above,
   not a question. Save its report to `.parity/framework-upgrade-report.md` (it is the card
   source; `.parity` is not committed).
5. **Commit the output unedited, on its own**: `chore: run the v7-to-v8 migration`. No manual
   change shares this commit. Emit `parity event commit` as usual.
6. **Cards from the report.** Parse "Left to do" into one card per item through the
   board path in `phases/triage-fix.md` (`parity qa file`, owner `migration`), titled
   `<item> — <file>`; the card carries the report line verbatim and the blocks reference to read
   (`references/manual-steps.md` step number). Batching items into one card per file group is
   fine, but **every card goes into `migration.json` `queue` at creation** (status `todo`, with its
   `id`, `title`, `severity`, `kind` and `route`), not only when it is dispatched: the hub board and
   the owner read the queue, and a plan kept in a side file (`.parity/cards/*.json`) shows the
   owner two cards while forty are waiting. Route by what the item is:

   | Item | Route |
   |---|---|
   | dependency list, removed v7 packages, lockfile, CI jobs, `package.json` scripts | `builder` |
   | page setup (`src/cms.ts`, `open-page.server.ts`, `page.functions.ts`, `routes/$.tsx`), worker entry from `examples/tanstack-worker-smoke`, `imageUrl` | `porter` |
   | invoke stubs in `src/migration-stubs.ts` → typed, validated server functions | `porter` (VTEX: `reviewer` + `security` on the diff) |
   | content `deco check` rejects (unknown fields, v7 app blocks, secrets blocks) | `fixer` |
   | a v7 import the codemod reported by name | `fixer` |
   | telemetry / analytics / draft hosts | `porter` |

   **Write the default route onto the queue row at creation** (`route: [{step,agent?,reason}…]`, and
   `parity event card-route`), by kind: deps → `builder` + `build`; page setup / worker entry →
   `porter` + `reviewer` + `build`; invoke / server functions → `porter` + `reviewer` + `security` +
   `build`; content → `cms-writer` or `porter` + `deco check`. Every route also carries `gate` and a step
   that measures the change (`deterministic`, or `qa`), as in `phases/triage-fix.md`. A card with no route
   makes `parity route check` judge the PR against the policy floor alone: it passes only if the gates
   for that PR show every step the diff requires, and when nothing is recorded it is `inconclusive` and
   the merge guard emits `route-check-unenforced`.

   Dispatch every one with the **target repo's** `conventions.rules` + `gates`, the target playbook
   path (`skills/target-tanstack-deco/SKILL.md`) and the blocks reference path as extra
   reference paths in the prompt (never load more than one reference yourself).
   **The cards run as a parallel wave, not one at a time.** A live upgrade averaged 1.46
   concurrent agents (max 4, on a 4-slot machine) over ~100 runs while 16 cards sat in `todo`.
   Same admission as `phases/triage-fix.md` ("Admission before every parallel agent", including
   its `drainForRestart` check: when set, dispatch nothing, cards stay in `todo`,
   route + `parity route check` before every merge, one branch/PR per card); only the order is new:
   - **Order, once, at creation.** *Blocking* cards land first and alone: dependency list /
     `package.json`, page setup and worker entry (what the rest builds on). The final removal of the
     v7 packages is LAST, after every other card merged. Everything else is *independent*
     (vendored loaders, invoke stubs → server functions, content fixes, SEO, images…). Group by the
     files each card touches: two cards touching the same file never run together; one goes first
     and the other waits for its merge.
   - **Wave.** After the blocking cards merge, dispatch independent cards concurrently, each in its
     own worktree (`.parity/worktrees/<card>`), branch and PR, re-measuring `parity capacity` before
     each start; fill the free slots, never queue past `admit`.
   - **Merge.** Rebase on the current `v8` before each merge and re-run the gate. A failing build on
     `v8` after a merge pauses new admissions until a `builder` fixes it.
   - **Round file** names each card that was serialized and why (blocking, shared file with `<card>`,
     last-removal, capacity denied, input unreadable).

7. **Content.** `upgrade.content: hosted` needs `DECO_SITE` and `DECO_SITE_TOKEN`. Check by name
   through `runner` (`test -n "$DECO_SITE_TOKEN"`; never print the value). Absent: continue with
   **bundled** content (`.deco/blocks` as the script left it) and park
   `[ask:hard-stop]` "site token for hosted content" (`kind: credential`, `blocks`: only the
   switch to hosted; the run goes on). It becomes a card the round the token appears. Record
   `decisions` `{what:"content", chose:"bundled", why:"no site token", reversible:true}`.
8. **Build green for v8.** All of, through `runner`, in the worktree:
   - `bunx deco schema && bunx deco content && bunx deco check` — 0 errors
   - the typecheck and build scripts — exit 0
   - `.deco/schema.gen.json` carries the top-level `"blocksMajor": 8` (Studio treats anything
     else as v7; `deco check` fails without it)
   - `bun .parity/blocks-ref/.agents/skills/deco-v7-to-v8-migration/scripts/checkContentReads.ts --root .`
     — 0 `client.list()` calls
   A red gate is a `builder` dispatch, capped at 3 attempts, then `[ask:judgement]`: park it with
   the last error as the router's `build-green` does. A type-error count is reported **against the
   v7 commit's**, per touched file; never "0 errors" claimed over v7's own.
9. **Record and emit.** `parity event phase-change --data '{"phase":"build-green","framework":
   {"from":7,"to":8,"scriptRef":"<tag>@<sha>"},"cards":<n>,"routed":{"builder":<n>,"porter":<n>,"fixer":<n>}}'`
   and put the script tag, the commit SHA and the card counts in the round file. Then advance to
   `build-green` (already satisfied when step 8 passed: say so) → the normal loop.

**Cards are created in the queue before dispatch.** `parity queue sync` adds an `observed` row (`from: "observed"`, in `.parity/queue-sync.json`) for any card an agent ran on that has no queue row: a safety net so the board shows it, not a workflow. Adopt each one (write the real row, with its route) and treat a non-zero observed count in the sync output as a readiness warning.

The cards of this phase carry their PR in `queue[].pr`; never hand-edit their `status`. A hook
moves a card on `gh pr merge`, and at every round close `parity queue sync --dir
<target.dir>/.parity` (via `runner`) reconciles the rest with GitHub.

## The loop that follows

The reference is **the live v7 site**: same content, same store, so prod and the v7 deploy are
both references and differences are v8 differences. v8 changes that are deliberate
(`references/parity.md` in the blocks skill) are **recorded decisions, never silent**: each
approved difference gets a `decision` event, a `state.decisions` entry and its rule in the final
report; an explained but unapproved one stays `pending` and is listed.

Known v8 differences the checks must not read as defects (the CLI side encodes them in
`src/diff/expected-divergence.ts`; the cards here say it out loud):

- no async rendering: sections formerly under `Lazy`/`Deferred` render in the first SSR HTML, so
  `/deco/render`-based checks are `inconclusive`, not failed
- no `/deco/invoke` and no `/deco/meta`: invoke is a server function per key, the schema is
  `.deco/schema.gen.json`
- 302 → 307 on temporary redirects

Deferred work (an invoke stub left, a hosted-content switch waiting on a token) is **named** in
the round summary and the final report, never dropped.

# Phase: migrate-script / porting / build-green / nav-strategy

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### migrate-script (deco-fresh only)
Run `deco-migrate` as `phases/transpile.md` says ("`deco-fresh` → `tanstack-deco`"):
on the migration branch of the target, over `git archive` of `source.snapshot.sha`,
then `bun run generate`. **Never in the source repository**: it rewrites the tree it
runs in, and the snapshot and drift reads depend on that checkout. The hub's
`migrate-script` does this (`transpile`), then the checklist below (`scaffold`).

**Site name.** `deco-migrate` has named a site after the scaffold's working directory.
Via `runner`, before `build-green`, read `<target.dir>/wrangler.jsonc` (top-level `name`
and `vars.DECO_SITE_NAME`) and the `--site` flag in the `generate` script. All three must
equal the site slug (`target.site`, else the live host's slug). A mismatch: fix the three
values (builder) and say so; do not ship the folder name.

**Post-`deco-migrate` checklist.** The scaffold has known gaps (tracked upstream in
`decocms/blocks`). The hub's `scaffold` step does items 1-3 (`src/hub/scaffold.ts`; the
builder's part is `packages/parity/skills/dispatch/SKILL.md`, part `scaffold`). By hand, via `runner`,
before `build-green`, check each and fix with `builder`. Every fix is **idempotent** (a
second run changes nothing) and is **recorded**, never silent: one
`parity event decision --data '{"surface":"scaffold","decision":"<id>","why":"<what changed>"}'`
per fix, and a line in the next status message.

1. **`public/_headers`.** Workers static assets serve hashed `/assets/*` before the
   worker runs, so the worker's immutable-cache logic never applies to them. If the
   file is missing, create it with `/assets/*` → `Cache-Control: public, max-age=31536000, immutable`.
   If it exists, leave it; only append the `/assets/*` rule when no rule sets `Cache-Control` for that path
   (a `/*` with only security headers does not).
   Decision id: `headers-immutable`.
2. **Theme block.** The migrator skips block types it does not resolve, so a theme saved
   under the block name `Deco` (`.deco/blocks/Deco.json`) renders with the browser's
   default font. Rename it to `Theme` **only if `.deco/blocks/Theme.json` does not
   exist**; if it does, never overwrite it, park the conflict (`[ask:judgement]`, keep
   the existing `Theme.json`, log why). Likewise flatten the font loader value
   (`website/loaders/fonts/googleFonts.ts` → `{ "family": …, "styleSheet": … }`) only
   when it is not already in that shape. Re-run `bun run generate` after. Decision
   ids: `theme-block-renamed`, `font-flattened`, or `theme-block-conflict`.
3. **CI cost.** The scaffolded `perf`, `playwright` and `react-doctor` workflows run on
   every PR. They stay inert while Actions is disabled (`workflows` phase); when Actions
   is re-enabled at go-live, make them opt-in (label) or `main`-only in the same step
   (`phases/parity.md`, "Go-live"). Decision id: `ci-opt-in`.
4. **Dev server and renamed blocks.** `@decocms/start` dev does not pick up a block
   renamed under `.deco/blocks`; restart the dev server after step 2 before measuring.

After: advance to `build-green`.

### porting (vtex-io / wake / live-only)
Order is fixed by scope — globals are shared, so page components can reference
them:

1. **Globals first, sequentially.** For each `pending` component with
   `scope: "global"` (header, footer, minicart), spawn ONE `porter` at a time.
   Sequential because they define the shared shell + tokens the pages build on,
   and a parallel porter editing the same theme/layout files would collide.
2. **Then page components, in parallel, capped by DISJOINT WRITE TARGETS.** Once
   every global is `done`, spawn porters for the `scope: "page"` components — as
   many at once as have non-overlapping file sets, not a fixed number.

   The cap that matters is collision, not concurrency. Two porters writing to
   different section directories cannot conflict however many of them there are;
   two that both touch `theme.scss`, `src/components/index.tsx` or the CMS
   whitelist will, even if there are only two. So group before dispatching:

   - Predict each component's write set. With a source repo this is the import
     graph of `component.file`; without one it is the target's convention for
     where a section of that role lands, plus the shared registration files the
     target skill names.
   - Dispatch one batch per group of components whose write sets are pairwise
     disjoint. Anything touching a shared registration file goes **sequentially**,
     last, after the independent work has landed.
   - Collision sets the groups; the machine sets how many start at once. Before
     starting each porter beyond the first in a batch, run through `runner`
     `parity capacity --json --dir <target.dir> --max <budget.maxParallel, default 5>`
     and start it only when `admit` is true; when false, wait for a running porter to
     finish and re-check; exit 2 means run one at a time and say which input
     (`unknown`) could not be read. Each porter runs a dev server and a headless
     Chromium, and the load average already counts the ones running.
   - In practice a batch of 6-8 independent sections is safe, and two components
     that both edit the whitelist are not — the old cap of 4 got both of those
     wrong in opposite directions.

**Every `porter` is dispatched with a Task brief** (orchestrator skill, "Task brief"): its `Run:`
line carries `cand_url` (own preview port), `pages`, `golden_dir` (when a recording exists) and a recorded gate baseline, and
its last line is "measure with `parity probe`, verify with `parity gate`; never write a browser script".

When a porter signals done, record **where the component came from** as well as
its status:

```
parity plan set-provenance <name> <library|built> --dir <target.dir>/.parity
```

`library` when it was reused from the target template's existing atoms and
organisms, `built` when it was written for this migration. A multi-store rollout
is priced on store N costing less than store N-1, and reuse is the only
mechanism that delivers that — unrecorded, "the next one is cheaper" is an
assertion nobody can check. The porter reports which it did in its `notes`.

Each porter's brief carries the component name, its `migration-plan.json` entry (copied, or a
`jq` selector for it — never the whole plan), the target conventions + gates, **`source_dir`** — `state.source.repo`, or null when the plan's
source is `live-only` — and the path to `source-project.json` when the plan's
`source.project` names one. Passing it is not optional: the porter's first rule is to
open `component.file` and translate it, and without `source_dir` it cannot, so it
falls back to redrawing from the capture. That is the difference between a
translation and a guess. When a porter signals done, mark it via `runner`:
`parity plan set-status <name> done --dir <target.dir>/.parity`, then record a measured verdict:
`parity plan audit --cand <cand_url> --only "<name>" --dir <target.dir>/.parity`. A `done` row
with no verdict reads "unmeasured" on the hub; a note quoting heights is not a verdict.

**Check the porter's `source_file` in its reply.** A component whose plan row has a
`file` but that came back `source_file: null` was reverse-engineered from
screenshots next to a source file that was sitting right there — re-dispatch it
rather than accepting a pixel-matched approximation. `origin: "source-only"`
(synthetic) components are always ported from their source `file`, never a capture;
`origin: "live-only"` rows (app-provided blocks with no source file) are the only
ones legitimately built from the capture.
After all `pending` are `done`: advance to `build-green`.

### build-green
**Placeholder KV id, before the first build.** Via `runner`, read the `DECO_KV` entry of
`<target.dir>/wrangler.jsonc`. An `id` of `00000000-0000-0000-0000-000000000000` (or empty)
is a local-dev stand-in that fails the control-plane build at `deco-sync-blocks-to-kv` with
`could not parse UUID`. The site's own namespace is created by `SITE_CREATE` /
`SITE_RESOURCE_PROVISION` (`deployer`), never invented. Placeholder found: `[ask:hard-stop]`
park "provision the site's KV namespace and bind its id in `wrangler.jsonc`" (`kind: decision`,
`blocks`: deploy and everything after it) and carry on with the local build; never commit the
placeholder as the shipped value.

**TanStack pins follow the binding (`tanstack-deco`).** After the install and before the
build, via `runner`: `parity deps --dir <target.dir> --json`. The template pins
`@tanstack/react-router` / `@tanstack/react-start` exactly while `@decocms/*` floats on
`^8.4`, so a fresh install can pair a new `@decocms/tanstack` with an older router: the build
passes and every page answers 500 at runtime (`decoStreamHandler requires
@tanstack/react-router >=…`; one site shipped 40 PRs like that). Exit 1 → run the
printed `fix` with the lockfile's package manager (the versions the installed binding is built
against, never `latest`: a newer line can require another Vite major), commit `package.json` +
the lockfile with the build. Exit 2 (not installed yet) → install first, then re-run.

Via `runner`: run the target's build command, with the tool in
`conventions.packageManager` (`skills/migration-orchestrator/package-manager.md`).
A failing install or a peer-dependency error before any edit is that rule's
section 3, not a job for `builder`. If it fails, spawn a `builder`.
Repeat until `runner` reports exit 0. Cap at 3 attempts, then `[ask:judgement]`
the build is red: park it with the last error (`blocks`: everything after
`build-green`) and `run-parked` only if nothing else can advance — a red build
leaves nothing downstream to measure.

### nav-strategy
**In the hub this is code**: `runNavStrategy` (`packages/parity/src/hub/nav-strategy.ts`) dispatches
`spa-strategist`, checks its answer, records `navigation` on each page's row of `migration-plan.json` and files
the links to convert (and a soft-404) as cards. With `autonomy.contract.navigation` at its default, `as-source`, the
modes are production's, measured with `parity nav-modes`; the agent only names the links. The steps below are what a plugin session does by hand.

Migrated sites arrive with plain `<a href>` everywhere → every navigation is a
full reload, never an SPA transition. Spawn `spa-strategist` with `target_dir`,
`platform`, and the discovered routes. It returns a per-route plan
(`{routes:[{path, mode:"spa"|"reload", reason}]}`). Hand the `spa` routes to a
`porter`/`fixer` to convert `<a>`→`<Link>` (leave externals, `#anchor`, and
downloads as `<a>`). Skip this phase entirely if the site has a single route.

Also watch for **soft-404s**: a catch-all `$.tsx` that returns HTTP 200 with a
404 page for a nonexistent route is a separate bug — note it for `triage` so a
`fixer` sets the correct status.

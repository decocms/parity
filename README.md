# parity

**A source-available agent that replaces a storefront's frontend stack and proves the
result matches the original.** [Noncommercial use only](#can-i-use-this). Two halves in one monorepo: the `parity` CLI
that measures a migration, and the Claude Code plugin that runs one.

| Path | What it is |
| --- | --- |
| [`packages/parity`](./packages/parity) | **`@decocms/parity`** — the CLI. 52 checks, migration capture, per-page planning, reports. Published to npm. |
| [`packages/catalog`](./packages/catalog) | **`@decocms/catalog`** — move a product catalog between commerce platforms (VTEX → Nuvemshop): independent source/target modules, idempotent plan, resumable load, rollback. Standalone bin `catalog`; also mounted as `parity catalog`. Published to npm. |
| [`@decocms/vtex-cms`](https://www.npmjs.com/package/@decocms/vtex-cms) | Read/write VTEX Content Platform entries as branch commits. Standalone bin `vtex-cms`; also mounted as `parity cms`. Lives in its own repo (`decocms/vtex-cms`); parity depends on it from npm. |
| root (`skills/`, `agents/`, `commands/`, `hooks/`) | **The Claude Code plugin** — 13 skills, 20 subagents, 9 slash commands, plus the `deco-control-plane` MCP server in `.mcp.json`. No build step; Markdown + YAML read directly by Claude Code. |

---

## Treat this repository as public

Write everything here as if anyone can read it, including commit messages, issues
and PR descriptions.

**Do not write data that identifies a customer:** names, domains, site slugs,
repositories, products, users, emails or IDs. [`AGENTS.md`](./AGENTS.md) has the
full rule and the placeholders to use.

**Fine to write:** technical findings without the site's name, public template
repo names, and measured before/after numbers.

**Never write:** contract values, prices, margins, deal terms, renewal dates or
any other commercial figure · revenue targets, business goals or internal
roadmap commitments · client-side people (names, titles, emails) · quotes from
internal calls or client conversations · credentials, tokens, account ids or
internal admin URLs · paths into private repos.

Business context belongs in deco's internal knowledge base, not here. Design
docs in this repo argue from **technical** goals — what the tool should be able
to do and what stops it. If a commercial fact motivates a decision, state the
decision and leave the number out.

---

## What this is for

Replacing a storefront's whole frontend, keeping the commerce backend. Sources:
VTEX IO Store Framework, or deco on Fresh/Deno. Targets: FastStore v4, FastStore
Next, or TanStack Start with deco CMS. The measurement half makes the result
checkable instead of asserted, and it produces e2e coverage as a by-product.

Most migration tooling is either a codemod (mechanical, no judgement) or a
rewrite (all judgement, no proof). This is a loop — capture, port, measure, fix,
re-measure — which only works if the measurement is good enough that a machine,
not a person, decides whether the port is done. [`PLAN.md`](./PLAN.md) is where
that bar is written down, along with what currently falls short of it.

Not a general website cloner, not a design tool, not a hosted service. Used in
production on real storefronts, with per-migration write-ups in
[`docs/`](./docs/).

## The two halves

**Validation** answers *"is the candidate the same as production?"* — `parity run`
compares two URLs and reports UI, functional, SEO, visual, console, network,
cache and Web Vitals deltas with a ranked HTML report and a 0–100 score.

**Migration** answers *"what do I have to build?"* — `parity capture` captures a
live storefront (theme, assets, pages, components, VTEX block tree with real CMS
content) into a target-agnostic bundle an agent can build from, and reconciles it
against the source repo when one exists.

The plugin closes the loop between them: capture → reconcile → scaffold → port →
build green → triage → fix → measure → repeat, until the score converges.

---

## The CLI surface

```
run  audit  e2e  benchmark  section  vitals  cache  cache probe  console
  ↑ measure

capture  extract  plan  cms
  ↑ capture, reconcile, author

report  prompt  explain  pr  serve  list  baseline  baseline diff  learned  check  html  css-trace  journey
  ↑ read, explain, ship
```

The four that carry the weight:

| Command | What it does |
| --- | --- |
| `parity run --prod X --cand Y` | The comparison. 52 checks across 8 modules (`e2e, seo, visual, vitals, cache, console, html, network`), scoped with `--only`/`--skip`. Score v2 = `100·e^(-penaltyDensity/35)`, capped at 79 only by a live critical finding or a check that failed without a finding (score v3). |
| `parity capture --url X [--source <dir>]` | Phased capture: theme + brand assets + icons → sitemap classification → per-component HTML/computed-styles/screenshot/Tailwind/interaction-hints/e2e-selectors. Resumable per host. Writes `migration-plan.json`. |
| `parity plan …` | The migration's spine: `status`, `page <path>` (per-page worksheet), `board` (per-page kanban, mirrorable into deco Studio), `set-status`, `verify`, `set-reference`, `notes`, `merge`. |
| `parity section --prod X --cand Y --selector S` | One component, both sides, with computed styles + CSS source attribution. The instrument behind every "why does this look different". |

Everything is agent-drivable: `report.json` per run, `--json` JSONL streams,
`parity report <run> --section <name> --json` projections, and a
`parity prompt` that builds a paste-ready Markdown brief.

**LLM providers**, auto-detected in order: `ANTHROPIC_API_KEY` → `OPENROUTER_API_KEY`
→ the local `claude` CLI (via `@anthropic-ai/claude-agent-sdk`, no env vars, goes
through your existing plan). None required — without one the LLM-ranked tabs hide
themselves and the raw checks still run.

Full reference: [`packages/parity/docs/`](./packages/parity/docs/) —
[`cli.md`](./packages/parity/docs/cli.md) (every command),
[`checks.md`](./packages/parity/docs/checks.md) (every check),
[`migrate.md`](./packages/parity/docs/migrate.md) (capture + the plan contract),
[`design.md`](./packages/parity/docs/design.md) (a Figma file as the design source),
[`reports.md`](./packages/parity/docs/reports.md),
[`config.md`](./packages/parity/docs/config.md). The CMS CLI: [`@decocms/vtex-cms`](https://www.npmjs.com/package/@decocms/vtex-cms). The catalog CLI: [`packages/catalog/README.md`](./packages/catalog/README.md).

## The plugin surface

Eight slash commands, one orchestrator, fifteen specialists.

| Command | What it does |
| --- | --- |
| `/parity:migrate` | Start or resume a migration for a site |
| `/parity:status` | Current phase, score, component + page counts |
| `/parity:validate` | Run parity on demand and report the score |
| `/parity:resume` | Resume from the last saved `.parity/migration.json` |
| `/parity:decide` | Answer a question an autonomous run parked (`.parity/questions.jsonl`), or list them |
| `/parity:report` | Stakeholder report — deck or executive one-pager |
| `/parity:cache-gap` | Probe the candidate worker's edge-cache gaps |
| `/parity:sweep` | Monthly QA sweep of a live store: crawl, flows, logged-in area, break-it probes, checkout to Pix → detailed cards on the Studio board; `schedule` creates the control-plane cron job |
| `/parity:reconcile` | Bring source changes made since the migration cut into the target |
| `/parity:catalog` | Move the product catalog to a new commerce backend (POC plan → approved load → verify → delta sync), plus storefront assets |

**Unattended runs.** An autonomous run (confirmed contract) keeps looping through a Stop hook,
resumes by itself after a usage limit, and, at each round boundary, restarts the main thread
with an empty context (`/clear` + `/parity:resume` in the same tmux pane, else a fresh headless
`claude -p /parity:resume`) so the orchestrator stops re-reading its whole history every turn.
It resumes from `.parity/` and `.parity/rounds/handover.md`; set
`autonomy.contextRestart.mode` to `"context"` or `"off"` to change it. See
`packages/parity/docs/cli.md` (`parity timeline` shows the orchestrator's context per round).

**The phase machine** (`skills/migration-orchestrator/SKILL.md`, the entry point):

```
discovery → reconcile → repo-setup → template-bootstrap → workflows
→ [migrate-script | porting] → build-green → nav-strategy → triage → fix → parity
→ [rounds: triage → fix → parity; parity's finding sources feed the next triage]
→ readiness passes or budget spent → go-live → done

fix, when budget.stackPrs → stack-review → done   (nothing merged; user lands the stack)
```

**The agents.** The orchestrator dispatches; it never does the work itself.

| Agent | Model | Owns |
| --- | --- | --- |
| `scout` | Sonnet | Discovery — source kind, prod URL, target conventions and gates |
| `runner` | Haiku | **Every shell command.** A `PreToolUse` hook denies main-thread bash during a migration |
| `porter` | Sonnet | Ports ONE component to the target stack |
| `builder` | Sonnet | Makes the build go green |
| `spa-strategist` | Sonnet | Per-route SPA-vs-reload decision (SEO-gated) |
| `triager` | Sonnet | Surveys the repo, returns issue drafts scoped to the current stage |
| `fixer` | Sonnet | Resolves ONE GitHub issue → commit + PR |
| `reviewer` | Sonnet | Approves or blocks a PR before merge |
| `qa` | Sonnet | Pixel-identical gate on a PR's preview deploy — fails closed |
| `security` | Sonnet | Third gate on sensitive diffs (auth, account, cart, checkout, server fns) — fails closed |
| `reconciler` | Sonnet | Ports ONE source change made after the cut, without undoing hand-fixes |
| `fallbacker` | Sonnet | Sizes a `LoadingFallback` to prod's real measured rect |
| `perf-optimizer` | Sonnet | Applies the transform catalog to Lighthouse opportunities |
| `cms-writer` | Sonnet | The only agent that writes to the target's CMS |
| `catalog-migrator` | Sonnet | The only agent that writes to a target commerce catalog (`parity catalog`); stops at the dry run until the plan is approved |
| `deployer` | Sonnet | Hosts a `tanstack-deco` site on the deco control plane (`SITE_CREATE` over MCP), after the user approves |
| `parity-specialist` | Sonnet | Read-only — picks the right parity command |

**Three concepts worth knowing before reading the skills:**

1. **`migration-plan.json` is the spine.** It lives at
   `<target>/.parity/migration-plan.json`, it is **committed**, and it is the only
   record of what exists vs what is missing. A re-capture *merges* into it
   (`parity plan merge`) — never `cp`, which would silently revert every decision.
   Without a plan, `triage` has nothing to compare against and the whole run
   degenerates into a CSS/perf lint pass.
2. **`stage` scopes the work** — `components` → `pages` → `polish`. A mature
   target's backlog is mostly polish; run an unscoped survey on it and you get a
   queue of bundle-size and color-contrast issues while "component X is not built"
   never surfaces. Deferred items are *said*, never silently dropped.
3. **"Not equal to prod" is three things.** A defect (report it), `as-is`
   (different, accepted), or `upgrade` (deliberately *ahead* of prod — needs a
   `--reference` pointing at where it came from, or parity measures it against the
   wrong thing forever). Only the **user** decides `as-is` / `upgrade`.

Source and target playbooks are separate skills, loaded by explicit path:
`source-deco-fresh`, `source-vtex-io` × `target-tanstack-deco`,
`target-faststore-v4`, `target-faststore-deco-file`. Vendorized framework knowledge
lives under `skills/knowledge/**` and is synced from `decocms/blocks`.

---

## Install

### As a published plugin

```bash
claude plugin marketplace add decocms/parity   # register the marketplace (one-time)
claude plugin install parity@parity            # install the plugin from it
```

To update later:

```bash
claude plugin marketplace update parity   # refresh the marketplace clone
claude plugin update parity@parity        # then update the plugin
```

Note the asymmetry: the *marketplace* is `parity`, the *plugin* is
`parity@parity`. `claude plugin update parity` fails with "Plugin not found".
Restart Claude Code afterwards to load the new version.

### From this checkout, live (plugin development)

A marketplace install **copies** the tree into
`~/.claude/plugins/cache/…`, so edits here would not take effect until you
reinstall. To run the plugin straight from source, symlink it into the
skills directory — Claude Code loads any plugin there as `<name>@skills-dir`:

```bash
claude plugin uninstall parity@parity          # drop the cached copy, if installed
ln -s "$PWD" ~/.claude/skills/parity           # live link
claude plugin list                             # → parity@skills-dir · loaded
claude plugin details parity                   # component inventory + token cost
```

Edits to `skills/`, `agents/`, `commands/` and `hooks/` are picked up on the next
session — no reinstall, no version bump.

The CLI half needs the same treatment, because every skill invokes a bare
`parity` on `PATH`:

```bash
bun install
cd packages/parity && bun run build && bun link
bun link @decocms/parity          # links ~/.bun/bin/parity → this checkout
parity --version
```

Rebuild (`bun run build`) after changing CLI source; the `PATH` symlink already
points at `dist/cli.js`.

### Working on the repo

```bash
bun install          # installs every workspace
bun run check        # typecheck all packages
bun run test         # 1477 tests, ~5s
bun run lint | fmt
bun run check-refs   # fails when a skill/agent references a path that does not exist
bun run sync-skills:check   # drift check on vendorized knowledge
scripts/verify.sh    # every CI gate, in CI's order (--all for the full suite)
```

Releases are automated: every merge to `main` runs `.github/workflows/publish.yml`,
which bumps the version (`chore(release): plugin vX`), tags, publishes to npm and
writes the announcement from the PR titles since the last tag. There is no manual
release step and `packages/parity/CHANGELOG.md` is not read by it.

`scripts/check-refs.ts` runs in CI and catches the plugin layer's one real
failure mode: a broken path makes an agent work *without* the knowledge instead
of erroring.

---

## Layout notes

- The repo root is a **private** workspace with no version — it never publishes.
  `@decocms/parity` is versioned and published from `packages/parity`.
- `overrides` and `trustedDependencies` live in the root `package.json` because
  bun only reads them from the install root.
- [`NEXT.md`](./NEXT.md) tracks known gaps in the plugin layer.
  [`PLAN.md`](./PLAN.md) is the forward proposal — what parity should become.
- `docs/` holds per-migration post-mortems
  ([a content site](./docs/content-site-learnings.md),
  [a VTEX store](./docs/vtex-performance-learnings.md)); they are where the transform catalogs and
  agent-family decisions came from.

## Known limits (as of v0.33.x)

Ordered by what each one costs a run. `PLAN.md` proposes the work against them.

- **Nothing accumulates across migrations.** `migration-plan.json` is per-target,
  `learned/` stores per-host selectors, and the target templates are copied at
  scaffold time with no path back. Store 2 starts roughly where store 1 started.
- **No numeric geometry.** Visual diff gives a pixelmatch percentage and an LLM
  paragraph. Neither reports `margin-top: 32 → 24`, so a person ends up doing the
  comparison by eye.
- **Interaction capture is declared-only** — `:hover`/`:focus` rule presence and
  computed `transition`/`animation` shorthands from the CSSOM. Nothing is hovered,
  clicked or scrubbed; `@keyframes` bodies, scroll-driven effects and JS-driven
  motion are not captured.
- **Computed styles are a fixed 35-key subset**, chosen for "is it visible, is it
  the right size". Enough for a Tailwind guess, not enough to reproduce a
  component.
- **No component-level isolation.** Every comparison runs on a full loaded page,
  so a component is measurable only where the site puts it, in the state the page
  happens to be in.
- **Breadth-first by default.** `stage: pages` implements depth-first page closure
  well, but the default is `components`, so no page finishes early.
- **`--source` reads filenames only.** Implementation, `Props` schemas, loaders
  and Tailwind config are never read — so where source code is the answer
  (deco/Fresh sources), it is not used. On VTEX IO there is no per-component
  source to read by design.
- **The source repo is never searched for, and `live-only` is a silent success.**
  `discovery` classifies the target directory; nothing looks for the original
  repo.
- **Global components never appear in a page worksheet** (the capture does not
  attach them to pages). Order globals first by `scope`, or a global fix reopens
  closed pages.
- **The `runner` contract is prose with a JSON tail**, parsed by taking the last
  `{…}`. It works, and it is the flakiest seam in the plugin.

## Can I use this?

parity is source-available under the [PolyForm Noncommercial License 1.0.0](./LICENSE). You can read,
run, change and share it for any noncommercial purpose.

| Who | May use parity |
| --- | --- |
| Personal use, study, research, hobby | yes |
| Charities, schools, public research, government | yes |
| Any commercial use, including an agency or a store that runs it on its own | only with a written agreement with deco: hi@deco.cx |

This table is a summary; the license text decides. Versions up to `@decocms/parity` 0.35.228 and
`@decocms/catalog` 0.1.3 were released under MIT and stay under it ([NOTICE](./NOTICE)). To
contribute, read [CONTRIBUTING.md](./CONTRIBUTING.md).

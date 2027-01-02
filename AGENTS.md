# AGENTS.md

Guidance for AI coding agents working **on** this repo. (Guidance for agents
*using* the CLI is `packages/parity/AGENTS.md`; guidance for agents *running a
migration* is `skills/migration-orchestrator/SKILL.md`.)

## Treat this repository as public — read before you write

Write everything here as if anyone can read it, including commit messages, issues
and PR bodies.

- **Do not write data that identifies a customer.** This rule applies to code,
  comments, tests, fixtures, documents, screenshots, branch names, commit messages,
  pull requests and their comments. Do not write a customer's name, organization or
  site slug, domain, preview URL, repository, product, campaign path, user, email or
  ID. Do not paste production content. Describe the shape of the problem ("a VTEX
  store with its preview on its own domain"). Use placeholders: `acme`, `example.com`,
  `example-store`, `org_example`; comments that compare several stores use `store-a`,
  `store-b`. Before you copy a real page or payload into a fixture, replace each name
  in it, also in encoded strings. If customer data is already in a commit or a pull
  request, tell a human. The one exception is the case shown with the owner's approval
  in `docs/plugin-tour/` (see its README).
- **Fine:** technical findings without the site's name, public template repo names,
  measured before/after numbers.
- **Never:** contract values, prices, margins, deal terms or any commercial
  figure · revenue targets, business goals or internal roadmap commitments ·
  client-side people (names, titles, emails) · quotes from internal calls or
  client conversations · credentials, tokens, account ids, internal admin URLs ·
  paths into private repos.

Business context lives in deco's internal knowledge base. Design docs here argue
from technical goals — what the tool should do and what stops it. If a commercial
fact motivates a decision, write the decision and leave the number out.

---

This repo is **two things in one monorepo**, and the first question is always
which one you are changing.

| Changing… | Goes in |
| --- | --- |
| Capture, checks, reports, the `parity` command surface | `packages/parity/` — obey `packages/parity/AGENTS.md`; a `feat` PR that changes the CLI surface must update `packages/parity/docs/` |
| Reading/writing VTEX Content Platform entries (`parity cms` / `vtex-cms`) | **Not this repo** — the `decocms/vtex-cms` repo, published as `@decocms/vtex-cms`; its `README.md` is the reference. Parity depends on it from npm and only mounts the command tree (`packages/parity/src/cli.ts`) |
| Moving a product catalog between commerce platforms (`parity catalog` / `catalog`) | `packages/catalog/` — sources and targets are independent modules joined by `src/model.ts`; a module never imports another (`tests/boundaries.test.ts`). Its `README.md` is the reference; parity only mounts the command tree |
| How a migration is *orchestrated* (phases, agent roles, prompts, knowledge) | root `skills/` + `agents/` + `commands/` + `hooks/` |

## Map

```
packages/parity/src/
  cli.ts            commander wiring; every command is a file in commands/
  commands/         one file per CLI verb (run, capture, plan, section, vitals, cms…)
  engine/           browser, capture, flows/, selectors, normalize, verdict, lighthouse
  checks/           53 checks — one file each, registered in checks/index.ts
  diff/             pairwise comparators (dom, visual, network, cache, vitals, sitemap…)
  audit/            single-site absolute checks (console, images, network, seo, vitals)
  migrate/          the capture: theme, assets, interactions, plan, sources/, targets/, vtex/
  extract/          lower-level single-snapshot component extraction
  llm/              providers + one file per LLM call site; models.ts holds the tiers
                    (its prompt is in packages/parity/skills/<feature>/SKILL.md, never in src/)
                    skill.ts loads them, and the prompts written for an agent (skills/cockpit-task,
                    migration-prompt…): instructions in the file, measured data assembled in code
  report/           HTML + deck rendering, issue grouping, prompt builders
  learned/          learned-selectors lifecycle (origin, staleness, promotion)
  board/studio.ts   mirrors the per-page kanban into deco Studio's task board

@decocms/vtex-cms       VTEX Content Platform CLI (the only write path to a target CMS);
                        an npm dependency from the decocms/vtex-cms repo — standalone bin
                        `vtex-cms`, mounted in parity as `parity cms`

packages/catalog/src/   catalog migration CLI (the only write path to a target commerce catalog);
  model.ts              the canonical catalog — the one contract between sources and targets
  engine/               plan (hash diff), load (levels, manifest, resume), verify, rollback
  sources/<name>/       platform → canonical (vtex)
  targets/<name>/       canonical → platform writes (nuvemshop)
  sinks/<name>/         storefront assets (deco-tanstack)
                        standalone bin `catalog`, mounted in parity as `parity catalog`

root/
  skills/migration-orchestrator/SKILL.md   the phase router — entry point, ~200 lines
  skills/migration-orchestrator/phases/*.md  one file per phase, loaded by path
  skills/migration-discovery|parity-validation|board-task-writing|stakeholder-report/
  skills/source-*/  · skills/target-*/     per-stack playbooks, loaded by explicit path
  skills/knowledge/**                      vendorized framework knowledge (see below)
  agents/*.md                              one subagent per file (front-matter: name, model, tools)
  commands/*.md                            the /parity:* slash commands
  hooks/hooks.json + require-runner.mjs    SessionStart briefing + the bash-denial hook
  scripts/check-refs.ts                    CI: every referenced path must exist
  scripts/sync-skills.ts                   pulls skills/knowledge/** from decocms/blocks
```

## Working here

- **Install / build / test / lint** run across the workspace via bun filters:
  `bun install`, then `bun run build | check | test | lint | fmt` (each delegates
  with `--filter='./packages/*'`). Just the CLI:
  `bun run --filter=./packages/parity <script>`.
- **To run parity against a local `vtex-cms` checkout**, `bun link` in that checkout,
  then `bun link @decocms/vtex-cms` in `packages/parity`. Otherwise parity runs the
  version pinned in `bun.lock`; `bun update @decocms/vtex-cms` moves it.
- **What the npm package carries** is checked by `bun run --filter=./packages/parity pack-smoke`
  (after building catalog and parity): it installs the tarball in an empty directory and loads every
  agent, the playbooks and knowledge, the dispatch skill and policy. The build copies the root
  `agents/` and `skills/` into `dist/agent-kit/`; edit them at the root.
- **The plugin layer has no build step.** Agents/skills/commands are Markdown +
  YAML front-matter, read by Claude Code directly. Validate by reading, plus
  `bun run check-refs`.
- **To run the plugin from this checkout instead of the published copy**, symlink
  it: `ln -s "$PWD" ~/.claude/skills/parity` (loads as `parity@skills-dir`). A
  marketplace install copies the tree, so edits here would otherwise be invisible.
  The CLI half needs `bun link` from `packages/parity` — every skill calls a bare
  `parity` on `PATH`. See the README's install section.
- **Vendorized knowledge** under `skills/knowledge/**` comes from upstream
  (`decocms/blocks`) via `scripts/sync-skills.ts`. Check drift with
  `bun run sync-skills:check`; `tanstack/hydration-fixes.md` and
  `tanstack/navigation.md` are stubs managed by hand. Upstream files can name
  customers: after a sync, replace those names before you commit. Until the names are
  removed upstream, `--check` reports these files as drift.
- **`NEXT.md`** tracks known gaps. **`PLAN.md`** is the forward proposal —
  read it before proposing architecture, so you extend the plan instead of
  re-deriving it. **`docs/deco-migrate-boundary.md`** records why the one
  existing transpiler lives in `decocms/blocks` and what parity owns instead;
  read it before proposing to move migration code across repos.

## Invariants — break these and a real migration fails

**CLI side**

- `report.json` / JSONL changes are **additive only**. Checks pair steps by
  `name`; a rename silently unpairs a flow. `learned-selectors.json` migrates via
  zod defaults.
- Every new check ships with a **false-positive fixture** in its test. The
  historical bug class here is not "missed a regression", it is "flagged a
  render-strategy difference as a defect" (#12, #22, #40, #46, #47, #252).
- A check that can only judge one side must **downgrade to `inconclusive`**, not
  guess. Localhost candidates render client-side in dev; prod may defer what cand
  SSRs. `src/diff/expected-divergence.ts` is where that lives.
- **A test whose subject is an enumeration needs a floor.** `expect(offences)
  .toEqual([])` passes having compared nothing when the scan returns nothing,
  and `it.each(computed)` with an empty list generates zero tests — which every
  reporter renders as a green suite, indistinguishable from "17 cases, all
  green". `tests/plugin/manifest.test.ts` is the pattern to copy: assert
  `agents.length` first, then iterate. `scripts/check-refs.ts` carries the same
  floor, verified by pointing its roots at nothing and watching it go red.
- **When you fix a guard, check whether its test asserted the broken
  behaviour.** It usually did: the test is written by whoever wrote the code,
  from the same mental model, and a vacuous pass is the one failure that never
  announces itself during development. Two tests here asserted `clean` on
  exactly the empty read that is now `inconclusive`, and one named itself for a
  behaviour it was not exercising. A test that fights a correct fix is evidence
  about the test, and the path of least resistance preserves the bug.
- **An empty result must never render as a pass.** The dangerous failure is not
  the one that produces a wrong answer, it is the one that produces the answer
  someone was hoping for: an empty diff, a zero-finding run, a green gate. A
  harness that mounts nothing leaves a bare wrapper on both sides and the box
  tree has no deltas to report, which is exactly what a convergence loop is
  waiting to hear. `isBoxTreeInconclusive` and the "nothing to compare" motion
  verdict are the two places this is enforced; anything new that can return
  "no differences" needs to be able to say "nothing was compared" instead.
- **A count printed next to a verdict has to be load-bearing.** `refs ok — 0
  files` is self-refuting — the count and the verdict contradict each other in
  the same string — and it still read as a pass through several pastes of it.
  Printing the number is not the guard; something failing because of the number
  is. `check-refs` exits 1 under its floor, `isBoxTreeInconclusive` excludes the
  empty read from clean, and `statesVerdict` fails a run that exercised nothing.
- **An assertion is only as good as the visibility of its subject.** This is why
  a fixture built inside its own test needs no floor while a filesystem walk
  does: in one the input is in the file the reader is looking at, in the other it
  is a claim about the world. Do not add floors everywhere — add them where the
  subject is out of sight.
- Every registered `--target` must declare a starter theme in
  `src/migrate/targets/index.ts` — a test asserts it. Two targets once emitted no
  theme at all, silently (#309).
- `buildMigrationPlan` writes every row `pending`. Anything that regenerates a
  plan must **merge**, never overwrite: the plan carries decisions no rerun can
  reproduce.
- LLM tiers live in `src/llm/models.ts`. Downgrading a structural-reasoning call
  to Haiku regressed the purchase journey once (#102) — measure before saving
  tokens.

**Plugin side**

- The orchestrator **dispatches, never works**. No triaging, porting or fixing in
  its own context; every shell command goes through `runner`. The `PreToolUse`
  hook enforces it during an active migration.
- **Never load more than one skill reference per turn** in the orchestrator. Pass
  extra reference *paths* in the agent prompt instead.
- A part of an agent file that applies only to some migrations is fenced
  `<!-- when source=figma -->` … `<!-- /when -->` (keys `source`, `target`, `routes`): the hub
  leaves it out of a dispatch where it does not apply (`src/hub/agent-brief.ts`). A command
  named outside a fence is read on every turn of every task of that role.
- When dispatching `porter` or `fixer`, always pass the **target repo's**
  `conventions.rules` + `gates`. Parity's conventions are not the target's.
- **`source.snapshot` is written once and never overwritten.** It is the source
  commit the migration was cut from, recorded in `discovery`. The store keeps
  shipping while we port; that SHA is the only way `source-drift` can tell which
  of its changes the target already has. A reconcile round advances
  `source.reconciledTo`, never `snapshot` — refreshing the cut on a resume
  silently discards everything between the real start and now.
- `as-is` and `upgrade` are **user decisions**, unless the user delegated them in the
  run contract (`state.autonomy.decisions: "delegated"`, granted explicitly in the one
  confirmation at the end of `discovery`, never assumed). A delegated decision is
  **recorded, never silent**: a `decision` event and a `state.decisions` entry with
  `delegated: true` and its reason, the plan row's `--note`, and its own heading in
  the final report, so it can be reviewed and reversed. An agent that sets them with
  no grant is how a real gap disappears from view.
- **An autonomous run never ends a turn with a question.** After the contract is
  confirmed, each former "ask the user" is contract-covered, a judgement call (decided
  by the policy and logged, or parked) or a hard stop (parked in
  `.parity/questions.jsonl`). The phase files tag these `[ask:contract]`,
  `[ask:judgement]`, `[ask:hard-stop]`; a test fails on an untagged ask.
- Deferred work is **said out loud**, never silently dropped. `stage` and the
  triager's `deferred` list exist for this.
- Output artifacts (commits, PRs, issues, code comments) are **English**.
  Interactive chat matches the user's language.
- Nothing an agent writes into this repo — code, comment, commit, issue, PR —
  carries data that identifies a customer, a commercial value, a client-side person,
  or a quote from an internal call. See the note at the top.

## Conventions

- Biome for lint + format (`packages/parity/biome.json`); knip for dead code
  (`bun run deadcode`).
- Tests are vitest, colocated by mirror path under `packages/parity/tests/`.
  Helpers in `tests/helpers/` (`make-run`, `make-page-capture`, `make-context`,
  `mock-fetch`, `tmp-dir`) — use them instead of hand-rolling fixtures.
- Commit messages and PR titles: conventional commits (`feat`, `fix`, `perf`,
  `chore`, `docs`), scope = the module or agent (`fix(cache-gap):`,
  `perf-optimizer:`).
- Comments in `src/` explain **why**, at the seam where a naive reading would get
  it wrong. That style is load-bearing here — much of the hard-won knowledge in
  this repo lives in those comments and nowhere else. Match it.

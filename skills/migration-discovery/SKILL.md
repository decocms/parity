---
name: migration-discovery
description: How to discover prod URL, source stack, and target repo conventions in a migration. Load when running the discovery or reconcile phase.
---

# Migration Discovery

"Delegate to `scout`" below means: **invoke the Task tool with
`subagent_type: "scout"`** and the given `task`. Run any shell (the reconcile
snippets) through the `runner` subagent, never the Bash tool directly.

## Source repo discovery — a ladder, not a fallback

The source repo is the highest-value artifact in the whole migration: it holds the
real class strings, the real breakpoints, the real component tree. Reconstructing
that from screenshots and computed styles costs 3-5x as many rounds and still only
ever converges on "close". So chase it exactly as hard as the prod URL below, and
end in the same place — **asking the user, inside the run contract** (`[ask:contract]`: the ladder's questions are the source item of the one confirmation in `phases/discovery.md`, never separate prompts).

0. **Fingerprint the live site FIRST** (next section). It tells you whether a repo
   exists at all, so "I did not find one" is never confused with "there is none".
1. `target_repo_dir` — `scout detect-source`. If it classifies as a TARGET
   (`faststore-v4` / `tanstack-deco`, i.e. `isTarget: true`), it is NOT the source.
   Keep climbing.
2. `--source <dir>` from the invocation, or `state.source.repo` from a previous run.
   The intake's `source.dir` (`.parity/intake.json`) counts as an invocation `--source`: the
   launcher cloned it read-only. It is still run through `scout detect-source`, and the cut
   commit is still recorded.
3. **Siblings on disk** — the source repo most often sits one directory up from the
   target. Via `runner`:
   ```bash
   find "$(dirname <target.dir>)" -maxdepth 3 \
     \( -name fresh.gen.ts -o -name manifest.json -o -name deno.json -o -path '*/Configs/settings.json' \) \
     -not -path '*/node_modules/*' | head -20
   ```
   Hand each hit's repo root to `scout detect-source` (as `candidate_dirs`) and take
   the one whose `kind` matches the live fingerprint. If the parent has nothing,
   repeat once against the user's code root (`~/Projects`, `~/code`, `~`, or the
   grandparent of `cwd`).
4. **Remote** — the fingerprint says a repo exists somewhere. Derive a slug from the
   prod host (`www.acme.com.ec` → `acme`), then via `runner`:
   ```bash
   gh search repos <slug> --limit 10 --json fullName,description,updatedAt
   gh repo list deco-sites --limit 200 | grep -i <slug>
   ```
   On a plausible hit, `[ask:contract]` **put it in the contract message**, then shallow-clone
   it read-only: `gh repo clone <owner/name> <tmp>/<slug>-source -- --depth 1`.
   Set `source.repo` to the clone path and `source.repoUrl` to the URL.
5. **ASK THE USER** (`[ask:contract]`, in the contract message). This is the rung that gets skipped, and skipping it is how a
   whole session gets spent measuring pixels next to a repo that was one `cd` away:

   > I cannot find the source repo for `<host>`. The live HTML fingerprints as
   > `<liveKind>` (`<evidence>`), so the code exists somewhere. Give me a local path,
   > or a git URL I can clone.
   >
   > If it genuinely does not exist, reply `live-only` — I will then reverse-engineer
   > layout from screenshots and viewport measurements. The cost: invented class
   > names, guessed spacing and grid, no source of truth for breakpoints or
   > interaction behaviour, and roughly 3-5x the fix rounds.

Record the outcome in state: `source.repo`, `source.repoUrl`, `source.kind`,
`source.liveKind`, `source.evidence`, `source.confirmed`.

**`source.confirmed: "live-only"` is written ONLY by rung 5, from the user's own
words.** Nothing else may set it — not a failed `find`, not an `unknown`
classification, not "the repo wasn't where I looked". That single rule is the whole
point of this section.

## Live stack fingerprint (delegate to `scout`, task: `fingerprint-live`)

`scout` fetches `prodUrl` once and reads the markers. The canonical marker list is
`packages/parity/src/migrate/sources/classify.ts` (`classifyLiveStack`) — keep this
in sync with it:

- `deco.cx` / `__DECO` / `__FRSH` / `_frsh` / `island-*.js` / `/live/invoke` → `deco-fresh`
- `hx-get|post|target|swap|trigger` / `htmx.org` → `htmx: true` (a deco-fresh port
  then also needs an `hx-*`/`useScript` → React pass)
- `__RUNTIME__` + `render-runtime` → `vtex-io`
- more than 3 `data-fs-` attributes → `faststore`
- `demandware` / `cquotient` / `dw_`+`cqcid` cookies → `salesforce-commerce`
- `static.fbits.net/storefront-sdk` / `fbitsstatic.net/sf/bundle/` → `wake` (a Scriban
  theme; the repo has `Pages/`, `Components/`, `Queries/` and `Configs/settings.json`).
  `fbitsstatic.net` alone is Wake product images — commerce `wake`, frontend unknown

**A framework fingerprint is proof that a source repo exists.** `unknown` is the
only fingerprint compatible with a genuine live-only migration. Anything else means
"we have not found it yet" — climb the ladder, then ask (`[ask:contract]`). Note a deco frontend on a
custom domain (no `.deco.site` host) is detected from the markup, not the URL: that
is the common case for a real store, and the one most likely to be missed.

## Prod URL discovery (delegate to `scout`)

The parity `prod` URL must be the **legacy site being replaced** (e.g. the VTEX
IO storefront) — NOT the target's own staging. When the target repo is already a
`faststore-v4`/`tanstack-deco` scaffold, its `storeUrl` points at its OWN preview
(`*.vtex.app`, `*.myvtex.com`, `*.deco.site`, a Workers `*.workers.dev`). Using
that as `prod` compares the candidate against itself → a meaningless high score.

Ask `scout` with `task: "find-prod-url"`. Check in order:
0. `site.prodUrl` in `.parity/intake.json`, when present and valid — it is required there, so
   an intake always answers this and the rest of the list is skipped (the config-smell
   check below still applies).
1. `discovery.config.js` → `prod` preset `storeUrl` — **but reject it if the host
   is the target's own staging** (`*.vtex.app` / `*.myvtex.com` / `*.deco.site` /
   `*.workers.dev`); that is the candidate, not the legacy source.
2. `package.json` → `homepage`
3. `.env.example` / `.env` → a legacy-gateway var (`VTEX_IO_BASE_URL`,
   `LEGACY_URL`, `SOURCE_URL`) — often the only place the real live domain lives,
   commented out.
4. `README.md` → first `https://` URL that looks like the live store (has a real
   brand TLD: `.com`, `.com.ec`, `.com.br`, …), not a staging host.
5. `[ask:contract]` Ask, in the contract message: "What is the URL of the legacy live site being migrated?"

Also flag **config smells** while here: if `discovery.config.js` locale/currency/
country (e.g. `pt-BR`/`BRL`/`BRA`) disagree with the live host's TLD/market
(e.g. `.com.ec` → Ecuador), report it — it's a real target bug worth an issue.

## Conventions discovery (delegate to `scout`)

Ask `scout` with `task: "find-conventions"`. Must read:
- `AGENTS.md` (primary — the rules an AI agent must follow)
- `CLAUDE.md` (secondary — Claude-specific guidance)
- `docs/ai-playbooks.md` (playbook source of truth if present)
- `.github/skills/*/SKILL.md` (project-shared skills)

Extract from these:
- **rules**: lines that say "never", "always", "must", "obey", "required" (first 10)
- **gates**: scripts that block commits/PRs (`pre-commit`, `pre-push`, `quality:guard`),
  as that tool's commands in run order — see `skills/migration-orchestrator/package-manager.md`
- **packageManager**: from the lockfile, not README prose (same file)

Then append these baseline rules for storefront targets, unless the target
already states them:
- Overlays (drawer, sheet, modal, minicart) must keep page width stable on
  open/close — the scroll lock sets `scrollbar-gutter: stable` on `html` while
  it is active (not permanently: a global gutter narrows every page where the
  scrollbar is overlay/hidden), never a bare scroll lock. See
  `skills/knowledge/ui/interaction-fidelity.md` §4.

## Reconcile — what's already done

For FastStore v4 target:
```bash
# Components already ported (exist in index.tsx)
grep "^import\|^export" src/components/index.tsx

# CMS schemas present
ls cms/faststore/components/

# Check whitelist completeness (FastStore invariant)
node scripts/sort-cms-whitelists.mjs --check 2>&1 | tail -10
```

For TanStack target:
```bash
ls src/components/sections/
```

Cross-reference against the rows in `<target.dir>/.parity/migration-plan.json`.
For every component whose name appears in both lists, mark it done via the CLI
(never hand-edit): `parity plan set-status <name> done --dir <target.dir>/.parity`
(matching is case- and separator-insensitive).

## Importing existing backlog

If the target has `docs/todo-radar.md`, read it and extract open `[ ]` items.
Write them as `Issue` drafts and file them with `parity qa file` (dry run first:
it marks anything already on the board as "update" rather than a new card), so
they join the same board as every other finding.

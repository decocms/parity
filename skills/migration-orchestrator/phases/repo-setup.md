# Phase: repo-setup / template-bootstrap

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### repo-setup / template-bootstrap
**In the hub, both are code.** `parity loop run` runs `repo-setup` as `runTargetRepo`
(`packages/parity/src/hub/target-repo.ts`) and `template-bootstrap` as `runTemplateBootstrap`
(`packages/parity/src/hub/template-bootstrap.ts`): the template and the starter theme of the
target's adapter (`bootstrap` in `src/migrate/targets/index.ts`) land as the first commit of
`target.branch`, never on the default branch (when the migration lands there, as a PR a person
merges), and never over a branch that already has code, which is adopted as it is. Then
`runConventions` (`packages/parity/src/hub/conventions.ts`) asks `scout` for `find-conventions`
on that branch and records `conventions.rules` and `conventions.gates`; an empty answer fails.
The steps below are what a plugin session does by hand: there, ask `scout` for
`find-conventions` (`skills/migration-discovery/SKILL.md`) right after the copy.

**Skip this whole phase in reconcile-only mode** (the target the user pointed at
is already a scaffolded `faststore-v4`/`tanstack-deco` repo — see `reconcile`).
Also skip when the pair has a transpiler (today only `deco-fresh` → `tanstack-deco`;
`transpilerFor` in `packages/parity/src/migrate/targets/index.ts`): `deco-migrate`
scaffolds instead, and the conventions are read after it, in `migrate-script`.
`deco-fresh` to any other target (FastStore) copies the template here as usual.
Only scaffold when creating a brand-new target repo from a source/live capture.

**Step 0 — does the target repo already exist?** Do this BEFORE copying any
template. The phases after this one open PRs, so the candidate must be a real
GitHub repo with a remote, not a loose local tree.

1. Derive the slug from the live host: `www.acme.com.br` → `acme`. Default full
   name `deco-sites/<slug>-tanstack` (or `-faststore` for the FastStore targets).
2. Check it, via `runner`: `gh repo view <owner>/<slug> --json name,url` (and try
   the client's own org if the user named one).
3. **Exists** → clone it (`gh repo clone <owner>/<slug> <dir>`) and set
   `target.dir`/`target.repo`. If the clone is already a scaffolded target, you
   are in reconcile-only mode — go back to `reconcile` and skip the rest of this
   phase. If it is empty, continue to the template copy below.
4. **Does not exist** → creating it is `[ask:hard-stop]` unless the run contract
   authorises exactly this repo (`autonomy.authorized` holds
   `create-repo:<owner>/<slug>`, which `discovery` put in the contract message as
   "Target repo"). Authorised and matching → create it, citing the contract. Not
   authorised, or a different name, org or visibility than the contract named →
   park it (`kind: hard-stop`, `blocks`: everything after this phase), emit
   `run-parked` with `reason: "hard-stop"`, and end the turn: nothing downstream can
   advance without a repo. The proposal that goes in the parked question reads:

   > No repo found for `acme`. I would create `deco-sites/acme-tanstack` (private)
   > and scaffold it from `deco-sites/storefront-tanstack`.

   After the template copy + first commit, via `runner`:
   `gh repo create <owner>/<slug> --private --source <dir> --remote origin --push`
   Then set `target.repo`/`target.dir` in state and write it. **Write it to disk
   in this step**, through `runner`, and confirm with `test -f
   <target.dir>/.parity/migration.json`: the cockpit reads `source.repo` /
   `target.repo` from that file, and a run that held state only in memory showed
   "source repo: none" until someone wrote it by hand.
   **Private is the default** — a client's storefront is their code, and a repo
   created public cannot be un-leaked. Only go public if the user says so.
5. Creating the repo needs `gh auth` with write access to that org. If `gh repo
   create` fails on permissions, `[ask:hard-stop]` park a `credential` question naming
   the org and stop there — do not fall back to a remote-less local dir, which just
   moves the failure to the `fix` phase.

**Step 0b — born with GitHub Actions disabled.** Right after the target repo exists
(created in step 4, or cloned in step 3) and **before the first push**, switch Actions
off: the org's Actions minutes are shared and limited, and every migration PR/push
would otherwise run the scaffolded workflows. Gates already run locally through
`runner`. Via `runner`:
```
gh api -X PUT repos/<owner>/<repo>/actions/permissions -F enabled=false
gh api repos/<owner>/<repo>/actions/permissions --jq .enabled   # must print false
```
Verified `false` → write `target.actions: "disabled"` to state. The workflow files
stay in the repo; they are inert until go-live (see `workflows`). If the call fails
(no admin rights), `[ask:hard-stop]` park "disable Actions on `<repo>` (Settings →
Actions → Disable); the org's minutes are shared" and **continue** — it does not
block the migration, because the run must never depend on Actions. For
`deco-fresh` sources the repo is created by `deco-migrate`; apply this step as soon
as it exists, before its first push.

**Step 0c — can Studio see the repo?** A Studio project ("Novo projeto") lists only repos the
Studio GitHub App has been granted, and a repo created here is not granted until a person does
it. Right after the repo exists, `[ask:hard-stop]` park "grant `<owner>/<repo>` to the Studio
GitHub App (Studio -> Settings -> GitHub), then create the Studio project" (`kind: decision`)
and **continue**: it blocks the Studio project, not the migration. Say it in the final report
if it is still open.

- **TanStack**: scaffold by **copying the code** from `deco-sites/storefront-tanstack`
  (public) into the new repo — `git clone` it, copy the tree, re-init git and set
  the new remote. NOT `gh repo create --template`: copying its current `main` means
  each migration inherits the template's latest improvements.
  (Skip this entirely when the source is `deco-fresh` — `deco-migrate` scaffolds
  the target from the original repo in the `migrate-script` phase.)
- **FastStore v4**: scaffold by **copying the code** from `deco-sites/storefront-faststore`
  (the deco FastStore template — ships ui atoms/organisms, sdk, hooks, i18n runtime,
  section patterns, cms schemas, scripts, gates, so ports compose over real infra). It may be
  a private repository: the credential that clones it needs read access to it. Clone,
  copy the tree, re-init git, set the new remote. Then set the store via env
  (`VTEX_STORE_ID`, `VTEX_WORKSPACE`, `CONTENT_SOURCE_PROJECT`) — the source VTEX account is
  the `*.vtexassets.com` subdomain in `blocks.json`; locale/currency from the DOM. Replace
  the template's example brand theme + assets. Fall back to bare `vtex-sites/starter.store`
  only if the template is unavailable (ports come out monolithic). See
  `target-faststore-v4/SKILL.md`.
- **FastStore + decofile** (`faststore-deco-file`): scaffold by **copying the code** from
  `deco-sites/faststore-next-template` (Next.js App Router + `@decocms/nextjs`, no
  `@faststore/cli`/`core` — Deco CMS decofiles as the content source; commerce is
  ported per migration). Clone, copy the tree, re-init git, set the new remote. Then set
  `discovery.config.js`'s `api.storeId` (public, client-bundled — not a
  secret) to the source VTEX account. See `skills/target-faststore-deco-file/SKILL.md`
  for the full bootstrap, including the ADR on when this target applies vs
  `faststore-v4` — **don't guess between the two**, it's a discovery-time
  decision, not a migration-time one.
**Re-host the source platform's CMS images before cutover.** Banner and content
images authored in the old CMS often live on the old platform's asset host
(VTEX `vtexassets`), which goes away or stops being maintained with the old
store. Copy them to the target's storage (R2 for a Workers target) and rewrite
the CMS URLs. `r2.dev` public URLs are rate-limited — attach a custom domain to
the bucket before go-live, never ship `r2.dev` links.

Load skill `skills/target-faststore-v4/SKILL.md`, `skills/target-faststore-deco-file/SKILL.md`,
or `skills/target-tanstack-deco/SKILL.md`.

**`tanstack-deco` — two notes its (vendorized) playbook does not carry yet:**
- **Commerce backend.** Its `Commerce` block assumes VTEX (`@decocms/apps-vtex`).
  `[ask:contract]` The backend the NEW store runs on is part of the contract's target
  item: set `target.commerce` from it — on a replatform it is not prod's. When it is `nuvemshop`, also load
  `skills/knowledge/commerce/nuvemshop.md` and put its path in every `porter`/`fixer`
  brief's `References:`; `skills/knowledge/vtex/cart.md` and the VTEX invoke references then
  do not apply.
- **Package manager: the lockfile decides, not the README.** The template commits
  only `bun.lock` and its CI runs `bun install --frozen-lockfile`, while its
  README says `npm`. Apply `skills/migration-orchestrator/package-manager.md`
  right after the copy (via `runner`: install the frozen form, then build), and
  write `conventions.packageManager` to state.
- **`bun patch`es on `@decocms/*` are pinned to the exact version.** A patch
  file is keyed to `name@version`; a bump (or an install by the wrong tool resolving a
  newer version) silently drops it and the tests that depend on it fail far from
  the cause. Pin those packages exactly, and have every patch cite the upstream
  PR it backports so it can be deleted on the bump that ships it.

# Phase: discovery

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### discovery
Delegate to `scout` with `task: "full-discovery"`. Merge result into state.

**Read the intake first.** A UI wizard or the launcher (`parity migrate new`) may have
written `.parity/intake.json` beside `migration.json`: the answers to everything below,
given up front. Through `runner`, when the file exists:

```
parity intake validate .parity/intake.json --json
parity intake gaps .parity/intake.json
```

- **Invalid** (`ok: false`): treat the file as absent, say in one line what was wrong,
  and run discovery as written below. Never half-use a file that failed validation.
- **Valid**: `gaps` is the authority on what is still open. Every item in `answered` is
  **not asked**: its value seeds state (table below) and the contract message shows it
  as settled (`from intake`). Only items in `ask` go into the contract message.
  `sendContract: false` means there is no contract message at all (see the end of this file).
- **Record where each answer came from.** `state.intake = { path, confirmedBy }` and
  `state.provenance`, one entry per contract item: `"intake"` (taken from the file),
  `"chat"` (the user's reply to the contract message), `"detected"` (a fingerprint or
  the source ladder found it), `"default"` (a confirmed intake left it open and the
  documented default stood). A provenance entry is written when the state field is, never later.
- The intake never lowers a gate. The source gate, `source.snapshot` written once, and
  the hard-stop list below apply to an intake-seeded run exactly as to a chat-seeded one.

| `gaps` item | Intake field | Lands in |
|---|---|---|
| `kind` | `kind` | `state.kind` (default when open: from the fingerprint, provenance `detected` — `deco-fresh` → `framework`; `vtex-io`/`faststore`/`wake`/`salesforce-commerce`/`shopify` → `storefront-replatform`; nothing recognised → ask) |
| `upgrade-vtex-invoke` | `upgrade.vtexInvoke` (`keep` \| `v8`; only for `kind: framework-upgrade`) | `state.framework` run option; default `v8`, shown in the contract (`keep` vendors v7's VTEX handler and is rewritten over the client later) |
| `upgrade-content` | `upgrade.content` (`hosted` \| `bundled`; only for `kind: framework-upgrade`) | default `hosted`; without `DECO_SITE` + `DECO_SITE_TOKEN` the run continues bundled and parks the token as `[ask:hard-stop]` (`phases/framework-upgrade.md`) |
| `prod-url` | `site.prodUrl` | `source.prodUrl` (skips `find-prod-url`) |
| `design-mode` | `source.design.mode` (only listed when `source.design` is set; never defaulted) | `new-site` makes `prod-url` not applicable; `redesign` keeps it asked |
| `source` | `source.design` / `source.dir` (else `source.repo`) / `source.codeAccess` | `source.repo` / `source.confirmed` |
| `target` | `target.id` | `target.platform` |
| `target-commerce` | `target.commerce` | `target.commerce` (never defaulted on a `commerce-backend-swap`: still asked when missing) |
| `target-branch` | `target.branch` (only with an existing `target.repo`; never asked) | `target.branch`; absent: `parity/migration` (`phases/repo-setup.md`) |
| `hosting` | `target.hosting` (`start` \| `end`; only for a `tanstack-deco` target, not an upgrade) | `target.hosting`; default `start`. Either answer authorises `create-site:<slug>` for the slug in the contract line, at the moment it names (`phases/workflows.md`) |
| `stage` | `scope.stage` | `stage` |
| `milestones` | `scope.milestones` | `state.milestones` (default when open: the one `purchase` milestone, shown in the contract so the owner can edit it) |
| `pr-mode` | `scope.prMode` | `budget.stackPrs` |
| `fix-mode` | `scope.fixMode` | `qa.fixMode` |
| `pr-size` | `budget.maxPrFiles`, `budget.maxPrLines` | `budget.maxPrFiles`, `budget.maxPrLines` |
| `budgets` | `budget.fixRounds`, `budget.maxParallel`, `budget.tokens` (optional) | `budget.fixRounds`, `budget.maxParallel`, `budget.tokens` |
| `board` | `board.destination`, `board.org` | `board.destination`, `board.org` |
| `decision-policy` | `autonomy.mode`, `autonomy.decisions`, `autonomy.onDoubt` | `autonomy.*` |
| `authorized` | `autonomy.authorized`, `autonomy.hardStops` | `autonomy.authorized`, `autonomy.hardStops` |
| `done-when`, `measured-at`, `out-of-bounds` | `autonomy.doneWhen`, `.measuredAt`, `.outOfBounds` | `autonomy.contract.*` |
| `hunt-minutes`, `context-restart` | `autonomy.huntMinutes`, `autonomy.contextRestart` | `autonomy.contract.huntMinutes`, `autonomy.contextRestart` |
| `navigation`, `rendering`, `markup` | `scope.navigation`, `scope.rendering`, `scope.markup` (never asked) | `autonomy.contract.*`; absent `navigation`/`rendering` read as `as-source`, absent `markup` is no rule. `markup: as-source` tells every porter and fixer to keep production's HTML structure as an aim, never with extra code (`packages/parity/skills/dispatch/SKILL.md`, part `keep-markup`) |
| `merge` | `autonomy.merge` (`hub` \| `person`), `target.migrationOnly` (never asked) | `autonomy.contract.merge` `{by, repo, base}`; absent: a person merges. Only the hub conducts `hub`: it merges in code after review, QA and the build passed on the PR's head, never into an existing repository's default branch (`packages/parity/docs/hub.md`, "Who merges") |

**Route scope.** When the migrated scope is only some routes of a domain (a blog or landing
pages under one path while the rest is another stack's store), write the list ONCE, here, from the
source's routes and the intake, as production paths: `parity routes set --allow /x,/x/** --by
discovery --dir <target.dir>/.parity`. Show it on the contract's Scope line for the owner to
correct. The whole domain being the scope means no file at all: never write `allow: ["/**"]` to
mean "everything". After the contract this file is the owner's: neither you nor any agent edits
it (`parity routes` is the only writer), and every dispatch passes its path (`SKILL.md`, "Routes
discipline"). Capture, `run`, the checks, the crawls and the playwright hook all follow it.

**Site profile.** Write `siteProfile` once, from what the migrated SCOPE is, not from the host it
is served on. A blog, institutional pages or landing pages with no cart, checkout or product page
of their own are `content`, even under a store's domain with the store's header and footer.
Anything that sells is `commerce`. Base it on the source (sections, routes, loaders) and the
intake, and show it on the contract line for the owner to correct. `parity run` and the plan
capture read it instead of guessing from the page shell. On a blog under a VTEX store the guess
said `commerce`, and the run measured the purchase journey, PLP pagination and PDP for ten rounds.
On `content`, use no `purchase` milestone: the content pages are the milestone.

Fields with no question behind them today are seeded the same way: `source.stack` and
`site.brand`/`site.client` are hints for the report; `scope.milestones` (absent: the default purchase-journey milestone, shown pre-filled in the contract and listed by `parity intake gaps` as `milestones`; at the plan, `state.milestones` and `activeMilestone` are seeded from `parity milestones`, see `phases/pages.md`); `scope.pages` is the page order
(first entry = `currentPage`); `scope.cmsContent: false` skips the `content` phase and
`scope.catalog: false` skips `catalog`, each with its one line saying so;
`accounts.loginTest` goes to `state.accounts.loginTest` and is passed in every `qa`
dispatch (`create`: sign up QA accounts, `env`: credentials come from the environment,
`none`: no login flows); `target.repo` absent is not a question, `repo-setup` creates it.

**`kind` decides the shape.** `framework-upgrade` (a deco TanStack v7 site to v8, intake
`source.framework {name:"deco-tanstack", from, to}`) has code and a known target: the source
ladder runs for the repo and its snapshot as written, the target is `tanstack-deco`
`frameworkMajor: 8`, and `phases/framework-upgrade.md` replaces `transpile`/`porting`.
`[ask:contract]` `upgrade.vtexInvoke` and `upgrade.content` are asked in the single contract
message with their defaults (`v8`, `hosted`). `framework` (deco Fresh to deco TanStack) has code: the
source ladder below runs as written. `storefront-replatform` (a hosted storefront such as
VTEX IO Store Framework to FastStore or deco TanStack) often has none. `commerce-backend-swap`
keeps the storefront and changes `target.commerce` (and `catalog` applies when
`scope.catalog`). `new-site` has no prior storefront code we own: the source gate is
satisfied by the kind, and `site.prodUrl`, when given, is reference only.

**`source.codeAccess: "none"` is the user's own word for "no code"** (the wizard asked it).
Do not look for a repo and do not request one: set `source.confirmed: "live-only"`
(provenance `intake`), and the capture path is `parity capture` against the live site
(`source.kind: "live-only"`), exactly as a chat-confirmed live-only run. `codeAccess: "repo"`
with `source.dir` is a repo like any other. A `source.repo` next to `codeAccess: "none"` is
invalid and never reaches here.

**What the intake does not settle.** The source ladder below still runs, because the
fingerprint and the cut commit come from the code, not from the file. If the intake says
`codeAccess: "none"` and the fingerprint says `deco-fresh` (the code lives in deco's own
orgs), the intake does not settle `source`: that item is put back into the contract message,
loudly, with the evidence. For `vtex-io` / `faststore` / `wake` / `salesforce-commerce`
under `kind: "storefront-replatform"`, no code access is the expected case and stands.
`[ask:contract]`

**`source.design` set: a Figma file is the source.** The intake answers `source` with the design,
so there is no repo to find: set `source.kind: "figma"` and `source.confirmed: "design"`
(provenance `intake`), skip the source ladder and the cut-commit snapshot below (there is no
commit; drift for this migration is a new version of the file, which a person hands over and
`parity design import` + `parity design changes` turn into a list of changed nodes), and
load `skills/source-figma/SKILL.md`. The launcher already imported the file: through `runner`,
`parity design pages --dir .parity --json` must list at least one frame. Zero frames or no
`.parity/design/source.fig` is not a design: `[ask:contract]` ask for the file again, never go on
without it. `site.prodUrl` is absent on a new site (`mode: "new-site"`: `gaps` says `prod-url` is `notApplicable`; with no mode, `gaps` asks `design-mode` first) and
that is not a question: there is no prod to compare against, the design is the oracle, and
`reconcile` builds the plan with `parity design plan`. In `redesign` mode `site.prodUrl` is the
legacy site, reference only for content and behaviour the frames do not show. The target is always
the intake's `target.id`; a design never implies one. `[ask:judgement]` If the intake lists
`frames`, only those are in scope; otherwise every frame is, and a frame that is clearly a
component library page rather than a page is left out of the page list and recorded in the plan notes.

**Find the source repo before anything else — HARD GATE.** A migration that runs
`live-only` reconstructs every component from screenshots and a computed-style
subset. Doing that while the original implementation is on disk is the most
expensive mistake available in this whole flow, and it is invisible: the plan
just reads "Live site only (no source code)" and the run proceeds cheerfully.

1. Dispatch `scout` with `task: "find-source"` and `prod_url`. It sweeps sibling
   directories, tries `gh search repos` in the known orgs, and reads the live
   page's own tells.
2. **A candidate found → put it in the contract, do not assume.** `[ask:contract]`
   The path and what it was detected as are the source item of the run contract
   (section "Run contract" at the end of this file), not a question of their own:

   > Source: found `<dir>` (detected `deco-fresh`, 137 sections, 1217 CMS blocks).
   > `[use it / wrong repo / live-only]`

   On "use it": set `state.source.repo` and pass `--source <dir>` to
   `parity migrate` in `reconcile`.

   **Then record the cut commit — before any porting, in the same turn.** The
   store keeps shipping while the migration runs, often for weeks, and at the
   end its changes have to be brought over (`source-drift`). That is only
   possible if we know which commit we started from. Via `runner`:

   ```
   git -C <dir> fetch --quiet
   git -C <dir> rev-parse HEAD
   git -C <dir> rev-parse --abbrev-ref HEAD
   git -C <dir> rev-list --count HEAD..@{upstream}
   git -C <dir> status --porcelain
   ```

   Write `state.source.snapshot = { sha, branch, recordedAt, dirty }`.
   - **Already set? Leave it.** A resume that finds a newer HEAD must not
     "refresh" it — that silently discards everything between the real cut
     and now. `snapshot` is written exactly once per migration.
   - **Behind upstream** (count > 0): `[ask:judgement]` record the local HEAD with
     `behind: <count>` and put the count in the contract message. Recording the
     older commit is the conservative cut: `source-drift` diffs from it, so the
     commits in between are caught later instead of being skipped. Never `pull` or
     merge in the user's source checkout to "fix" it.
   - **Dirty**: record `dirty: true` and say so in the contract message — uncommitted
     changes in the source are not captured by a SHA, so they cannot be reconciled
     later.
   - **`live-only`**: there is no commit to record. Say it out loud: drift for
     this migration can only be caught by re-capturing prod, never by diff.
3. **Nothing found → say what was searched, then continue.** `live-only` is a
   legitimate answer — plenty of migrations genuinely have no source. It is only
   a failure when nobody looked. The plan records `source.searched` so the
   decision is auditable later. The exception is an owner who said there is no
   code (`codeAccess: none`, or `live-only` answered): then nobody looks, and
   `searched: []` is recorded with `source.notSearched` saying why.
4. `state.source.repo` is what every later `porter` dispatch passes as
   `source_dir`. Leaving it null when a repo exists silently downgrades every
   port in the run.
`[ask:contract]` The output target — `tanstack-deco` / `faststore-v4` — is the target
item of the contract. State the tradeoff in the contract message: **`tanstack-deco` renders standalone from props/loaders (a blind live-only
migration is viewable end-to-end); `faststore-v4` builds AND runs locally from code
(`faststore dev`), but real page CONTENT is coupled to the client's VTEX account —
uploaded via the Content Platform (`vtex content` / `yarn cms:content`; Headless CMS
`cms-sync` is legacy) + a `faststore` custom app on the orderForm. Preview real
content locally via `/api/preview` against a CP branch.** For a no-account/live-only
migration, faststore-v4 yields buildable, locally-runnable code but no real content.
See `skills/target-faststore-v4/SKILL.md`. Set `source.prodUrl` if not found automatically. `[ask:contract]` `target.dir`, when it does
not resolve from `cwd` and `--target-dir` was not passed, is asked in the contract
message — guessing the candidate
repo writes work into the wrong tree. **If the candidate repo does not exist yet,
that is normal and NOT a question for the user here** — leave `target.dir`/
`target.repo` null and let `repo-setup` create the repo (step 0 there). Never
invent a bare local dir to move on: a tree with no remote scaffolds fine and then
dies at the first `gh pr create`, six phases later.

**Source repo — HARD GATE. Do not leave `discovery` with `source.confirmed: null`.**
Run the source ladder in `skills/migration-discovery/SKILL.md` all the way to the
end, rung 5 included: fingerprint the live site, check `target_repo_dir`, check
`--source`, scan the siblings of `target.dir` via `runner`, search the remote, and
then ASK — `[ask:contract]`, in the contract message. `live-only` is a DEGRADED MODE the user opts into in writing, never a
fallthrough — in it every component is reconstructed from screenshots and computed
styles, so spacing, grid, breakpoints and class names are all guesses, and the
`triage → fix` loop converges on "close" instead of correct.

If the fingerprint says `deco-fresh` / `vtex-io` / `faststore`, **say so LOUDLY
before offering live-only**: the code exists, and proceeding without it is a choice
someone is making, not a fact about the world. Quote the evidence (`island-*.js`,
`_frsh`, `__RUNTIME__`) so the user can see why you are sure.

**FastStore v4 prod.** `#__next` + `data-fs-*` attributes + `/_next/data/…json`
requests + VTEX Intelligent Search GraphQL (`ClientProductGalleryQuery`,
`ValidateCartMutation`) is a FastStore v4 storefront. Record it as its kind —
`source.liveKind: "faststore"` with that evidence — even when the repo is never
found and the user confirms `live-only`: `source.kind` says what is on DISK,
`liveKind` says what the store IS, and a run that only wrote `live-only` lost
the second. Then load `skills/source-faststore-v4/SKILL.md` and put its path in
every `porter`/`fixer` brief's `References:` next to the target playbook. The CLI has no `faststore-v4` source kind: do not pass
`--source-kind faststore-v4` to `parity migrate` (it exits 2); the bundle's
`stack.frontend: "faststore"` is the CLI-side record.

If the user does not confirm the contract, STOP the migration and say why: no
contract, no run. Advancing on silence
is the exact failure this gate exists to prevent: a full session spent
reverse-engineering geometry from screenshots while the source repo sat one
directory up from the target.

**Board destination.** `[ask:contract]` Where the per-page kanban goes is a contract item — `terminal` (default)
or `studio`, which mirrors one card per page into the client's deco Studio task
board so they can watch progress without reading a terminal. Set
`state.board.destination`.

**Column automations.** When the Studio project's `in_progress` column has an
automation that starts a Studio agent, `parity studio take` refuses by design and
the card stays in `todo` while a parity fixer works, so the board misreports. When
the user picks `studio`, ask in the same confirmation: "this board's columns start
agents; turn them off for a parity-driven run?" and record the answer in the run
contract. A board left as is gets a note in the final report.

Choosing `studio` needs a Studio login, and nobody has to mint or export a token.
`parity` reads the session the Studio CLI saves, so the user runs **once per
machine**, in their own terminal:

> `bunx decocms auth login`

(`decocms`, not a bare `deco`: that is often the legacy `deco-cli`, whose session
Studio rejects.) **The org comes from the URL path**: the task board tools take no
org parameter. When the login belongs to exactly one org, nothing else is needed.
With several, set `PARITY_STUDIO_ORG=<slug>` for the runner's commands. If a deco
Studio MCP connector is available in the session, `ORGANIZATION_LIST` gives the
slugs to offer; with several and none named, `[ask:judgement]`: continue in `terminal`
and park the org question. Record it as `state.board.org`.
`PARITY_STUDIO_URL` + `PARITY_STUDIO_TOKEN` still override the session (CI, or
another org's token) and win over `PARITY_STUDIO_ORG`; parity warns when the two disagree.
If the runner's shell exports a stale `PARITY_STUDIO_URL`, unset it for the run. Never ask the user to paste a token into the chat. If there is
no session, `[ask:hard-stop]` (a login only a person can do) park it as a `credential`
question, continue in `terminal` and nothing else is blocked: a board is reporting, never a
prerequisite.

**PR mode.** `[ask:contract]` Merge vs stack is a contract item. If the user asked to stack fixes, review one combined preview, or
not auto-merge, set `budget.stackPrs: true` (see `fix` / `stack-review`).
Otherwise leave it `false` (merge mode). When unsure and the user mentioned
"preview with all fixes" or "don't merge", pick stack.

**PR size.** `budget.maxPrFiles` (25) and `maxPrLines` (800) cap a PR, generated
files excluded. Set them to `null` only if the user asks. The fixer reports
`oversize` instead of opening a PR past the cap, and a fix round never appends
to an open PR of another topic.

### The site index — start it, do not wait for it

Discovery captures only the **core pages** (home, one PLP, one PDP, search, cart when the site
has one) so the run starts at once. Everything else on the site is mapped by a background
crawl, one per migration, that never blocks a phase:

1. Right after the run contract is confirmed (or, on a supervised run, after the capture),
   through `runner`, detached (it is a long job; never watched by an agent):
   ```
   mkdir -p <target.dir>/.parity/jobs; nohup parity site index --dir <target.dir>/.parity --prod <source.prodUrl> --rate 6 --parallel 1 > <target.dir>/.parity/jobs/site-index.log 2>&1 & echo $!
   ```
   Record `state.siteIndex = { pid, log: ".parity/jobs/site-index.log", startedAt }` and emit
   `site-index-start`. **No `.parity/*.pid` file and no `state.catalog.job`**: the loop hook reads
   those as "work in flight" and would never restart the context while the crawl lives.
2. It writes `.parity/site-index.json` incrementally and emits `index-progress {scanned, total,
   located, unseen}`; it merges page->component edges and each component's `reach` into
   `migration-plan.json` on its own, additively. You do nothing with it between rounds.
3. It is polite by construction (6 pages/min default, 1 page in flight, robots.txt honoured,
   never logs in). Do not raise `--rate`/`--parallel` without the owner asking.
4. **Components it has not found yet are not "absent".** Only after `index-complete` does the
   plan's `legacyCandidates` (`parity site index --status`) name components no page renders.
   Those go to the owner as candidates for `vanished`/`skipped`; never decide them here
   (`as-is`/`upgrade`/`vanished` stay the user's, or the delegated policy's, recorded call).

**On resume** (`/parity:resume` step 4, before dispatching): `runner` runs
`parity site index --dir <target.dir>/.parity --status`. `started: false` and the phase is past
discovery: start it as in step 1. `running: false` with `complete: false`: start it again with
the same command, **always with `--prod <source.prodUrl>`** read from `state.source.prodUrl`
(it resumes from the file and merges sitemap changes into the queue; a second start while one
is live exits 3 and touches nothing). `running: true`: do **not** restart it, even if `scanned`
looks flat. `running: true, stuck: true` (no heartbeat for 15+ min or 3 flush gaps; `unknown: true` means no heartbeat could be read, not healthy): report it to the owner and
`--stop` it (SIGTERM, then SIGKILL after 20 s if it is hung); restart only once `--status` says `running: false`. `complete: true`: leave it. **At `done` / go-live**: `runner` runs
`parity site index --dir <target.dir>/.parity --stop` first, so no detached job outlives the run.

### Run contract — the one confirmation

The last step of `discovery`, and the only time an autonomous migration asks the
user anything. Skip it, and ask nothing, when `state.autonomy.confirmedAt` is already
set (a resume): the contract holds.

**An intake can be the confirmation.** When `gaps.sendContract` is `false`, a person
already confirmed the contract summary in the UI (`autonomy.confirmedBy`: who and when,
written by the UI or the launcher, never by an agent): write the answers by the table
above, apply the documented default to every `defaulted` item (provenance `"default"`),
set `autonomy.confirmedAt` to `confirmedBy.at` and keep `confirmedBy` beside it, emit
`phase-change` and carry on in the same turn. When `confirmedBy` is absent, or `ask`
still has an item (a confirmed intake with no source answer asks exactly that one line),
send the message below limited to the `ask` items, with the answered ones shown as
settled; the user's reply is what sets `confirmedAt`. Never invent a `confirmedBy`. The full table, the `autonomy` block and the
meaning of `delegated` / `owner` are in the skill, "Run contract"; this is the
procedure.

1. **Gather before asking.** Everything above has run: the source ladder, the
   fingerprint, the target candidate, `parity migrate`'s inventory when it is cheap
   to get (or its absence). Do not send the contract with a hole that one more
   `scout` dispatch would fill.
2. **One message**, in the user's language, each line with its default, ending with
   the one thing to answer:

   > Run contract for `<host>` → `<target>` (`<commerce>`):
   > - Source: `<dir>` (`deco-fresh`, cut at `<sha7>`, `behind: N`, `dirty: false`) — or `live-only`
   > - Target repo: `<owner>/<slug>` private, created from `<template>` (authorised: `create-repo:<owner>/<slug>`)
   > - Deploy: the repo is born with deploy — I create the site `<slug>` on the deco control plane (org `<org>`) during `workflows`, so every push to `main` deploys and each PR gets a preview (authorised: `create-site:<slug>`). Or `end`: I create it only at go-live and measure on the dev server until then.
   > - Scope: stage `pages`, starting at `/`; fixes merge into `main` after review + QA + security; fixer: `plugin`
   > - Routes: `<allow list>` (production paths; nothing else is visited, crawled or judged) — or `whole site` when there is no file
   > - Done = parity ≥ `<target>`, no benchmark regression, `qa-sweep` run, `source-drift` reconciled (the sources of the pre-go-live verification), readiness passing. I never run a deploy (a merge to `main` triggers the control plane's own build, as before).
   > - Budgets: `<fixRounds>` fix rounds, `<tokens or "no">` token ceiling, `<maxParallel>` agents at once, PRs ≤ `<files>` files / `<lines>` lines
   > - Measured at: candidate `<dev server | PR preview>`, prod `<prodUrl>`
   > - Out of bounds: deploys, publishing CMS content to production, domains, deleting anything, `<anything you name>`
   > - Judgement calls (`as-is` / `upgrade`, spec vs prod): `[delegate to me, conservative | I decide, park them for me]`
   >
   > Reply `ok` to start and I will run until done (questions I cannot settle are
   > parked in `.parity/questions.jsonl`; answer them any time with `/parity:decide`),
   > or change any line.

3. **On the reply**, write the answers into the fields the skill's table names and set
   `autonomy.confirmedAt` to now. `ok` accepts every default. A changed line replaces
   its default; "supervised" or "ask me at each step" sets `mode: "supervised"`
   (and the run is today's: no loop, questions asked inline).
4. **Authorised actions are literal.** `create-repo:<owner>/<slug>` covers exactly that
   repo; a different name, org or visibility is a hard stop again. A hard stop the
   user did not pre-approve is parked when it comes up, never asked on the spot.
5. Emit `phase-change` to `reconcile` and continue in the same turn.

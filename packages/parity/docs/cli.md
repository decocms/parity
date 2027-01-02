# CLI reference

| Command | What it does |
| --- | --- |
| `parity run` | Full comparison run between two URLs |
| `parity pr` | CI/CD entry point: PR-preview vs prod, emits Markdown comment |
| `parity audit` | Single-site absolute audit (console + vitals + SEO + images) |
| `parity e2e` | Single-site functional end-to-end: all flows + all checks |
| `parity sweep` | Monthly QA sweep of one site: bounded whole-site crawl + all flows + logged-in area + adversarial probes + checkout to Pix; trend vs the previous sweep; cards on the Studio board (`sweep file`); control-plane cron payload (`sweep schedule`) |
| `parity qa file` | File any list of findings (`Issue[]`) as Studio board cards through the same core as `sweep file` (card review, grouping, evidence, regression specs, update instead of duplicate), without a summary card — a migration's triage and pixel-gate findings. With `--dir` on a migration whose contract keeps its cards off Studio (`board.destination` is not `studio`; with none recorded, when there is no login), nothing is sent: the findings are counted against the migration's own queue, and the JSON says `board: "queue"`. See [`sweep.md`](./sweep.md#one-qa-two-modes) |
| `parity qa init --kind <profile> [--url <prod>] [--cand <url>] [--site commerce\|content] [--pages "/,/p/x"] [--target <score>] [--dir .parity] [--force]` | Start QA of a site no migration orchestrates: writes `<dir>/qa.json` and nothing else. Never `intake.json` (read, written or overwritten, `--force` included): that is a migration's contract, and discovery must never read a QA dir as one. The profile (`--kind`, a profile id or its intake `kind`) is the owner's answer: without it the command asks on a terminal and refuses elsewhere. `--site` (store versus content) is the owner's answer too: only `--site content` drops login, checkout and the purchase journey; without it the home page is read and recorded as `siteSuggestion`, which changes nothing. `--pages` is normalised and de-duplicated (`/a` and `/a/` are one page). `--target` has no default and refuses anything but 0-100 (an empty value is an error, not 0). `--cand` ties runs to that candidate (required for `new-site`); without it, a single-site sweep cannot be attributed. Refuses a dir that holds a `migration.json`; `--force` replaces `qa.json` and drops its attestations and milestones. `parity readiness --dir <dir>` then judges standalone (see [qa-profiles.md](qa-profiles.md)) |
| `parity qa milestone <id> [--pages <list>] [--flows <list>] [--name <text>] [--target <score>] [--remove] [--dir .parity] [--json]` | Add, change or remove one milestone in `qa.json` (`milestones`: `[{id, name, pages, flows, target?}]`, the intake's shape). Edits only that field, never the rest of the contract or its attestations, and through the strict schema: an id must be letters, digits, `.`, `_` or `-` (it is what `qa run --scope` takes), ids are unique, a milestone names at least one page, and an empty list is no milestone (the last `--remove` drops the field). `--pages` is required to create and replaces the list when given (paths normalised like `pages`); `--flows` replaces the list (`""` for none) and takes only the flows readiness judges, `purchase-journey`, `login`, `checkout` (any other name would be judged by nothing, so the milestone would read without it: refused, here and by the schema); `--name` defaults to the id. A path `qa.json` does not list, or a page kind (`home`, `pdp`: needs a plan), is accepted and said: every reader reports it as `missing`, never drops it. In standalone QA these come before `intake.json` in `parity milestones`, `parity readiness --milestone` and the hub: the first one written hides the intake's milestones and the last one removed brings them back, and the command says so. Exit 2 in a dir with a `migration.json`, with no or an invalid `qa.json`, or on an invalid edit (nothing written) |
| `parity qa cards sync [--dir .parity] [--timeout 60] [--json]` | Read the Studio board (read-only) and write the cards of this QA's candidate into `<dir>/queue-sync.json` (`observed` rows plus a `board` record: `syncedAt`, `ok`, `site`, `read`, `matched`, `unattributed`, `otherHosts`, `filed`, `error` cut to 240 chars), which standalone readiness's `cards` item then reads. Only cards carrying the marker `parity sweep --board` / `parity qa file` write for the candidate host are read; marked cards of other hosts (`otherHosts`) and cards with no marker are counted, never attributed. Cards filed from now on also carry the finding id (`<!-- parity-finding id=… -->`), so a card-review rewrite still matches its finding when filed from the same run (the id alone, from another run, never dismisses a finding: ids are check + page). Every attempt is recorded, a failed one too, so readiness reports the failure instead of falling back. Exit 0 the board was read (an empty board too), 2 it was not (no `qa.json`, no `candUrl`, a dir holding a `migration.json`, no Studio login, an error, or no answer within `--timeout` seconds). See [qa-profiles.md](qa-profiles.md#board-cards) |
| `parity qa attest <item> --by <who> --note <text> [--dir .parity]` | Record in `qa.json` that a person checked a readiness item no run can judge for this profile (`human attestation` in [qa-profiles.md](qa-profiles.md), e.g. `checkout` for `platform-change`). Refused for an item a run judges, for a `qa.json` with no `candUrl`, and for a `--by` or `--note` under 3 characters. The attestation records the candidate's host (and port): if `candUrl` changes, readiness no longer honours it (`unknown`, redo `qa attest`). Readiness then shows a pass naming who, when and the note |
| `parity qa show [--dir .parity] [--json]` | The one reader of `qa.json` (registered in the state layout): prints it validated; exit 2 when absent or invalid, listing every error |
| `parity qa run [--dir .parity] [--output <dir>] [--scope <paths\|milestone>] [--no-sweep] [--step-timeout <min>] [--dry-run] [--json]` | Measure and judge a standalone QA in one go. Reads `<dir>/qa.json`, runs what the profile says (`parity run` of prod against the candidate, or `parity e2e` of the candidate for `new-site`; then `parity sweep` of the candidate when the profile has one, never filing cards; when a `board` record from `parity qa cards sync` exists it re-reads the board after the steps, a failed re-read being a step error), writes `<dir>/readiness.json` (the reading plus which steps ran) and exits with `readinessExit` of the same reading `parity readiness` gives: 0 ready, 1 something fails, 2 something could not be judged. It never decides pass or fail itself: runs are read back through `qa.json`, so a run of another site, prod against itself (`candUrl` == `prodUrl` is refused up front) or one that compared too few pages counts for nothing, and an item no run covered stays `unknown`. A step that throws, a step still not back after `--step-timeout` (default 90 min each, must be above 0; abandoned, what it left on disk is judged), or a step that returns without writing a new report (a pre-flight that failed, a candidate that was down, a run directory created and left without its report.json) is recorded as an error, and so is an item that passes on a run this command did not write (a fresh run that skipped a page leaves `cards`/`score` reading an older one; with `--scope` or `--no-sweep`, the items those steps would refresh read older runs too): the exit is never 0 and `readiness.json` is never `ready` (`qaRun.state: "incomplete"`), whatever older reports on disk say. While it runs, `readiness.json` reads `qaRun.state: "running"` with `ready: false`, so a process ended by a runner's own watchdog never leaves the previous run's verdict in place. The runners read this QA's `<dir>` (plan, `routes.json`) rather than the current directory's `.parity/`, and `run` gets `qa.json`'s site kind and the step budget as its own `--timeout`. `--scope /,/p/x` takes site paths (no URL, host, query, glob, `a->b` or file; anything else exits 2 before a browser starts): it narrows `run` to those pages and skips the sweep; refused for `new-site`. `--scope <id>` takes one milestone (`parity milestones`, `qa.json`'s first): `run` gets the `qa.json` pages it resolves to, readiness is judged scoped to its pages and flows (as `readiness --milestone`), and what it names that resolves to no page (a page kind, a path `qa.json` does not list) is reported in `qaRun.milestone.missing` and keeps `cards`/`coverage` from passing over it, never dropped; an unknown id, or a milestone that resolves to no page, exits 2 before a browser starts. A milestone scope never closes go-live: the score needs a run of every `qa.json` page and the sweep is skipped, so the run ends `incomplete` and never exits 0 (2 is expected, 1 if something fails), which the command says. `--dry-run` prints the plan and runs nothing. Exit 2 with no run for an absent or invalid `qa.json`, a dir holding a `migration.json`, or a `qa.json` with no `candUrl`. Profile limits the commands cannot express are printed as `not applied`. See [qa-profiles.md](qa-profiles.md#running-it) |
| `parity qa profiles [--md\|--json]` | The QA profile table (which modules, flows and readiness items apply to each kind of migration). `--md` prints [qa-profiles.md](qa-profiles.md), which is generated from it and checked by a test |
| `parity journey` | CI-friendly: only the purchase journey, with JUnit / GitHub annotations |
| `parity vitals` | Crawl N pages, compare Web Vitals prod vs cand — **via Lighthouse by default** (Slow 4G + 4× CPU, matches PageSpeed) plus its actionable opportunities. `--no-lighthouse` uses the fast unthrottled collector. `--psi` reads PageSpeed Insights instead (see below). |
| `parity benchmark` | User Navigation Benchmark: warm before/after story (home → PLP → paginate → PDP → shelf), single shareable HTML |
| `parity cache` | CDN cache analysis, opportunities, request categorization. `--limit <n>` caps pages crawled from the sitemap |
| `parity cache probe` | Cand-only probe: which decorations break the worker's cache key, which routes never cache, loader entry size. `--limit <n>` caps routes in the HTML phase. The loader phase calls `/deco/invoke`, which deco v8 does not serve: `--cand-major 8` (or a 404 on `/deco/meta`) skips it as `loader-cache-size: skipped` with the reason, never as a pass. `parity cache-gap` is a deprecated alias |
| `parity loadtest` | Constant-arrival-rate HTTP load (no browser) over sitemap paths, rotating device UAs so every cache segment is warmed; latency, status mix and hit rate per segment / device / path kind ([below](#parity-loadtest--throughput-and-per-segment-warmup)) |
| `parity serve` | **Deprecated.** Local HTTP server for a run directory; it existed for the report's Side-by-side tab, which moved to `parity cockpit`. Use `parity report <runId>` to open a report |
| `parity report` | Open a saved run's HTML report (`<runId>` or the run directory), rendering `report.html` from `report.json` first if the run has none. With `--section <name>`: extract one tab to stdout. With `--deck`: render the presentation deck instead |
| `parity baseline diff` | Compare a run against a saved baseline. `parity compare` is a deprecated alias |
| `parity baseline` | Manage baselines (`set`, `list`, `diff`, `unset`) |
| `parity accept` | Record findings the USER accepted as-is (`add`, `list`, `remove`) — out of the headline score, kept in `rawScore` ([below](#accepted-findings-parity-accept-481)) |
| `parity replay` | Re-run the checks on a `--record` recording with no browser; `--expect` / `--update-expected` pin the outcome in `expected.json` ([below](#parity-replay--re-run-the-checks-on-a-recording)) |
| `parity list` | List saved runs |
| `parity list modules` | List the 8 selectable check modules (`--only`/`--skip` targets), with `--json` |
| `parity check` | Run a single check (`<name>`) — skips sitemap + LLM aggregation; sub-10s loop |
| `parity check content-freshness` | Is the candidate serving the CMS content on the repo's main? Read-only; run it instead of a deploy or `sync:kv` ([below](#parity-check-content-freshness--served-cms-content-vs-main-484)) |
| `parity console` | Sub-10s capture of console errors/warnings + network failures for one URL |
| `parity html` | Dump page/selector HTML or unified diff prod×cand (prettier + jsdiff). Resolves deferred (htmx `hx-get` + `intersect`/`revealed`/`load`) sections first so they are not placeholders; `--no-resolve-deferred` keeps the raw load. Inside a migration a clean read of production is reused for 15 minutes, said on stderr and in `reused`; `--fresh` reads it again |
| `parity css-modules` | Scan a FastStore/CSS-Modules source tree for module classes passed as literal strings (`"a--half"` instead of `styles["a--half"]`) — silently dead styles. Exit 1 on findings, 2 when nothing was scanned |
| `parity css-trace` | Which CSS rules apply to an element, numbered in the order the cascade applies them (the element's `style` attribute after its rules, then its ancestors' rules), and per property the declaration that **wins** it (`Wins:`; `winners` in `--json`): the last one, `!important` first, the element's own before its nearest ancestor's. `--filter` names the properties; one no rule declares is said with its computed value. Single URL, or prod×cand with a computed-style diff |
| `parity heatmap` | Is the candidate PIXEL-IDENTICAL to prod — `identical` / `differs` / `inconclusive`. Zero tolerance, every viewport, no LLM, no flag to loosen it; `--golden <dir>` reads prod's frames from a recording ([below](#parity-heatmap--the-zero-tolerance-gate), [`--golden`](#--golden-on-section-heatmap-and-locate)) |
| `parity section` | Focused prod×cand diff of a section: HTML + screenshot + computed styles, plus an opt-in numeric box-tree diff (`--box-tree`). `--all` turns on every facet (box-tree + heatmap + CSS source + LLM-ready Markdown prompt) — `parity fix` is a deprecated alias for `section --all`. `--task <dir>` takes the prod/cand pair, page and exact frame size from a cockpit task. `--golden <dir>` reads prod's HTML facet from a recording ([`--golden`](#--golden-on-section-heatmap-and-locate)) |
| `parity ab-detect` | Is prod A/B-testing a component? N fresh sessions, a structural hash of `--selector` (or the page) per session, plus the experiment signals each saw. Exit 0 no A/B, 1 A/B detected or possible (same structure, differing signals), 2 inconclusive ([below](#prod-runs-an-ab-test-parity-ab-detect---prod-cookie-487)) |
| `parity consent-detect` | Which one cookie or localStorage entry keeps the consent banner of `--url` away, proven on fresh visitors, for `--consent`. Exit 0 proven, 2 not (with the reason). See [Captures without the tag manager](#captures-without-the-tag-manager-and-with-the-consent-given---block-tags---consent) |
| `parity nav-modes` | How links navigate on a live site, route by route: `spa` (the page changes in place) or `reload` (the document loads again), measured with real clicks in one browser. Routes are the plan's pages in scope with no recorded `navigation` (`--dir`). A `reload` is believed only when a second click, after a longer wait, says it too. A route with no link to it, or whose click proved nothing, takes the mode of its kind when every measured page of that kind agrees (never for `other`); else `mode: null` with the reason. Options: `--url` (required), `--only <paths>`, `--viewport`, `--json` `{url, routes: [{path, kind, mode, reason}], known, of}`; exit 2 when no route has a mode |
| `parity pair` | Given one element on one side (`--selector`, `--side prod\|cand`), find the same element on the other side — the cockpit's click-to-pair engine. Prints a reload-stable selector for both, the match method (text/image/position) and both boxes; exit 2 on no match or an ambiguous one (`--viewport`, `--json`) |
| `parity ios` | Render in REAL Mobile Safari (Xcode iOS Simulator): one page (`--url`) or prod × cand (`--prod`/`--cand`, or `--task <dir>`) with a pixel diff; `--selector`/`--cand-selector` scroll the element into view first (`--device`, default "iPhone 17"). Boots the Simulator if needed and shuts down what it booted. Exit 2 when Xcode is missing or an element was not found — nothing measured, never a pass |
| `parity scenarios` | The environment scenarios a run can be asked for (slow network, low power, in-app browsers, return visit, keyboard, accessibility tree) and the device-only ones that are a guided checklist (VoiceOver, iOS Low Power Mode). `--md` prints the table in [scenarios.md](./scenarios.md), `--json` the list |
| `parity qa checklist init\|add\|list\|record` | The QA checklist ([qa-checklist.md](./qa-checklist.md)): everything a person checks, by section (pages, features, third parties, forms, SEO, performance, security, device-only scenarios), with evidence in `.parity/qa/checklist.json`. Items backed by checks show the newest run's verdict as a suggestion, never as the status. `init` never overwrites a verdict; `partial`/`fail`/`blocked` need `--note`. Once started it is the go-live item `qa-checklist`; `feature-checkout` done is the `checkout` attestation a QA profile may require |
| `parity states` | Compare a component's interactive states: declared motion (transitions, animations, `@keyframes`) + hover effects, prod vs cand |
| `parity bench` | Compare ONE component in isolation at a harness route, same props both sides |
| `parity locate` | Where is this element on each side? Finds it by label or text, prints the node each side matched, refuses when either side is ambiguous (`--label`, `--viewports`); `--golden <dir>` reads prod's box tree from a recording |
| `parity variance` | Compare two or more runs of unchanged code: is a score change attributable to the code? |
| `parity eval score\|report` | Measure two agents on the same fixed tasks ([eval.md](./eval.md)). `score <task> --commit <sha> --side <name>` builds, serves and scores one finished commit against the task's frozen production, and fails one that proxies, embeds or pastes production; exit 0 pass, 1 fail, 2 inconclusive. `report` gives median, spread, cost per page that reached the target, and the decision. Runs no agent and calls no model |
| `parity milestones` | What ships first, resolved to plan page paths: `state.milestones`, else (standalone QA, no `migration.json`) `qa.json` `milestones`, else intake `scope.milestones`, else the default purchase journey; unmatched entries listed as `missing`; an invalid `qa.json` is reported (`qaInvalid` in `--json`), never a silent fall-back to the intake ([below](#parity-milestones--what-ships-first)) |
| `parity deps [--dir .] [--json]` | In a `tanstack-deco` target, after an install: are `@tanstack/react-router`/`react-start` at least what the installed `@decocms/tanstack` is built against (its devDependencies)? Older builds fine and 500s every page at runtime. Exit 0 aligned, 1 drift (prints the `bun add` fix), 2 cannot tell |
| `parity routes show\|set\|add\|remove` | The migration's fixed route allow-list (`.parity/routes.json`, production paths; opt-in). `show --preview` lists which plan pages and already-seen routes the list keeps and drops; every edit logs `routes-changed {by, from, to}`; invalid file or empty `allow` exits 2 ([scope.md](scope.md)) |
| `parity capabilities [set\|enable\|disable]` | What this migration turns on and off (`.parity/capabilities.json`; opt-in). Without the file the defaults come from `siteProfile` and the intake. `--json` lists the checks and agents each capability owns; turning one off needs `--reason`; every edit logs `capabilities-changed {by, from, to}`; an invalid file or unknown capability exits 2. `run`, `e2e`, `sweep`, `check` and `readiness` leave out what is off and list it as excluded with its reason, never as a pass; the hub's dispatch refuses an agent that is off; the plugin's does not read it yet ([capabilities.md](capabilities.md#what-off-does)) |
| `parity readiness` | Is the migration ready to go live, from files on disk: eleven items `pass\|fail\|unknown` (including `coverage`: every plan page compared on both sides or waived), `unknown` never a pass; `--cutover` also judges the checklist's cutover items (the gate for done): go-live notes left in `migration.json`, or a `migration.json` that cannot be read, keep `cutover` `unknown` (exit 2) until every note is moved and the key deleted, and with nothing noted anywhere the `--json` field `cutoverNote` says so (see [qa-checklist.md](./qa-checklist.md#cutover-items)); `--milestone <id>` judges only that milestone's pages and flows (site-wide items stay, marked); `--json`; exit 0 ready, 1 fails, 2 could not judge ([hub.md](hub.md#what-it-can-change)). Items of a capability that is off are listed under `excluded` with the reason and hold nothing back ([capabilities.md](capabilities.md#what-off-does)). **Standalone QA:** with no `migration.json` and a `qa.json` (`parity qa init`), the profile decides which items apply. Items it turns off are listed under `excluded` (id, label, reason) and are never in `items`, never a pass; `ready` also needs a result item (`score` or `cards`) and a flow item judged. Every item reads only runs of the prod and (when named) candidate in `qa.json`: a run of another store in the same output dir is ignored and counted in the detail. `cards` reads the Studio board once `parity qa cards sync` has (open high/critical cards of the candidate fail it; a high finding of the newest run whose card went `done`/`merged` before the run started fails as a regression, after it is `unknown` until a run verifies the fix, `archived` is final; `unknown` when the last read failed, was of another candidate, is older than the newest run or than 48 h, or misses a high finding of the newest run; a board with no card of the site passes only on a run with no high finding, saying so), and until then the high/critical findings of the newest run that compared every `qa.json` page (labeled provisional: run findings, not board cards), `drift` is excluded (no source repo or cut is recorded; see [qa-profiles.md](qa-profiles.md#drift)), `qa-sweep` the sweep report's medium-and-up findings (an empty queue proves nothing here), `score` uses `qa.json`'s `target` and a run that compared every listed page; an item marked for human attestation is `unknown` until `parity qa attest`. Runs are read from whichever of `<dir>/parity-output` and the `parity-output` next to `<dir>` holds this site's newest run (the other is reported as `standalone.alsoFound`); `--output` picks one. An invalid `qa.json` is one `unknown` item naming its errors (exit 2), never skipped. `intake.json` never switches the mode (with `--milestone`, milestones come from `parity milestones`: `qa.json`'s own `milestones` first, then the intake's, resolved against `qa.json`'s pages), and a migration is unaffected |
| `parity drift` | How far has the SOURCE repo moved since the migration cut / last reconcile? Commits + changed files grouped by path as JSON; exit 0 none, 1 drift, 2 could not tell ([below](#parity-drift--what-did-the-source-ship-since-the-cut)) |
| `parity gate` | Pre-commit regression gate: did this change break a page that was fine at the last accepted state? One load per page x viewport against the candidate's OWN baseline (`gate-baseline.json`); exit 0 no regression with at least one page compared, 1 regression, 2 could not judge ([below](#parity-gate--did-this-change-break-a-page-that-was-fine)) |
| `parity probe` | Read ONE page, fast, print only what was asked (a short answer; the full JSON in a file, or `--json`): section heights, WHICH links / images / text differ, console and requests by pattern, an element's box and style, whether a click lands. The replacement for a throwaway browser script ([below](#parity-probe--one-question-one-page-seconds)) |
| `parity state get <name>` | The one reader for migration data that has no dedicated command: ONE registered `migration.json` key (never the whole ~200 KB file), `intake.json`, `rounds/handover.md`, or `events.jsonl` filtered by `--type` / `--since` / `--limit` (default 50, max 500). An unregistered name exits 2 with the place that data lives; an unset key prints `null` and says so on stderr ([below](#one-home-per-datum)) |
| `parity state set <key>` / `merge [<key>]` / `append [<key>]` | The one writer of `migration.json`: `--json '<value>'` or `--file <path\|->`, `--init` for the first write of a new migration. Registered keys only (an unknown one fails with its home; `gates…` is a registered family), a pointer key (`intake`) cannot grow sub-keys, `source.snapshot` is never rewritten, the write is atomic (temp file + rename) and logs `state-set {key}`. `set` replaces one key; `merge` puts scalars and shallow-merges objects and **refuses a list** (it would drop older `decisions`/`queue` entries); `append` adds to a list and keeps the old entries. With no key, `merge`/`append` take an object of keys in one write |
| `parity doctor` | Lists `migration.json` keys and `.parity/` entries outside the layout registry (a `scopePages` copy beside `routes.json`, an `intake` copy, `round0..N` keys, `migration-plan.local.json`, loose `golden-*` dirs and `.pid`/`.log` files) with the place the data belongs; `attic/` is ignored. Exit 0 clean, 1 strays, 2 nothing to check ([below](#one-home-per-datum)) |
| `parity golden replace <recording>` | Makes a finished `run --record` dir THE golden: moves it to `.parity/golden/`, deletes the previous one, points `state.golden` at it (`path`, `recordedAt`, URLs, `--score`, and `pages`: those it holds production of at every viewport) and logs one `golden-replaced {from, to, score}` event (`from: null` on the first install) and `state-set {key: golden}`. The swap stages the recording in `golden.next`, then two renames (`golden` → `golden.old`, `golden.next` → `golden`, then `.old` removed) with rollback. A kill between them leaves `golden.old` + `golden.next` and no `golden`; the next call recovers first (no usable source: it finishes the replace from `golden.next`; a fresh source: it drops the stale `.next` and restores `.old`), and a source that is `golden.next`/`golden.old` is refused. If the new recording cannot be moved back after a failure, it is kept in `golden.next` and the error says so. Superseded recordings are not kept; re-record if one is ever needed |
| `parity golden measure <recording> --out-dir <scratch>` | Compares the recording's two loads of production with each other, offline, and writes `prod-varies.json` into it: what the store has against itself, which a `--golden` run then sets aside (see `docs/hub.md`). `--ab <json>` names the variant kept. The hub runs it after each recording, in a process of its own. Exit 0 measured, 2 no readable recording |
| `parity inventory --prod <url>` | The STORE's inventory, deterministic and model-free: every route (child sitemaps, header/footer/body links one level from each template, the platform's declared routes) with where it was found, its status and redirect; templates (page kind + ordered sections) from a bounded sample per kind; sections and in how many templates each repeats; apps; and what to look at. Writes `.parity/inventory.json`; `--progress` prints % migrated per template and for the store ([below](#parity-inventory---prod--every-route-and-section-of-the-store)) |
| `parity inventory --kind plp\|pdp` | What a listing (`--kind plp`) or product page (`--kind pdp`) is made of, per side and viewport, and with `--cand` + `--prod` what differs structurally (not prices): cards, facets, sort, pagination, banner, variants, buy CTAs. The replacement for a throwaway card-counting script ([below](#parity-inventory---kind--what-is-on-the-page-not-what-it-costs)) |
| `parity capacity` | May one more heavy agent start on this machine now, and how many more? Cores, load, available memory, swap and free disk -> `slots`; exit 0 admit, 1 no headroom, 2 could not measure enough ([below](#parity-capacity--may-one-more-agent-start)) |
| `parity preview` | The previews the hub serves itself when nothing deploys the target: `up` builds and serves one commit (default the caller's HEAD) for production, on loopback, on the URL the hub reserved for that key, refreshed in place when the commit moves; `down` stops it (by pid and directory); `list` names the commit each serves. Exit 0 served, 1 its install, build or start failed (the log's end is printed), 2 not started. With no place on the machine, `up` waits for one by itself for `--wait <seconds>` (default 60, one line says so), then exits 2 and says what to do; `--no-wait` answers at once ([hub.md](hub.md#previews-the-hub-serves-itself)) |
| `parity exec` | Run ONE command and keep its whole output out of the caller's context: stdout+stderr go to `.parity/logs/<id>.log`; printed are the exit code, the time, every error/warning line with its line number, the last 20 lines and the log path. Deterministic, no LLM; the runner subagent uses it ([below](#parity-exec--a-long-log-never-enters-an-agents-context)) |
| `parity deco port-page` | Port ONE CMS page block from a v7 source into a v8 target, deterministically: unwrap the `Lazy`/`SingleDeferred`/`Deferred` wrappers, apply the legacy type renames, rejoin strings spread into numeric keys, report `ids: [null]`, copy the saved blocks it references under the same name, remove the keys `deco check` calls `unknown field`. Exit 0 written and checked clean, 1 needs a decision (never a pass), 2 nothing written ([below](#parity-deco-port-page--the-hygiene-a-porter-improvised)) |
| `parity deco field` | Read or change ONE field of a content block in a decofile: `parity deco field .deco/blocks/Hero.json cta.label [--set <json> \| --text <s>]` (a JSON pointer, `/Header v1.2/logo`, for a key with a dot). A field the file does not have is refused with the fields it has; only that value's bytes change, checked before it is written. Exit 0 read or written, 2 refused and nothing written ([below](#parity-deco-field--one-field-of-a-block)) |
| `parity loop state` | Is the run draining for a context restart? Reads the `loop.json` next to the nearest `.parity/migration.json` (the file the Stop hook writes); exit 0 not draining, 1 draining (dispatch nothing), 2 unreadable |
| `parity loop stagnation` | The round-level stagnation gate: did the last 2 rounds file any card the board had never seen (`findings-filed` from `parity qa file --dir --round`), and did the score rise (or any of the `groups` of the `score` event)? Exit 0 moving, 1 stagnant (nothing new, score flat), 2 cannot judge (a round with no filing or no score). Not the Stop hook's `noProgress`, which counts turns with no progress event |
| `parity loop page <path> [--run]` | Experimental: the hub's loop for one page of the plan. Without `--run` it prints what the router would do next and starts nothing. With `--run` it starts paid model sessions, pushes branches and opens PRs, files cards, and parks a question for each step only a person may do. Where people sign in on the hub, an agent's call that needs an approval is refused here and never parked: only a loop the hub started takes a person's sealed yes ([hub.md](hub.md), "Who can say yes"). Exit 0 stopped at its target (or only looked), 1 ended before it, 2 could not run. See [migrate.md](migrate.md) |
| `parity loop run [--run]` | Experimental: the hub's loop for the whole migration. Without `--run` it prints what the run router would do next and starts nothing. With `--run` it runs the plan's pages through `loop page`, with every cost of it, up to three side by side while the run has agents free (`budget.maxParallel` holds over all of them; merges and measurements go one at a time), and parks a question for each phase the hub has no code for yet. Exit 0 stopped with the migration done (or only looked), 1 ended before it, 2 could not run (also: `PARITY_WORKER=container` and Docker or the image is missing, the Claude credential is not an API key, or a container cannot reach the hub's model relay, see [hub.md](hub.md), "Where a task runs"). See [migrate.md](migrate.md) |
| `parity budget` | The run's token budget (`budget.tokens`) against what it spent: the transcripts `parity timeline` reads plus parity's own `llm-usage.jsonl`. Records `budget-usage`; the autonomy Stop hook warns at 80% and stops the loop at 100% (`loop-stop {reason: token-budget}`, a `waiting-owner` halt). Exit 0 ok/warn, 1 spent, 2 cannot judge (no budget, nothing measured). Only the owner raises the budget |
| `parity time` | How long did the migration take, and why did it stop? Wall, active and stopped hours (stops by reason), per phase and round; work time by agent x outcome (median/p90); tokens by agent and account label. `--round n --json` feeds the `round-summary` ([below](#parity-time--how-long-and-why-it-stopped)) |
| `parity cost` | What did the migration cost? Model (the usage ledger) plus machine (worker task seconds x a price per kind of worker), measured and estimated apart, `--by page\|card\|phase\|role\|worker\|step` ([below](#parity-cost--model-plus-machine)) |
| `parity timeline` | Where did the time and tokens go? Per phase/round, agent type, concurrency, measurement, pauses, score, token use by agent/kind/phase/tool, from `events.jsonl` and the Claude Code transcripts ([below](#parity-timeline--where-did-the-time-and-tokens-go)) |
| `parity usage` | The CLI's own LLM calls by feature and by model: calls, empty/error rate, p50/p90 latency, tokens, cache hit ratio, cost, from `llm-usage.jsonl` ([below](#parity-usage--the-clis-llm-calls-by-role)) |
| `parity agents` | One row per agent type from `<dir>/events.jsonl` and the usage ledger: runs, mean minutes, mean tokens per run (output, input + cache write, cache read), cost, models, first-attempt approval and rework. `--round N`, `--phase P`, `--json`, `--prices <file>` (or `PARITY_PRICES`; without it cost is `-`), `--dir` (default `.parity/`). Reads the agents' transcripts into the ledger first (`--no-collect` skips it). First-attempt approval = of the producer dispatches with `attempt` 1 that a gate judged, the share no gate sent back; rework = dispatches with `attempt` > 1 of those that carry one, and the share of tokens they spent. An agent no gate judged has approval `-`, never 100%; one whose dispatches carry no `attempt` (a gate, an older log) has rework `-`, never 0%. A `review-verdict` that names no `attempt` is listed aside (`unattributedVerdicts`), in nobody's rate. A dispatch refused before it ran (the plugin's hook, or the hub's for an agent whose capability is off) counts in `runs` and in `denied` (`[denied: n]`), never in the minutes. Exit 2: nothing to report |
| `parity mcp` | Expose the migration over MCP on stdio — state, board, worksheet, run verdicts ([`mcp.md`](./mcp.md)) |
| `parity catalog` | Move a product catalog between platforms: `--from <source> --to <target>` (VTEX → Nuvemshop today), idempotent plan, resumable load, rollback, storefront assets. Same tree as the standalone `catalog` bin — reference: [`packages/catalog/README.md`](../../catalog/README.md) |
| `parity cockpit` | The hub's React app on loopback with the writes on: component status and as-is / upgrade decisions, headless tasks, settings, PRs; the pre-React page at `/legacy` ([`cockpit.md`](./cockpit.md)) |
| `parity hub` | The running migration on a phone and over MCP: run state with a stopped/stale alert, agents, live events, rounds, hunter findings, queue, parked questions (answerable) and owner tasks (sent to `inbox.jsonl`). `--dir`, `--host` (non-loopback requires `--token`/`PARITY_HUB_TOKEN`), `--port 4400`; on `127.0.0.1` without sign-in it prints, on a terminal only, a one-time address that signs the browser in as the admin ([`hub.md`](./hub.md#the-admins-browser-on-this-machine)); `--sign-in-org`/`--admins`/`--studio-url` make people sign in with deco Studio instead of the token, each organization seeing only its own migrations, and `--compare-url` (`PARITY_HUB_COMPARE_URL`) then gives the side by side an origin of its own, without which it is off; `/mcp` is Streamable HTTP with the MCP App `ui://parity/hub` ([`hub.md`](./hub.md)) |
| `parity intake validate\|schema\|targets\|detect\|gaps` | The migration intake ([below](#parity-intake--the-answers-up-front)) |
| `parity design import\|pages\|inspect\|search\|tokens\|render\|assets\|diff\|changes\|plan` | A Figma `.fig` as the design source: read it, render nodes, export assets, judge a candidate against a frame (exit 0 identical / 1 differs / 2 inconclusive, with the vertical offsets and the layers holding the error when it differs), list what a newer file changed (`changes`); `--remote` reads a hosted figma-file MCP ([`design.md`](./design.md)) |
| `parity migrate new --intake <file>` | Start a migration from an intake: folders, clones, tmux session, `/parity:migrate` ([below](#starting-a-migration-from-an-intake)) |
| `parity extract` | Single-site AI-ready component extraction (no prod×cand) — see `docs/extract.md` |
| `parity capture` | Single-site, phased migration capture (theme → sitemap → components) — see `docs/migrate.md`. `parity migrate` is a deprecated alias |
| `parity plan status` | Migration inventory: components settled vs remaining, pages done vs awaiting CMS content (`--dir`, `--json`). Read this before triaging — see `docs/migrate.md` |
| `parity plan page` | Per-page worksheet: what to build, what to validate, what is deliberately divergent, with a runnable `parity section` per checkable component (`--cand`, `--json`) |
| `parity plan board` | Per-page kanban: every sampled page in a derived lane (triage \| backlog \| building \| review \| done) plus what blocks it (`--cand`, `--json`; repeat `--dir` to merge scoped plans). `--board studio` mirrors one card per page into the deco Studio task board (`--repo`, `--fixes`) |
| `parity plan notes` | Read the client's comments off the Studio cards (the input channel), or `--post` a confirmation back (`--page`, `--json`) |
| `parity studio tasks` | List the Studio task board, most urgent first; done/archived/merged hidden unless `--all` (`--status`, `--repo`, `--type`, `--search`, `--limit`, `--json`) |
| `parity studio show <task>` | One task in full — description, linked PRs, open comments. `<task>` is the board number (`#471`) or the id |
| `parity studio take <task>` | Move a triage/todo task to `in_progress` and comment who took it. Dry run unless `--yes`; refuses a column with a board automation unless `--allow-automation` |
| `parity studio move <task> <column>` | Move a task to any column the board has (`--comment` says why). Same guards as `take` |
| `parity studio comment <task> <body>` | Comment on a task, prefixed `[parity]` so `plan notes` never reads it back as client input |
| `parity plan set-reference` | Point a component's comparison at a non-prod reference (a site, or `--design-node <file.fig>#<nodeId>`) and record why it diverges — keeps an intentional improvement from being reported as a defect on every run |
| `parity plan verify` | Record that a component was actually compared, and against what |
| `parity site index` | Background crawl of the prod sitemap (plus routes the run touched), rendered DOM read with the same reader as `plan audit`, into `<dir>/site-index.json` (page -> sections, server vs rendered-only; component -> pages, `reach`). Resumable, `--rate` pages/min (default 6), `--parallel 1-2`, `--max-pages`, honours robots.txt, never logs in. One per migration (a live pid refuses a second). Merges page->component edges and `reach` into the plan additively; a page that cannot be read is `unreadable`, never evidence of absence. Components never seen after a COMPLETE (unbounded, no unreadable, no robots-blocked page) crawl are listed as `legacyCandidates`, never decided. Also ADDS pages to the plan: one `from: "site-index"` row per crawled template (page kind + the section keys on at least 60% of that kind's pages) that has a plan component on it and none of the plan's own pages; it carries `templateInstances`, `samples` and `variants`, and is dropped while `pending` if its template disappears or a plan page joins it. A template with no plan component located is not added; `unlocatedTemplates` counts them. `--remerge` re-applies the index on disk to the plan (keys, aliases, selectors, template pages) without crawling and refuses while a crawler runs. Counts: `planned = located + unseen + unlocatable`; `unlocatable` rows have no section key or selector to look for and are neither seen nor unseen, nor ever legacy. Emits `index-start` / `index-progress {scanned,total,located,unseen,planned,unlocatable,unlocatedTemplates}` / `index-complete`. `--status` prints one JSON line (`stuck` is true past max(15 min, 3 flush gaps) without a heartbeat; `null` + `unknown: true` when no heartbeat or start time can be read); `--stop` sends SIGTERM and, if the crawler is still alive after 20 s (hung inside a read), SIGKILL. A per-migration lock (`site-index.lock`, O_EXCL, taken before any network I/O) refuses a second start; `--max-pages` is stored and a resume without it stays bounded (`--full` lifts it); `--prod` naming a different site than the index is refused (exit 2), never silently restarted |
| `parity plan audit` | Measure inventory components on prod and the candidate (heatmap engine scoped to each element), locate edge-less ones on prod pages (each page is read twice: server HTML and the rendered DOM after the autoscroll, so sections a page defers count, reported as `locatedRenderedOnly`; pages come from the plan, `--golden`, routes the run touched — events, rounds, qa/sweep files, card queue — then a sitemap sample, bounded by `--scan-pages`/`--scan-minutes`; a page that fails to render is `unreadable`, never evidence of absence; `--no-render` = server only), record verdicts the way `plan verify` does. A row with no `liveType`/selector gets `site/sections/...` derived from its file (a key on no scanned prod page is unauditable, never identical); plain components inherit from the nearest importing section measured this run (`inherited`, never settles a row) or are reported `not-locatable`. `--golden` also gives prod's side of each component, cut from the recording as `heatmap --golden` does, production's own variation set aside; one the recording cannot place is read live (`prodLive` counts them). `--page <path>` measures on that plan page only, its globals included, with no scan of other prod pages, and stops, changing no verdict, when the candidate does not answer it (`candDown`). Each verdict is written on the plan as it is then, under the hub's lock, so it can run beside page loops |
| `parity plan merge` | Bring a freshly captured plan into the canonical one keeping every recorded decision — use instead of copying the file |
| `parity watch` | One idempotent step of the outside watcher, for cron and boot: `--dir <target>/.parity` (default `.parity/`), `--target <dir>` (a live session's cwd must be in or under it; default the parent of `--dir`), `--tmux <session>` (read the pane for "Not logged in" / "Please run /login" / "Invalid API key" / "OAuth token"), `--boot`, `--restart-cmd <path>` / `--restart-after <min>`, `--json`. A live `claude` session writes a `heartbeat` (Linux `/proc`; macOS `lsof`; elsewhere it says it cannot tell and decides nothing); no session while the phase is not `done` opens a `crash` halt unless a usage-limit/owner wait explains it; a login error opens `auth`; the first run after a boot writes `machine-up` and a closed `machine-down` halt; a heartbeat gap over 5 min that no halt covers becomes a closed `unknown` halt; agents in flight (`agent-start` with no `agent-stop`) and no progress event for 20 min open a `stuck` halt whose detail names the oldest in-flight agent and its task (a runner parked on a foreground server or an unbounded wait loop keeps heartbeats coming for hours), closed by the next progress event. **Opt-in restart:** with `--restart-cmd <absolute path>` (command line only: `watch.json` is writable by the session's agents, so a `restartCmd` there is ignored and dropped), a `crash` halt open >= `--restart-after` minutes (default 5) runs the executable with no shell and no arguments, detached (cwd the target), under `<dir>/watch-restart.lock` (O_EXCL, stale after 10 min) so overlapping steps never start two. It writes `session-restart {by: "watch", attempt, logPath, error?}` (a path that is not absolute or not executable still counts as an attempt and carries `error`); a wrapper writes the output and `exit <code>` to `<dir>/jobs/restart-<n>.log` and appends `session-restart-exit {attempt, exit, logPath}`. The next heartbeat closes the halt as usual. Attempts are counted over a rolling 2 h, across halts, and cleared only once a heartbeat comes >= 10 min after the last attempt (a session that dies again within a few minutes does not reset them). Retries wait 15 min, then 30, 60 (doubling); once the 4th attempt has had 10 min and the session is still down it ends the halt and opens `crash` with `detail: "restart gave up"` and stops (`--json` lists both under `closed`/`opened`). Never while `<dir>/frozen` exists, the phase is `done`, a usage-limit/waiting-owner/ci halt is open, or a live session exists. State in `<dir>/watch.json` (last heartbeat, boot instant); open halts are read from `events.jsonl`. A page lease (`plan claim`) with no heartbeat for 90 s is listed as a note (`expired claim on <path> (by <id>, last heartbeat <ts>)`); watch never releases it, the next `plan claim` takes it over. Cron: `* * * * * parity watch --dir <target>/.parity --tmux migration --restart-cmd $HOME/bin/migration-ensure` (drop the flag to only observe) and `@reboot parity watch --dir <target>/.parity --boot` |
| `parity event` | Append a typed migration event to `<dir>/events.jsonl` (`<type>`, `--dir` default `.parity/`, `--data <json>`) — the sanctioned emission path for hooks and the orchestrator. `parity hub` and `parity cockpit` tail this file into their live activity feed. Types: `phase-change`, `status`, `dispatch`, `bench`, `section`, `run`, `plan-mutation`, `score`, `note`, `build`, `commit` |
| `parity card log\|ls <component>` | A card's thread. `log --kind comment\|outcome\|verdict\|decision --text "<line>" [--agent <name>]` appends to `<dir>/cards/<slug>.jsonl` and emits `card-thread`; `ls [--last 10] [--max-chars 2000] [--json]` prints newest first, capped (the newest entry is always kept). The orchestrator pastes `ls` into every dispatch that names the component |
| `parity route check --dir <.parity> (--card <id> \| --pr <n>) [--repo <owner/name>] [--diff-files <file>\|-] [--json]` | A card's route against the policy floor (`phases/triage-fix.md`). The floor is computed from the diff (file list plus a content scan: auth/session/cart/checkout/server fn/cache/env/proxy paths and keywords; logic vs visual-only by file type and changed lines; lines over `budget.maxPrLines`; `package.json`), then compared with the card's route (queue, else the latest `card-route` event) and, with `--pr`, with the steps `state.gates[<pr>]` records as resolved. `--diff-files` takes a unified diff or a bare file list (a list has no lines to scan, so code files count as logic). `--card` is optional with `--pr`: the card is every queue row whose `pr` names that PR (bare number, `#n`, or a PR URL of the target repo; several cards sharing it are judged together, their routes unioned). `--repo` (default `state.target.repo`) goes to every `gh pr diff/view`, each bounded at 30 s. With neither `--card` nor `--pr`: usage error (exit 64), no event. Exit 0 ok, 1 missing steps (`not-on-route` or `not-recorded`; the orchestrator adds them, never removes), 2 cannot judge (no diff, or no route AND nothing recorded for the PR: never a pass). A card with no route is judged against the floor alone: every required step must appear resolved in `state.gates[<pr>]` or as an ok `agent-stop` for the card, else `missing` (`not-recorded`). Emits `route-check`; `hooks/merge-guard.mjs` also runs it (`--pr <n> --repo <target.repo> --json`) when a merge has no ok for the PR's current head, and allows only if the event it wrote is ok for that head |
| `parity route batch --dir <.parity> [--max-cards <n>] [--json]` | Which waiting (`todo`) queue cards may share one writer agent, worktree and PR (`phases/triage-fix.md`, Batching). Same round and component (no component: same page), at most `--max-cards` (default 4); a card whose route has `security`, `*-test`, `cms-writer`, `perf-optimizer` or `benchmark`, whose kind is `perf`/`sensitive`, or that has no route stays alone and is listed with the reason. A batch's route is the union of its cards' routes. The JSON carries `limits {maxPrFiles, maxPrLines}` from the budget, for the batch's fixer, which returns the cards it could not fit as `oversize`. Cards with no round recorded stay alone. Read-only: it writes nothing and emits nothing. Exit 2 when `migration.json` cannot be read (never "no batches") |
| `parity queue show [--dir .parity] [--card <id>]` | Print the queue as the hub reads it: `migration.json`'s `queue` with the sync overlay (`.parity/queue-sync.json`) merged over it. The orchestrator reads the queue with this, never by cat-ing `migration.json`, whose PR links and PR-derived statuses live in the overlay. Exit 2 when `--card` names no card |
| `parity queue sync [--dir .parity] [--dry-run] [--json]` | Reconcile the queue `status` with GitHub (written to `.parity/queue-sync.json`, never `migration.json`; see below): every PR of the card merged -> `done` (a card `deferred` with a `reason` stays), any open -> `in_review`, drafts only -> `in_progress`, all closed unmerged -> `todo` with `note: "PR closed without merge"`. `pr` may list several (`"67,68,69"`, `#n`, or a PR URL of the target repo); any other text in it makes the card unreadable, and a card's free text is never mined for PRs. A done card is never demoted by closed PRs, a deferral with a reason is never overridden by an open one. A card with no PR, or whose PRs `gh` cannot read, is never touched. **Linking:** a PR opened by `runner` names its card only in the title or branch, so sync lists the target repo's PRs created since the run's first event and appends each PR that is on no card yet to every card whose id is a token of its title/branch (exact id, else the longest hyphen-boundary prefix: `CHECK-ZERO-9` reaches `CHECK-ZERO`, and is appended even when that card already has PRs); a card with unreadable free-text `pr` is never overwritten. A `card-pr-linked {card, pr, by: "queue-sync", via}` event follows each write. The listing also seeds `pr-state.json` (state, `mergedAt`, draft), so linked PRs need no per-PR `gh pr view`. `--json` prints `{dryRun, changes, links: [{card, pr, via}], observed, withPrs, compared}`. **`--dry-run`** prints what would change (`would link (dry run)`) and writes nothing: no overlay, no events, no `pr-state.json` (PR states come from the listing or a read-only `gh pr view`), no `syncedAt`. PR states are cached in `.parity/pr-state.json` (merged/closed permanent, open ~2 min; `syncedAt` lets the Stop hook skip a sync under a minute old) and shared with the hub; the closed-without-merge note is cleared when the card moves on. Additive fields `prState`, `mergedAt`; one `status {kind:"queue", by:"queue-sync"}` event per move (plus `task-status` when the card id is an inbox task). Idempotent. The hook and sync own `.parity/queue-sync.json` (`{cards: {<id>: {pr?, status?, prState?, mergedAt?, note?}}}`, `note: null` drops the base note), re-read and replaced write-then-rename; the orchestrator owns `migration.json` and rewrites it whole once per dispatch cycle, which used to overwrite the links the hook had just written. Every reader (hub, readiness, milestones, `route check`, `plan reconcile`, `queue show`, the Stop hook) merges the overlay over the queue: `pr` numbers are unioned (free-text `pr` is left alone), the other fields win. **Who starts it:** always detached, so no caller waits on it or kills it. The Stop hook starts one each turn (skipped while the last sync is under a minute old); `parity watch` (cron) starts one every 5 minutes for an active migration only (not `phase: done`, not frozen), since a busy run's Stop hook rarely fires; the `gh pr merge` hook starts one once the merge is confirmed, after it has written its own move, so the card transitions once. `.parity/queue-sync.lock` (`{pid, start, pst, token}`) keeps two from running: it is live while its pid is (pid and process start time, so a reused pid does not hold it) and under ~75 s old; a stale one is taken over atomically; the sync removes it on exit by its token. **A sync that keeps failing** (`gh` unreachable: exit 2; a crash: exit 1) records `syncFail {exit, at, streak}` in `pr-state.json` and is not relaunched every tick: the next launch waits 15 min after one failure and an hour after two or more (by watch and by the Stop hook alike), a good run clears it, and one `queue-sync-failed {exit}` event is emitted per failure streak. The plugin runs it from the Stop hook every turn (bounded, best-effort); the PostToolUse hook `queue-from-gh.mjs` applies a `gh pr merge\|create\|close` at once, read from the command and confirmed with `gh pr view` (gh's own "Merged pull request" line is TTY-only) (`by: hook:merge`) and records `pr-merged`; a merged PR whose card is still not done after sync is reported as `queue-drift {card, pr}` |
| `parity question add\|answer\|list` | Parked questions, `<dir>/questions.jsonl` (append-only, last line per id wins; `--dir` default `.parity/`). The only sanctioned writer: every line is validated with zod. `add --kind judgement\|hard-stop\|credential --phase <p> --question "<line>" [--option <a> …] --applied "<default or blocked>" --blocks "<what waits>" [--id <id>]` prints the id (default the next free `q-<phase>-<n>`; an existing id is refused) and emits `question-parked`. `answer <id> "<answer>" [--by user] [--via cli\|cockpit\|hub]` refuses an unknown or already answered id, appends `{id,ts,status:"answered",answer,by,via}` and emits `question-answered {id,by,via}`; the hub's `ANSWER_QUESTION` writes the same line with `via: "hub"`. `list [--open] [--json]`; a question about a client's note carries their words in `untrusted_client_note`, never in `question` |
| `parity feedback record\|list\|file` | What agents report about parity itself, `<dir>/feedback.jsonl` (append-only, zod-validated; `--dir` default `.parity/`). `record --trigger <t> --reason "<line>" --evidence "<command + timing, finding id or recording path>" [--agent <name>]` is local and offline, prints the id, and refuses a report with no evidence; triggers are `false-positive`, `missed-defect`, `nondeterminism`, `not-compared`, `missing-command`, `slow-command`, `broken-command`, `wrong-instruction`, `transform-defect`, `framework-defect`, `missing-knowledge`, `waited-for-human`, `spend-without-output`, `repeated-decision`, `rework`. `file` runs at the end of a round: one draft per cause fingerprint (trigger + reason with numbers, hosts and paths flattened), hostnames/urls/paths/ids replaced by placeholders, a secret-shaped string blocks that group (exit 1), at most `--cap` (5) per run. Without `--repo` it only writes `feedback-drafts.md` — the end-of-round step always runs it this way. `--repo` publishes to a tracker, and `--repo` is passed only by the owner or with the owner's OK: the scrub removes hosts, urls, paths and ids but not prose, so a client brand, a person's name or a figure written in `--reason` would reach a public issue. Read the drafts first. With `--repo owner/name` it files through `gh`; when `PARITY_AGENT` is set (an agent is running it) `--repo` is refused unless `--owner-approved` is also passed. It files through `gh` (an issue already carrying the fingerprint marker gets a comment instead) and records what it filed in `feedback-filed.json`; `--dry-run` prints only. Triggers whose defect belongs to another repository (`transform-defect`, `framework-defect`, `missing-knowledge`) are never filed here: routing is not built. Recordings are never attached. The hub records the signals its own log proves at the end of each page and run loop (`docs/hub.md`, "What the loop records about parity itself") |
| `parity lesson add\|list\|retire\|withdraw` | Evidence-gated lessons, `<dir>/lessons.json` (`--dir` default `.parity/`; contract in [`docs/lessons.md`](../../../docs/lessons.md)). `add --cue "<line>" --action "<line>" --evidence <run>:<ref> […]` prints the id (`l-<n>`) and refuses a lesson with no evidence; `<ref>` is an issue id, a sweep fingerprint, a selector id or `component:<plan name>`. `list [--all] [--json]` shows only `active` lessons unless `--all` (what dispatch prompts paste). `retire <id> --reason <why>`. `withdraw <ref> --reason <why>` marks every live evidence row citing `<ref>` withdrawn and retires each lesson left with none (exits 1 when nothing cited it). Reversals withdraw on their own: `plan verify <c> fail` and a `differs` from `plan audit` withdraw `component:<c>`, `accept add --id <id>` withdraws `<id>`. Emits `lesson-retired {id, reason, ref?}` |
| `parity lesson stats [--json]` | What the hub's agents were given, what they said they used, and the cards closed at first pass with and without it (`not enough data to compare` under ten closed cards on either side), then the findings of this run with why each was withdrawn. `parity lesson retire f-<hash> --reason <why>` takes a finding out. `parity lessons` is the same command as `parity lesson`. Contract in [`docs/lessons.md`](../../../docs/lessons.md) |
| `parity lesson promote\|draft-knowledge` | Lessons shared across migrations, opt-in via `PARITY_LESSONS_HOME` or `.parityrc.json` `lessonsHome` (see [config](./config.md)). `promote [--dir]` merges active lessons with live evidence into `<home>/lessons/<source.kind>__<target.name>.json`, deduped by normalised cue + action, evidence unioned and stamped with this migration's `origin` (`m-<hash>`); lessons the hub learned from agents' reports stay behind and are counted, unless `--include-learned`; with no home it prints so and exits 0. With a home, `list` also prints the stack's shared lessons marked `[shared:<origin>]` (`from` in `--json`), and every withdrawal also withdraws this migration's rows in the shared file (retired ids `shared:l-<n>`). `draft-knowledge [--min N] [--redact a,b]` (default 3) prints a markdown draft of shared lessons proved in ≥N migrations, cue + action + count only, URLs/hosts/emails/`--redact` terms replaced; never writes, exits 2 when nothing qualifies |
| `parity lesson candidates <folders...> [--json]` | Candidate lessons from finished migrations' `.parity/` folders (or the repos holding them), for their stack (`<source.kind>__<target.name>`), grouped by problem (the signature a brief uses): `c-<hash>`, what to look for, what to do, the number of migrations, and each proof (migration `m-<hash>`, run, card, PR, QA verdict), ordered by migrations, then by what `llm-usage.jsonl` says the cards' agents cost. A proof is the bar a lesson has in a migration (merged, measured at the target after the merge, passed by QA, not reversed); a record that lacks a field is listed apart under "Not proven" with what it lacks. A selector or a cause needs proof in ≥2 migrations; fewer are counted, not shown. First it says what it read per folder (events, cards, standing findings, or why not: `empty`, `not found`, an organization's). Never prints a path, and scrubs store names, URLs, hosts and emails. Writes nothing, no model call. Exits 0 with a candidate, 2 with none. Contract in [`docs/lessons.md`](../../../docs/lessons.md) |
| `parity lesson repeats <folders...> [--min N] [--knowledge <dir>] [--drafts <dir>] [--json]` | What finished migrations' `.parity/` folders repeat: failures (an agent that ended saying it failed, a failed step) and review/QA defects (a gate's `changes`, a `card-followup`), grouped by normalized signature or the gate's rule, seen in ≥N (2) migrations. Each group `r-<hash>` gives migrations, cards and dispatches, pointers (folder number, origin, events line, card, the card whose change carried it or `not recorded`) and its gap from the record only: `no-knowledge` (no knowledge file, `INDEX.md` quoted cue or earlier lesson on record covers it), `not-loaded` (something does, and the reads on record of every dispatch that made the change show it was not opened: routing), `loaded` (one opened it, or was given the lesson), or `unknown` (nothing on record says what they read; never reported as `no-knowledge`), and per defect pointer `shipped`: the one earlier card with a PR whose change touched the defect's file, else `not known: <why>`. Reads on record are the steps ledgers, `lessons-given` and the plugin's `ref-read` inside the failing dispatch's own window. `--drafts` writes one scrubbed draft lesson per group for a person, never inside a folder read. Read-only, no model call. Exits 0 with a repeat, 1 when a folder could not be read, 2 with none or too few migrations. Contract in [`docs/lessons.md`](../../../docs/lessons.md) |
| `parity lesson accept <id> <folders...>` | A person's yes to one candidate of `lesson candidates` over the same folders: merges it into `<home>/lessons/<stack>.json` (home as for `promote`) with one evidence row per proof, each stamped with its migration's origin, its words scrubbed, keeping `match` (an agent wrote it). Exits 1 for an unknown or unproven id, or with no shared home; a rerun adds nothing |
| `parity knowledge gap\|gaps` | The skill-gap log. `gap "<topic>" [--agent <name>] [--looked <path>] [--dir .parity]` appends `{ts,topic,agent,looked}` to `<dir>/skill-gaps.jsonl` when an agent finds no playbook for its card (the knowledge map tells agents to). `gaps [dirs...] [--json]` ranks topics (case/space-folded) by frequency across one or more `.parity/` dirs; exits 2 with `nothing recorded` when none of them has a log |
| `parity task add\|ls` | The owner's inbox for a running migration. `add "<text>"` appends to `<dir>/inbox.jsonl` (`--dir` default `.parity/`, `--via cli\|web\|mcp`; optional context `--component`, `--page`, `--selector`, `--side prod\|cand`, `--viewport`, `--screenshot <path>`; `--comment` (needs `--component`) files a comment on that card, relayed to the agent working on it (see `card-comment`); `--to <dispatch id|orchestrator>` sends a chat message to one session instead — never a task or a card; it is refused (exit 1, nothing written) when nobody would read it: a session that is not running, or `orchestrator` when no Claude Code orchestrator session exists (no `pane.json`), which is every run the hub drives; the context flags, which the delivery message repeats so the card can be precise), prints the task id, and — if the session runs in tmux and its pane is verified idle — types `/parity:resume` into it (`--no-wake` skips). The autonomy Stop hook delivers each task once (`inbox.cursor`) and emits `task-status received`; the orchestrator then records `queued`/`deferred`/`in-progress`/`done`/`dropped` with `parity event task-status`. `ls [--json]` folds the latest status onto each task (`pending` = not yet delivered) |
| `parity chat say <text>` | Answers in the migration's deco.chat thread, through the local hub: `POST /api/chat/say` with the **hub** token (`--token` / `PARITY_HUB_TOKEN`; `--hub` / `PARITY_HUB_URL`, default `http://127.0.0.1:4400`, https or loopback only). `--dir` (default `.parity/`) says which migration; `--reply-to <messageId>` is the person's line from an inbox item with `via: chat`, acked `done` after the post. The bot token never leaves the hub. Exit 1 when the hub refuses (no thread yet, bot off) or is unreachable |
| `parity cms login` | Sign into VTEX (browser SSO, no toolbelt needed) and remember the account and store — the session renews itself after that |
| `parity cms whoami` | Account, store and session the next command will use — no request; exit 1 if a human has to log in |
| `parity cms export` | Every entry of the store on one branch to a directory — the snapshot before a migration writes |
| `parity cms branch ls\|create\|rm\|validate` | Branches from the terminal — the same calls the Admin makes, with the checks the Admin applies (the API applies none) |
| `parity cms import <dir>` | `push` every entry file in a directory onto a branch, skipping the unchanged ones — the way back from `export` |
| `parity cms open` | Print (and at a terminal, open) the Admin URL for an entry on a branch |
| `parity cms stores` · `status` · `log` · `locales` · `schema ls` | Read-only views of what the Admin shows: stores, what a branch would change on merge, an entry's history (`pull --version-id` fetches a past version for `restore`), locales, published schema versions |
| `parity cms webops env ls\|get\|set\|rm` · `webops deploys ls\|show` · `webops redeploy` | The FastStore WebOps project's environment variables (credentials masked) builds with their step logs, and a production rebuild so new values take effect — writes are dry runs unless `--yes` |
| `parity cms doctor` | Sections the repo declares vs. published on the account — catches the silent "commits fine, renders nothing" failure |
| `parity cms ls` | List Content Platform entries, or branches with `--branches` |
| `parity cms pull` | Write one entry to a local JSON file, in the authoring shape |
| `parity cms diff` | Compare a pulled file against the branch it came from |
| `parity cms push` | Commit a pulled file back — dry run unless `--yes`, never `main` by default |
| `parity cms rm` | Delete an entry — with `--branch`, marked for deletion on merge (reviewable); without, everywhere now |
| `parity cms undo` | Deprecated — deletes rather than reverts; use `rm` or `restore` |

`parity cms` is the standalone [`vtex-cms`](https://www.npmjs.com/package/@decocms/vtex-cms) CLI (`@decocms/vtex-cms`)
mounted under parity — same commands, same flags. Full reference lives there.

### Events the UI reads

Any event a command writes while a hub dispatch runs it also carries `dispatchId` (the hub gives the agent
`PARITY_DISPATCH_ID`), as do the hub's own `approval-resolved` and `approval-refused` for that dispatch: the Sessions
screen puts such an event under that dispatch alone. An event without it (older logs, the plugin's hooks) is
attributed by agent name inside the run's window, which two concurrent agents of one type share.

- `status {kind: "component"|"page", name, from, to, by}` — a plan row moved (`parity plan set-status` / `set-page-status`, the cockpit, the MCP tools). `from` is `null` when the call created the row; no event when `from === to`. `by` is `$PARITY_AGENT` if set, else `cli`, `cockpit`, `mcp`, `reconcile` or `run-loop`.
- `agent-start {agent, id, task, page, component?, page?, round?, card?, …}` — `component`/`page` come only from the dispatch prompt's first line, `target: component=<name> page=<path>`; absent when the line is. `round` is `state.round` at dispatch; `card` is the id on a `card: <id>` line within the prompt's first four lines (absent, never guessed). `worktree` (optional, additive) is the path on a `worktree: <path>` line in those same four lines, else the dispatcher's cwd when it is inside `.parity/worktrees/<name>`: the hub uses it to show the unpublished work of exactly that worktree. `agent-stop` carries the same `round`/`card`; a background agent's stop (which only knows `agentId`) takes them, its `id` and a `durationMs` from the matching start.
- `task-status {task, status, …}` — see `parity task`; still used when a comment also became a task.
- `card-comment {task, component, page?, text, relayed, agent?}` — an owner comment on a card (`parity task add --comment --component <name>`). `relayed: true` = an agent was working on that component and the orchestrator forwarded it (`agent` names it); `false` = it waits in the card thread for the next dispatch.
- `card-thread {component, ts, kind: "comment"|"outcome"|"verdict"|"decision", text, agent?}` — one line appended to `.parity/cards/<component-slug>.jsonl` by `parity card log`. The file is append-only, one JSON object per line (`{ts, kind, text, agent?}`); slug = lowercased component, non-alphanumerics to `-`.
- `route-check {card, pr, missing: [step…], verdict: "ok"|"missing"|"inconclusive"}` — one per `parity route check` (`headSha` = the PR head it judged), run by the orchestrator or, when a merge has none for the current head, by the merge guard.
- `route-check-unenforced {pr, note}` — the merge guard ran the check and got `inconclusive`; the merge was not blocked and the hub readiness lists it ("Merges sem route check").
- `round-summary {round, score?, runId?, scoreDelta?, golden?, prs?: [{n, title}], cardsClosed?, cardsOpened?, hunt?: {tested, found, filed}, decisions?: [{surface, decision}], deferred?: [{item, reason}], next?: string[], wallMs?, activeMs?, haltMs?: {totalMs, byReason}, gate?: {commits, gated, ungated, noBaselineRuns}, text}` — the orchestrator's card at every round close (and when the run leaves the fix loop). Fields it cannot know are absent. `runId` names the round's closing run, which makes it the score of record (as does `runId` on the `source-run {source: "measure"}` event; [hub.md](hub.md#what-it-can-change)). `wallMs`/`activeMs`/`haltMs` are copied from `parity time --round <n> --json`; `byReason.unknown` is a stop nobody recorded a cause for, not work. `gate` is copied the same way: commits the hook saw in the round, how many came after a recorded gate baseline (`gated`) and how many before any (`ungated`), and `noBaselineRuns`, the `gate-no-baseline {cand}` events (a `parity gate` that compared nothing for want of a baseline).
- `porting-start {id}` / `porting-end {id, end, why?, reason, resetAt?, questions?}` — one `runPorting`; `end` as in `page-loop-end`; `questions`: the ones open when it ended, which the run loop waits on. When it returns before its loop starts (its contract gate, its lock) or throws, the run loop writes both events for it, so a refusal counts as a failure. `port-batch {batch, branch}`, `port-pr {batch, pr, reopened?}`, `port-merged {batch, pr, head?, late?}` / `port-closed {batch, pr}` — a batch's branch and its PR; the newer of `port-pr` and `port-closed` for one PR says whether it is closed; `head` is the commit GitHub merged, `late` the components that landed after it. `port-stale {id, batch, component, pr, reason}` — that landing is not in the merged PR: its outcome reads `stale`, and the component lands again. `port-start` / `port-end {id, batch, step, component?, slot?, from?, outcome, reason?, sha?, file?, costUsd?, turns?}` — one step of it; `step` is `port | land | build | builder`; a builder's `from` is where it started, and a lost builder's `port-end` has the `sha` it pushed.
- `page-loop-start {page, id, by}` / `page-loop-end {page, id, end, why?, reason, resetAt?, kept?}` — one `parity loop page --run`. `id` names its decisions in `.parity/steps/<id>.jsonl`; `end` is `stop | waiting | paused | stuck | failed`; `kept` lists the worktrees whose work is on no remote; `resetAt` (ISO), on a `paused` with `why: usage-limit`, is when the refusal said the account (or the pool's next one) is free again.
- `run-loop-start {id, by}` / `run-loop-end {id, end, why?, reason}` — one `parity loop run --run`. `id` names its decisions in `.parity/steps/<id>.jsonl`; `end` is `stop | waiting | paused | stuck | failed`. `run-loop-wait {id, for: "limit", until?, reason}` — it waits on the usage limit, with the lease held, until `until` (ISO; the reset time on record, or the next probe). A phase it moves writes `phase-change {phase, from, by: "run-loop", reason}`. `run-step-start {id, step, attempt}` — it starts one of its steps (`inventory`, `target-repo`, `template`, porting…); the step's own end event is its record, and this start is what times it (the hub's first screen lists the setup steps with it).
- `approval-resolved {id, kind, decision, agent, sealed?}` / `approval-refused {id, why, agent}` — a dispatch took the yes to approval `id` (spent; `sealed: true` when the hub checked a person's seal), or, with sign-in, did not take a yes (no seal, another hub's, already used, of another migration or question, for another call, or not `approve`) and asked again. Neither is the authority: with sign-in what is spent lives in the hub's memory.
- `step-start {id, step, cards, page, round}` / `step-stop {id, step, page, outcome, reason?}` — a command of that loop (`build`, `gate`, `deterministic`, `route-check`, `measure`, `file-findings`). `outcome`: `ok | changes | inconclusive | failed | lost | aborted`; an `aborted` one counts as no attempt.
- `no-change {id, agent, cards, page, pr?, sha?, reason?}` — a writer of that loop changed nothing. Without `pr`: it found no defect, and QA looks. With `pr`: it was sent a refusal and left the PR at `sha`, the commit that was refused, so no gate judges it again and a person is asked.
- `nav-strategy-end {status, reason?, by?, spa?, reload?, cards?, unlisted?, questionId?, dispatchId?}` — one `runNavStrategy`; `status` is `decided | skipped | waiting | failed`. `by`: whose modes they are, `source` (production as measured, or the owner's answer) or `agent`. `unlisted`: files with an `<a>` that `spa-strategist` did not name, left as they are.
- `findings-filed {round?, source?, file, created, regressions, updated, unproven}` — one per real `parity qa file --yes --dir <.parity>`. `created + regressions` are the cards the board had no fingerprint for (or had closed): the round's new findings, across every earlier round and source, which `parity loop stagnation` reads. `unproven` counts the findings the proof gate held.
- `findings-left-out {page, round, count, items: [{kind: deferred|blocked, page?, reason}], text}` — what the triage of a page saw and did not draft, emitted when the hub files it. 20 items at most, `count` is all of them; an item said once for a page is not said again.
- `budget-usage {round?, verdict: ok|warn|spent, limit, used, pct, partial}` — one per `parity budget` that could judge. `partial: true` = some transcripts were unreadable, so `used` is a floor. The Stop hook judges the latest one against `budget.tokens` as it is now, so an owner raise lifts the stop at once.
- `milestone-change {from, to, reason, by?}` — the active milestone moved (`to: null` after the last); `reason`: `readiness-pass | owner-accepted | parked | pages-closed | verified` (`pages-closed`: an older `parity loop run` closed the milestone's last open page; `verified`: `parity loop run` verified the milestone and moved to the next one, `to: null` for the rest of the plan, `by: "run-loop"`, with `round` one up).
- `round-start {round, pages, by, reason}` — `parity loop run` opened a round on the pages the last verification sent back; their loops from before it count for the last round. `verify-round-start {key}` / `verify-round-end {key, reason}` — one try of the round's verification by the run loop (`key`: `r<round>:<milestone|site>`, as on `verify-end`); `verify-round-end` is written only when it threw. A try with no `round-summary` after it was killed, and is never read as passed.
- `page-closed {page, score, target, run, measuredAt, loop, next, by, reason}` — `parity loop run` wrote a page `done` because its loop stopped at its target and `run` measured `score` ≥ `target`; the row gets the same as `closed` in the plan. `next`: the page it goes to (`currentPage`), null = none open. `page-reopened {page, run?, score?, target?, cards?, to, by, reason}` — a run measured after that close has the page below its target, or the round's verification filed `cards` on it: the row goes back to `to` and `closed.reopened` says why. A `done` set by a person (no `closed`) is never reopened; it is named with its number when the run asks for the verification.

- `halt-start {haltId, reason, detail?, resetAt?, since?}` / `halt-end {haltId, reason, durationMs, detail?}` — why and for how long the run was not moving. `reason` is `usage-limit | auth | machine-down | waiting-owner | ci | crash | stuck | unknown`. A halt is open from its start until an end with the same `haltId`; never two open for one reason, and opening another reason ends the previous one (`detail: "superseded by …"`). `usage-limit` is written by the StopFailure hook (`resetAt` only when the message carries an unambiguous reset) and ended by the resumer (`detail` says when it ended without a resume: `resume-failed`, `resume-gave-up: …`, `resume-skipped: …`). `waiting-owner` opens on `run-parked {reason: parked|hard-stop}` or `loop-stop {reason: parked-only|fix-round-budget|token-budget}` and ends at the next progress event (`commit`, `phase-change`, `score`, `decision`, `agent-stop`, `plan-mutation`, `question-answered`, `resumed`), its `durationMs` measured to that event. `stuck` opens from `parity watch` and ends at the next progress event like `waiting-owner`. `auth`, `crash`, `machine-down` and `unknown` come from `parity watch`; a halt found after the fact carries `since` (when it really began) and is written start and end together.
- `heartbeat {}` — `parity watch` saw a live `claude` session in the target; at most one a minute. The gap between heartbeats is what an `unknown` halt measures.
- `machine-up {downSince?}` — the first `parity watch` after a boot; `downSince` is the last heartbeat before it. Written with a closed `machine-down` halt for that interval.
- `paused {errorType, attempts, phase}` / `resumed {via, waitedMs}` — the usage-limit pause and its resume (`parity timeline` pairs them); `halt-start`/`halt-end` with `reason: usage-limit` carry the same interval plus its cause.
- `span-start {spanId, kind, ...about}` / `span-stop {spanId, kind, result, ms, ...about}` / `span {kind, ms, result?, ...about}` — how long one piece of work took (#1072). `kind`: `task` (a worker's whole task: its machine time), `checkout`, `install`, `build`, `gate`, `command`, or `wait:<reason>` (`slot`, `git-lock`, `install-lock`, `deploy`, `worker`: a task's wait in the queue for a joined worker, from the offer to its start, `name` saying what held it when the hub knew: `busy`, `no-browser`, `no-role`, `no-account`; `result` `ok` when taken, `fallback` or the task's status when none took it). `about`: `task` (the worker task's id: an agent's dispatch id, a page-loop step's id), `worker`, `workerKind` (`local` | `container`), `memoryGB`, `cpus`, `card`, `page`, `phase`, `role`, `attempt`, `round`, `name`, `sha`, `cache` (an install: `tree` = the checkout had its packages, `shared` = the download cache had some, `cold`). `ms` is measured on the process's monotonic clock, so a wall clock that went back gives no negative step; a start with no stop is "not closed" (a killed process) and never added up. Written by the hub's workers; a container's own pieces stay in it, the hub writes its task span. A joined worker's checkout, install, build, gate and command spans are kept as `span` lines under its task and worker (known kinds with a duration, at most 16, no free text), laid end to end from the moment it took the task and cut to the time the hub saw, so its `ts` is the hub's clock, never the worker's. Agents, page-loop steps, `measure`, halts and parked questions are not written again as spans: `parity time --steps` derives them from their own events.
- `ref-read {agent, path}` — a subagent read a file under `skills/` (the knowledge map, a playbook or a knowledge reference). `path` is relative to the plugin root. Written by the `emit-activity` hook on `PostToolUse(Read)`; this is how a run shows which references an agent actually used.
- `doc-lookup {agent, library}` — a subagent called Context7 (`resolve-library-id` or `query-docs`). `library` is the public library name or id only, never the query text. Written by the same hook on the Context7 tools' `PostToolUse`.

### Missing selectors (#72)

When a step cannot find its element — the default cascade, any `.parityrc.json` override and LLM
recovery all failed — the run does one of two things depending on who is watching:

- **TTY + no LLM provider** → prompts for the selector and writes it to `.parityrc.json` under
  `selectors.<key>`, so a re-run is deterministic. Disable with `--no-interactive`.
- **Anything else (an agent, CI)** → writes one JSON line to **stderr**:

  ```json
  {"kind":"missing-selector","selectorKey":"buyButton","intendedAction":"clicar em comprar",
   "alreadyTried":["[data-testid=add-to-cart]","..."],"pageUrl":"https://cand.example/p",
   "htmlSnapshot":"…2000 chars…","suggestedRcPath":"/repo/.parityrc.json"}
  ```

  The point is that a caller who already knows the site can answer directly instead of asking an
  agent to rediscover it with no context: write the selector into `suggestedRcPath` and re-run.

One record per selector key per process — the same key fails on every viewport and every flow, and
repeating it would bury the rest of the log. Keys with no `.parityrc.json` slot to write into emit
nothing, since there would be nowhere to put the answer.

### Run caveats (`report.json.caveats`, #292)

Every run records the conditions that limit how far its own numbers can be trusted, and both the
CLI summary and the HTML report show them next to the score rather than in a footnote:

| caveat | Why it matters |
| --- | --- |
| `cand-dev-server` / `prod-dev-server` | A dev server has no minification and no edge cache — vitals, cache and bundle numbers are not comparable to production. For cand, the cache, network-volume, vitals, Lighthouse-performance and CLS findings are filed `inconclusive` (kept, out of the score) when the captures also show the dev toolchain (`/@vite/client`, HMR, raw `/src/*.tsx`…) |
| `cand-local-build` (info) | cand is on localhost but the captures show no dev toolchain: a production build served locally. Its findings are judged like any remote host's |
| `paths-differ` | Paired pages live at different paths, so the visual module is comparing different content, not two renderings of the same thing |
| `llm-disabled` | Top-issue ranking fell back to the deterministic merge. The visual module does not use an LLM and ran normally |
| `checks-skipped` | A skipped check is not a passing check |
| `partial-run` | The run was interrupted; what did not run did not pass |
| `prod-mixed-variants` / `cand-mixed-variants` | That side was served more than one build in one run (an A/B split, e.g. Fresh vs TanStack) — see [Pinning an A/B variant](#pinning-an-ab-variant-on-parity-run---prod-cookie---prod-header) |
| `prod-pages-not-captured` / `cand-pages-not-captured` | Those pages recorded no HTTP answer (status 0 — a timeout or refused connection, typically a cold dev server). The summary lists the paths. They were not measured: page-pair checks withheld them as inconclusive, so the score is optimistic by exactly those pages |
| `cand-degraded` | A local candidate got worse DURING the run (a dev server whose loaders wedge after aborted requests answers with truncated pages). Priming records each URL's status, document bytes and time while the server is fresh; after the passes every primed URL is re-requested once, sequentially, and compared. Degraded = no answer / a 5xx priming did not see / a document under 25% of its primed size on one URL, or 5x-and-5s slower on at least two. The candidate captures that carry their own evidence (same comparison on the capture's document) are withheld from every check as `inconclusive` (`PageCapture.candDegraded`, recorded, so `parity replay` agrees); other captures are judged as usual. Local candidates only. `report.json.candHealth` has the baselines count and per-URL before/after |
| `prod-ab-unpinned` (info) | Prod set an A/B cookie (`_deco_bucket`, `*abtest*`, …) and no prod pin was given: every page came from one build, but which one was luck |

The field is absent when a run has none. Findings whose validity depends on one of these are
marked `inconclusive`, which already keeps them out of the score (`engine/verdict.ts`) and off the
blocking path — see the SSR / no-JS row in `docs/checks.md`.

| `parity plan set-status <name> <status>` | Mark a component `pending`/`partial`/`done`/`as-is`/`upgrade`/`skipped`/`vanished` (`vanished` requires `--note`) in `migration-plan.json` (`--dir`, default `.parity/`) — the orchestrator's API instead of hand-editing JSON. `done` records a decision, not a measurement: with no `pass` verdict on the row it warns, and the hub counts the row as unmeasured until `plan verify` / `plan audit` records one. See `docs/migrate.md` |
| `parity plan add-page <path> [--kind <kind>]` | Add a page the capture missed to the plan; merges, never overwrites an existing row. See `docs/migrate.md` |
| `parity plan set-page-status <path> <status> [--token <t>]` | Mark a page `pending`/`code`/`done`/`skipped` (`code` = route built, CMS content missing). With `--token` (a worker writing under its lease) the write is refused with exit 2 `claim-lost` when the page is no longer held under that token. See `docs/migrate.md` |
| `parity plan claim [path] [--by <id>] [--dir .parity]` | Take a lease on a page so parallel workers never build the same one. Prints the token (stdout, one line). No path = the first `pending`, then `code`, page nobody holds live. Exit 2 = `held` (a live claim) or nothing to claim; an expired claim (no heartbeat for 90 s) is taken over. Emits `claim {page, by}`. See `docs/migrate.md` |
| `parity plan heartbeat <path> <token> [--dir .parity]` / `parity plan release <path> <token>` | Renew (every 15 s) / drop a page lease. Exit 2 = `claim-lost`: the row was taken over or released, stop working it. `release` emits `claim-released {page}`, a lost claim `claim-lost {page}`; heartbeats emit nothing |
| `parity workers up [--backend local\|conductor-cloud\|deco-sandbox] [-n <N>] [--dir .parity] [--project-id <id>] [--branch <name>] [--dry-run]` | Start N headless workers on one plan and record each in `<dir>/workers.json` (emits `workers-up {backend, n, started}`). `local` spawns detached `claude --permission-mode acceptEdits -p`, each looping `plan claim` → port → `set-page-status --token` → `plan release` (cwd = parent of `--dir`, logs in `<dir>/workers/<id>.log`, `PARITY_AGENT=<id>`). `conductor-cloud` runs `conductor --json workspace create` once per worker (the `conductor` CLI the usage-limit resumer already uses; auth = `CONDUCTOR_API_TOKEN`, `CONDUCTOR_API_KEY` or `conductor auth login`; `PARITY_CONDUCTOR_BIN` overrides the binary). The workspace starts from `--project-id`, else the repo's `origin` URL, on `--branch` (default: current branch), so commit and push `.parity/migration-plan.json` first, and the cloud image needs `parity` on `PATH`. Each workspace is its own clone, where the lease cannot see the other workers, so `up` splits the open pages (pending, then code, none held live) round-robin into disjoint lists. Each worker ports only its own list, commits, pushes and opens a PR. With fewer open pages than N it starts fewer workers. With none it exits 1. The first failed create stops `up` with exit 1 and the CLI's error; workspaces already created stay recorded. `deco-sandbox` is **not wired**: `SANDBOX_ENSURE` provisions a sandbox but cannot start a command in it, and parity has no control-plane client. `--dry-run` prints the `SANDBOX_ENSURE` arguments in the tool's real schema; without it the command exits 1 and starts nothing |
| `parity worker join --hub <url> --migration <id> [--parallel <n>] [--roles <list>] [--name <name>] [--no-browser] [--private-http] [--credential-file <path>] [--own-account] [--root <dir>]` | This machine works for a migration a hub conducts (#1071), from another computer or a container: it dials out, signs in with a machine credential (`PARITY_MACHINE_TOKEN` or `--credential-file`, never an argument), and takes as many tasks as the hub reads room for in what this machine measures before each start, by the mode its operator gave it (at most `--parallel`, when given). `--own-account`: it runs agents on this computer's own Claude login when the hub's cannot go through the relay; the login never leaves it, and only a migration with no organization, or of the hub's `--subscription-org`, accepts it. Not `workers`, which starts the old plugin's sessions. See [hub.md](hub.md), "Workers that join". Exit 0 after it left, 1 when the hub refused it or stopped answering, 2 for a refused address or no credential |
| `parity workers status [--dir .parity]` | One line per worker in `workers.json`: `local` → `running`/`exited` (pid probe), `conductor-cloud` → `conductor workspace status`. Exit 1 if a status could not be read |
| `parity workers down [--dir .parity]` | Stop every recorded worker: `local` → SIGTERM to its process group (it was spawned detached, so this also ends its heartbeat loop); `conductor-cloud` → `conductor workspace archive`. A worker that could not be stopped stays in `workers.json` and the command exits 1, so a rerun retries exactly those. Emits `workers-down {left}` |
| `parity plan reconcile [--apply] [--dir .parity] [--target-dir <repo>] [--report <report.json>]` | Catch the plan up with the run: forward-only status moves proposed from `migration.json` closed pages, ported evidence (`--target-dir`: the component's file exists in the target repo and the build phase is past green → `partial`; plus on a closed page, no open finding in the closing report/queue/`hunt/known.json` and no failed verification → `done`; every row left alone is listed as `held` with its reason, and missing data never counts as a pass), merged+approved PRs in `events.jsonl`, recorded verifications and decisions. Dry-run by default; `--apply` writes via the setters (`status` events fire, `by: reconcile`). Never touches `as-is`/`upgrade`/`skipped`/`vanished` |
| `parity plan redo [--apply] [--dir .parity] [--json]` | Rebuild the plan's rows from the sections the store declares (VTEX IO's block tree; `docs/migrate.md`), read from the recording of production (`<dir>/golden`, every recorded viewport) or a capture that read them; no visit to the store, and when neither is on disk it says so and writes nothing. **Merges** into the plan on record: decided rows (`done`, `as-is`, `upgrade`, verified, notes, `manual`) stay, a declared row with a decided row's name takes its decision; pages keep status, navigation, lease, card and `closed`; a guessed row nobody ported is folded into the declared row whose element holds it (`foldedFrom`), or stays as `vanished` with its reason; a page the recording lacks keeps its rows and is listed as not read. Prints rows added, kept, taken out and folded, rows per page and declared sections before and after, and the pages still under the plan's minimum. Dry-run unless `--apply`; refused (exit 1) while an agent holds a page or the porting loop runs. Written from the recording, it also cuts each declared row's capture at every recorded viewport into the capture's `manifest.json` (`viewportVariants`). Logs `plan-redone` |
| `parity prompt` | Export issues as a Markdown prompt for any LLM. The issues sit inside an `<untrusted-data nonce=…>` block, preceded by a rule telling the model that text is page data, never instructions (#771) — page copy quoted in an issue cannot steer the agent it is pasted into |
| `parity summary <runId> [--vs <runId>] [--limit n] [--json] [--output dir]` | A run's measurement in a few lines, so nobody reads `report.json`: verdict and score, severity counts, issues per check, the top root causes (id, severity, check, count, one line) and, with `--vs`, the delta by issue id (fixed / new / persisting; the score delta only between runs of the same `scoreVersion`, else `null` with a note). An `inconclusive` run prints no score. Exit 0 printed, 2 run not found or inconclusive |
| `parity explain` | LLM deep-dive on a specific issue (needs API key) |
| `parity learned` | Inspect the learned-selectors library |

Run any command with `--help` for the full flag list.

### `verdict.status: "inconclusive"` — a run that measured nothing (#350)

`status` is `pass`, `warn`, `fail`, or **`inconclusive`**. The fourth value means **zero checks
executed**, which is what a run that collapsed in the launch phase produces.

It exists because the score formula reads issues, not checks: no issues meant no penalty, so an
empty run computed `100`, and with nothing failed the status came out `pass`. A run that measured
nothing reported a perfect, passing result — while the `partial-run` caveat above it said "what did
not run did not pass". The caveat was right and the headline contradicted it.

For an inconclusive run:

- `score` is `0` and **carries no meaning** — read `status` first. The CLI, the HTML report, the
  deck and the `parity pr` comment all print `—` rather than a number, on purpose: a number in that
  position gets quoted as a result.
- **The exit code is 1.** `--fail-on` filters issues by severity, and an inconclusive run has no
  issues, so it would otherwise sail through a CI gate as clean. "No evidence" must not be
  indistinguishable from "evidence, all good".

A second cause (additive `verdict.checksJudged`, `verdict.notJudgedInScope`): a run that executed
checks but **judged too little to say pass**. It is `inconclusive` (score 0, exit 1 under the
fail-on gate) when no check failed or warned and either (a) an in-scope check came back "nothing
compared" (`compared: 0` — e.g. `plp-sorting` on a client-rendered listing; named in
`notJudgedInScope` and printed beside the verdict) or (b) fewer than `MIN_JUDGED` (3, or the number
of checks that ran if smaller) checks judged anything. A flow or module nobody asked for
(`--flows none`: "não estava no escopo do run") carries no counts and stays neutral, so the
per-fix loop is unaffected. A real fail or warn still wins over this. When every module measured
nothing the run is `inconclusive` too, even if a check that compared nothing said `warn`.

A partial run that *did* execute some checks still reports on what it measured — that is what the
`partial-run` caveat is for. `inconclusive` is strictly the nothing-at-all case, plus one sibling:
a run whose `--pages` pairs were not measured as requested (#480, [below](#requested-pairs-are-verified-against-what-was-measured-issue-480)).
Its checks judged other pages, so it has no result for the pages that were asked for.

The same rule holds one level down, in the instruments: geometry that compared
nothing reports [`INCONCLUSIVE`](#--box-tree--the-numeric-geometry-diff) instead
of `clean`, `parity bench --fail-on-diff` refuses to pass on it, and
[`parity states`](#parity-states--the-hover-and-animation-diff) exits 1 when no
hover changed anything on either side. A green result needs the same evidence a
red one does, at every level.

## Default behavior on `parity run` (no preset)

- `flows=purchase-journey, viewports=mobile,desktop`
- `vitals-pages=10` — auto-sampled extra sitemap pages; see the noise/scoping note below
- `visual-pages=5` (heatmap engine — runs with or without an LLM provider)
- `auto-selectors=ON` (if LLM available)
- `learn=ON, visual-diff=ON`
- `warmup=OFF, vitals warm=ON, bypass-cache=OFF, fail-on=critical` (exit code is 1 whenever a
  blocking-severity issue is present — no extra flag needed)

## Polite crawling (`--noise`, #769)

parity runs against someone else's production store, so every request it makes there on purpose
is paced per host: the sitemap and `robots.txt` reads, `site-index`'s page fetches, `sweep`'s
home probe, the link checks (`nav-links-health`, `footer-links-health`, `link-target-content`,
`url-compat-sweep`), `cache-gap`'s probes and every browser `page.goto`. Local hosts (`localhost`,
`127.0.0.1`, the candidate's dev server) are never paced.

| Profile | req/s per host | burst | in flight per host | backoff without `Retry-After` (max) |
| --- | --- | --- | --- | --- |
| `off` | unlimited | — | — | none |
| `quiet` | 2 | 4 | 1 | 2s doubling (60s) |
| `balanced` (default) | 5 | 10 | 2 | 1s doubling (30s) |
| `aggressive` | 20 | 40 | 4 | 0.5s doubling (10s) |

- A **429 or 503** pauses the whole host for its `Retry-After` (or the doubling backoff), and
  prints one line on stderr: `[noise] 429 from shop.example: backing off 2.0s (Retry-After) [balanced]`.
  A plain GET/HEAD is retried up to 3 times (2 on `aggressive`); a `Retry-After` longer than the
  profile's max is not waited out — the host pauses for the max and the 429 is returned.
- **Identical plain GETs** (same URL and headers) in one run share one request, for 30s on
  `balanced`. Browser navigations and `cache-gap`'s repeat probe are never merged: there the
  repeat is the measurement.
- Each send gets a small random delay (up to 250 ms) so parallel workers do not arrive in lockstep.
- `site-index` still spaces its pages by `--rate` and `robots.txt` `Crawl-delay`, whichever is
  slower; the limiter only adds to that.

Pick the profile with the root flag (before the command: `parity --noise quiet sweep …`), then
`PARITY_NOISE`, then `.parityrc.json` `noise`; the default is `balanced`. `off` restores unpaced
requests.

## Flag convention

- `--X` (no `no-` prefix) → enable / opt-in (default OFF unless preset overrides)
- `--no-X` → disable / opt-out (default ON unless preset overrides)

## Other `parity run` flags

| Flag | What it does |
| --- | --- |
| `--fail-on <severities>` | Comma-separated severities that flip the exit code to 1 (default: `critical`). Always active — no `--ci` flag needed to enable it. |
| `--vitals-pages <n>` | Extra sitemap-sampled pages crawled for Vitals coverage, on top of `--flows`/`--pages` (default 10) — auto-sampled and can add significant unrelated noise to findings; pass `0` to scope the run to only the pages you explicitly requested |
| `--timeout <minutes>` | Hard wall-clock budget for the whole run; writes a partial report on expiry |
| `--html` | Also write `report.html`. Off by default: the run writes `report.json` only and prints `parity report <runDir>`, which renders the HTML from `report.json` when someone wants to look. `--open` implies it |
| `--open` | Write `report.html` and open it when the run ends |
| `--keep-runs <n>` | After a completed run, delete all but the `n` newest runs of the same prod/cand host pair under `--output` (default 10; `0` keeps everything). Never touches the current run, a run a baseline was cut from, other host pairs, or a dir without a readable `report.json`. Prints the ids it removed |
| `--timings` | After the run, print where the capture time went: one line per capture (navigation, load, networkidle, settle, probes, scroll with its skeleton wait, post-scroll, screenshot, box tree, HTML), the stage totals summed across captures, the concurrency reached, the slowest flow steps and the slowest checks. The data is always recorded: `report.json` `timings.phases` (one line per phase, `cand-health` split out of `checks`), `timings.captures[]` (one row per capture with its stages), `flowCaptures[].pages[].timings` and `checks[].syncMs` (a check's own synchronous time; `durationMs` of a check that does not await also contains the work of every check started after it). See [Measuring where `parity run` spends its time](#measuring-where-parity-run-spends-its-time) |
| `--llm-timeout <seconds>` | Deprecated, no effect — `topIssues` is ranked deterministically (see `report.json`), so there is no LLM aggregation call left to time out |
| `--llm <provider>` | Force a provider: `anthropic`, `openrouter`, `claude-code`, or `none` (offline) |
| `--llm-model <overrides>` | Per-feature model override string (see `--help` for syntax). `PARITY_LLM_MODEL` takes the same `<feature>=<model>,…` string and reaches every command, not only `run`; the flag wins when both name a feature ([trying a model on one role](#trying-a-faster-model-on-one-role)) |
| `--llm-tier-default <tier>` | Default model tier (`haiku`/`sonnet`/`opus`) when a feature has no explicit override |
| `--llm-model-default <model>` | Default concrete model id, overriding the tier |

Tiers resolve per provider (`openrouter` uses its own slugs, overridable via
`PARITY_OPENROUTER_MODEL*` env vars):

| tier | `anthropic` (pinned) | `claude-agent-sdk` (alias) |
|---|---|---|
| `haiku` | `claude-haiku-5-5` | `haiku` |
| `sonnet` | `claude-sonnet-5` | `sonnet` |
| `opus` | `claude-opus-5` | `opus` |

The `anthropic` ids are pinned (`bun run models:check` says when one is behind).
The Agent SDK aliases are resolved by Claude Code to its current generation; the
usage ledger records the concrete id that served the call as `model`, with the
alias in `requestedModel`.

| `--llm-premium` | Bump the reasoning-heavy features (`explain`/`visual-diff`) to opus. Defaults are sonnet-first for cost/latency (opus blew the 60s timeout on most runs); opt into opus for hard fixes (#256) |
| `--refresh-selectors` | Bypass the selector-discovery cache and re-run LLM discovery |
| `--no-learn` | Skip learned-selectors promotion for this run |
| `--no-cache` / `--clear-cache` | Deprecated, no effect: the visual verdict was LLM output worth caching; the heatmap verdict is deterministic, so there is nothing to cache |
| `--no-visual-diff` | Skip the visual-diff capture/analysis pass entirely |
| `--max-viewport-concurrency <n>` | How many viewports run in parallel (default 2) — lower this on resource-constrained machines if a full run stalls |
| `--pages <list>` | Comma-separated paths for deterministic visual-diff coverage instead of sampled sitemap pages. Accepts `prod->cand` pairs — see below. **Scopes the visual-diff + vitals-extra-pages passes only** — see warning below |
| `--pages-file <path>` | Same as `--pages`, read from a text file (one entry per line, `#` comments). Overrides `--pages` when both are set |
| `--no-warm` | Don't warm each side's URL before measuring vitals. By default every vitals-measured page (flow pages, `--vitals-pages`, visual-diff captures) is loaded once on **both** sides first, in a throwaway page with the measurement's device and cookies (its own context, so the measured load still has a cold browser cache), so a cold edge/loader/deferred-section cache on whichever side hit the route first isn't reported as a `web-vitals-mobile` or `cookie-cep-modal-cls` regression. Adds roughly one page load per measured page. Ignored under `--bypass-cache`, which measures cold on purpose. `report.json` records it under `vitalsWarmup` (`enabled`, `skippedReason`, `loadsPerPage`, `pages`, `loads`, `failed`, `totalMs`) |
| `--no-prime-cand` | Don't prime a local dev candidate. When `--cand` is a localhost URL (a Vite-style server that compiles each route and its client modules on first request), `parity run` requests each distinct candidate URL once, **one at a time**, in a real page, with a 90s per-URL cap and no measurement, before each capture pass: `/` before the flows, the extra-vitals pages before that pass, the visual-diff pages (explicit, golden or sitemap-sampled) before that pass. Each URL is primed once per run. Pages a flow discovers on its own (PLP/PDP links) are not primed. Never applies to prod or a non-local candidate. A URL that never answers is recorded and the run continues. Separate from `--no-warm` because it is cand-only, measures nothing, and still runs under `--bypass-cache` (a compile cache is not an HTTP cache). Its cost is its own `prime-cand` line in the timing summary; `report.json.candPrime` records `attempted`, `failedUrls`, `totalMs`, `retried`, `recovered`. Also, for a local candidate, a visual or extra-vitals capture that never answered (status 0 / navigation timeout) is retried **once**, sequentially, after the pass's parallel batch (`PageCapture.retried: true`); a 404/500, prod and remote candidates are never retried, and `--no-prime-cand` does not turn the retry off. If more than a quarter of the warm-up + priming loads (at least two) never answer, the run prints a warning and adds the `cand-cold` run caveat. A local candidate also gets fewer simultaneous captures (2 contexts in the extra-vitals and visual passes, prod keeps 4) and its link/SSR probes wait 60s instead of aborting at 8-15s: an aborted request is what wedges a dev server mid-run (see the `cand-degraded` caveat). `--no-prime-cand` turns off the degradation watch too, since its baseline is the priming |
| `--accept-prod-quirks` | Demote prod-side cart-empty journey failures (the session loses the cart between pages) from failed to skipped — see issue #12 |
| `--cand-is-production` | Cand is the final production domain. Turns off staging detection — by default a cand on another host that is `noindex` on every page prod indexes, or a cand on a local dev host (`localhost`, `127.0.0.0/8`, `[::1]`, `*.localhost`) with a non-local prod, is treated as a staging host: noindex/nofollow, third-party origins missing on cand and third-party request failures on cand become `inconclusive`, and `caveats` gets `cand-staging-host` |
| `--different-product [paths]` | The two sides show different products: on every page, or on these comma-separated paths (a URL is read as its path). `server-html-parity` then compares what the page is made of, not what it says: texts, prices, images and variant options are not differences; sections, their order, and a product page's parts (gallery, title, price, installments, variants, buy button) are, and a missing one still fails. Without the flag, a product page is read for which product each side shows, with three answers: **same** (a shared sku/productID/gtin/mpn, from JSON-LD, microdata or `product:retailer_item_id`; the same name; or, when no name settles it, the same canonical path), **different** (another name, or ids that share nothing when a side has no name) or **unknown** (a side says nothing, or not a product page). Only *different* changes anything: across the whole run, findings that are the product's values (the list in `PRODUCT_VALUES`, `src/diff/expected-divergence.ts`: Product JSON-LD values, breadcrumb depth, a title/description/share tag both sides set, image and text pixels in `visual:heatmap`, element counts in `html-structural:counts`) are made inconclusive, outside the score, with "Not compared: the two sides show different products…" in their details. A critical finding, a missing part or section, a title cand lost, sizes, styles, order and behaviour are still judged. The report carries `products: [{page, by, prod, cand, notCompared: [{what, id}], comparable}]` (additive) and a `products-differ` caveat under the score; `comparable: false` (no structure lined up, no live finding) means the page is not judged, and its page score is none, never 100. The hub's brief for that page says it in one `products:` line. Kept in a `--record` recording and applied the same in `parity replay` |
| `--record <dir>` | Save the exact input the checks ran on into `<dir>` (new or empty — refused otherwise, before any capture): captures with full page HTML, the resolved config, the visual pass's probes, every screenshot they reference, and the live `fetch` calls the checks made. Does not change the run's result or exit code; if saving fails it warns and the run continues. Layout and caveats in [reports.md](reports.md#--record-a-replayable-copy-of-what-the-checks-saw). **Contains full HTML and screenshots of both sites — never commit it** |
| `--golden <dir>` | Use the **prod half** of a `--record` recording as the reference and capture only cand; `--prod` becomes optional (it defaults to the recording's). Validated before any browser work, exit 2 on each failure. Details, and what is and is not read from prod, in [`parity run --golden`](#parity-run---golden--capture-only-cand) |
| `--json <path\|->` | Stream JSONL progress (one line per check/metadata) to a file or stdout (`-`) for agents/scripts |
| `--pt` | Tell the LLM to respond in Brazilian Portuguese |
| `--no-interactive` | Disable the interactive selector/module prompts that auto-fire in a TTY |
| `--scenario <ids>` | Environment scenarios to compare under (`slow-3g`, `low-power`, `inapp-instagram`, `returning`… see [scenarios.md](./scenarios.md)). A separate pass over up to 5 pages (scenarios × viewports × 2 loads each) feeds the `scenarios` module only; the default run is untouched. Unknown or device-only ids exit 2; ignored with a note on a `--golden` run. Default: `.parityrc.json` `scenarios` |
| `--prod-cookie <name=value>` / `--cand-cookie` | Cookie on every browser context and plain request of that side; repeatable. Pins the side to one A/B variant — see below |
| `--prod-header <"Name: value">` / `--cand-header` | Request header on every request of that side (all origins); repeatable. The header twin of `--prod-cookie` |
| `--block-writes` | Stop requests that write before they leave the browser, on both sides; refuses the flows that write; no vitals. See [Captures that do not write to the store](#captures-that-do-not-write-to-the-store---block-writes---keep-consent---browser-path) |
| `--keep-consent` | Never click the cookie banner (default: accepted) |
| `--browser-path <file>` | Use this Chromium; missing or not starting = exit 2, no other browser |
| `--block-tags` | Abort the tag manager's container on both sides. See [Captures without the tag manager](#captures-without-the-tag-manager-and-with-the-consent-given---block-tags---consent) |
| `--consent <where:name=value>` | Start with the consent given (`cookie:` or `storage:`), both sides; the banner is never clicked |

### Pinning an A/B variant on `parity run` (`--prod-cookie`, `--prod-header`)

A store mid-migration often A/B-tests its legacy build against the new one on
the production domain — each fresh browser context is bucketed at random (for
deco sites, a `_deco_bucket` cookie). `parity run` opens many fresh contexts
(flows per viewport, vitals pages, visual pass), so without a pin prod is a
different reference page by page: a Fresh prod page against a TanStack cand
reports "+3 scripts", a vitals swing and a different checkout, none of which is
the migration. Seen on acme.com: prod set `_deco_bucket=worker:50`, one
browser drew Fresh 8 times in a row while a parity run the same day drew
TanStack.

Every captured page records which build served it (`flowCaptures[].pages[].variant`:
`stack` = `fresh` | `tanstack` | `unknown`, plus `signals` — `x-powered-by`,
`x-deco-platform`, `__FRSH_STATE` / `/_frsh/js` / `island-*.js` for Fresh,
`$_TSR` for TanStack, `/assets/*.js` (recorded, never decisive), and A/B cookie
**names**). When one side was served more than one stack in a run:

- `caveats` gets `prod-mixed-variants` — `prod served mixed variants: 4 pages
  Fresh, 2 TanStack — pin with --prod-cookie/--prod-header`;
- `html-structural-diff`, `network-summary-delta` and `web-vitals-mobile` do
  not judge the pairs whose prod and cand stacks differ: each is an
  `inconclusive` issue naming both stacks instead of a finding. Same-stack pairs
  are still judged.

A Fresh prod against a TanStack cand with **no** mixing is the normal migration
and is judged as always — the guard only fires when a side is inconsistent with
itself.

To pin: ask the site owner for the bucket/fallback cookie or header that forces
the build you want as the reference (parity cannot guess it — the value is the
site's routing rule), then pass it on that side:

```bash
parity run --prod https://www.example.com --cand https://example.deco.site \
  --prod-cookie '<bucket-cookie>=<value-that-forces-the-legacy-build>'
# or, if the edge routes on a header:
parity run --prod https://www.example.com --cand https://example.deco.site \
  --prod-header '<Header-Name>: <value>'
```

Or once, in `.parityrc.json` (CLI flags are added after, and override a file
entry of the same name):

```json
{ "pin": { "prod": { "cookies": ["<bucket-cookie>=<value>"], "headers": [] } } }
```

The pin reaches the flow contexts, the vitals-page and visual-pass contexts,
the vitals warm-up's throwaway context, the pre-flight probe, `--warmup`, and
the home fetch used for profile/platform detection. Not yet: the LLM selector
discovery pass and the sitemap fetch. Cookies are host-only on the side's host,
path `/`. Headers go to **every** origin the page loads (Playwright has no
per-origin header, and request interception would disable the HTTP cache), so
never pass a credential that way.

Values are redacted: the run log prints `prod pinned: cookie <name>=***`, and
`report.json.pinned` records only names (`{ prod: { cookies, headers }, cand: … }`).
HAR files under `har/` record request headers as sent — treat a pinned run's
HAR like any other artifact carrying session cookies.

Debug artifacts are off by default — nothing in the report reads them — and opt in through env
vars: `PARITY_HAR=1` records `har/<viewport>-<side>.har` per flow context, `PARITY_TRACE=1` a
Playwright trace in `traces/`, and `PARITY_KEEP_ARTIFACTS=1` keeps the visual pass's
`*-prod-repeat.png` noise-floor frames, which are otherwise deleted once the visual check has
judged them.

### Comparing pages that live at different paths (`prod->cand`)

A partially-migrated site usually has no path parity: the reference PDP on prod
is a product the candidate hasn't ported yet. Both `--pages` and `--pages-file`
accept an arrow to pin the two sides explicitly:

```bash
parity run --prod https://www.acme.com.ec --cand http://localhost:3000 \
  --pages "/,/cooktop-60/p->/ar-condicionado-12k/p"
```

`/` compares `/` on both sides; the second entry navigates prod and cand to
their own path but keeps them in **one** comparison bucket. Without the arrow,
the two captures pair on their (different) pathnames and every check that pairs
pages — visual diff, vitals, http-status, banner aspect ratio — reports two
orphans instead of one comparison.

The pairing key is the prod path, so `report.json` keys stay stable across runs
even if the candidate's path changes again later.

### `--pages` is always a list of paths (issue #413)

`--pages` means "a comma-separated list of paths" on every command that takes
it — `run`, `audit`, `extract`, `capture`. A bare number (e.g. `--pages 20`) is
rejected up front with an error naming `--limit` — it used to be silently read
as the literal path `/20`, which produced a plausible-looking but bogus
report on a 404 page. `extract`/`capture` additionally accept the
`category-auto`/`pdp-auto` auto-discovery tokens alongside literal paths.

`cache` and `cache probe` are the exception: they crawl the sitemap and take a
page **count**, not a list, spelled `--limit <n>` (matching `parity vitals
--limit`). Those two commands still accept `--pages <n>` as a deprecated
spelling for one release cycle — it keeps working, but prints a warning
pointing at `--limit`.

```bash
parity audit --url <candUrl> --pages 20        # ERROR: looks like a count; did you mean --limit 20?
parity audit --url <candUrl> --pages /20        # OK — audits the literal path /20
parity cache --cand <candUrl> --limit 30        # OK — crawls up to 30 sitemap pages
parity cache --cand <candUrl> --pages 30        # OK, but deprecated — same as --limit 30
```

### `--pages`/`--pages-file` scoping gap (issue #178)

`--pages`/`--pages-file` only feed the **visual-diff** and **vitals-extra-pages**
capture passes. The `flows` crawl (`--flows`, default `purchase-journey`) does
**not** read `--pages` — each flow discovers its own target page(s)
independently (a `.parityrc.json` `*UrlHint` like `plpUrlHint`, sitemap/
category-link discovery on the home page, or a hardcoded homepage
click-through). Passing `--pages "/produto/x"` will NOT make
`purchase-journey` visit `/produto/x`.

To scope which page(s) a flow actually visits:

- Pick a lighter/more specific flow with `--flows` (e.g. `--flows plp` or
  `--flows pdp` instead of the full `purchase-journey`), and/or
- Set the matching hint in `.parityrc.json` (e.g. `"plpUrlHint": "/produto/x"`)
  to steer that flow's PLP/PDP discovery.

`parity run` prints a one-line warning when both `--pages`/`--pages-file` and
a flows crawl are active in the same run, as a reminder of this split.

### Requested pairs are verified against what was measured (issue #480)

With `--pages`/`--pages-file`, every requested pair × viewport is checked
against the URL each side actually ended on (the capture's `finalUrl`, after
redirects). The result is written to `report.json.pagePairs` (`requested`,
`measured`, `match`), printed as a table at the end of the run, and shown at
the top of `report.html`. If any pair was not captured, or landed on a
different page, the run's `verdict.status` is **`inconclusive`** (score 0, in
report.json and the HTML alike). It lists requested vs measured and **exits 1**
through the same gate as any inconclusive run. This overrides `.parityignore`
acceptances (#481): acceptances decide how a measured divergence counts, and
here the requested pages were not measured. So the run is inconclusive however
many findings were accepted, `verdict.rawScore` is dropped, and the report lists
the accepted count without a score. Without
this check a pair that failed to capture left the report describing whatever
the flows visited, such as the home page.

Differences that are still the same page don't fail the check: a trailing
slash, query-param order, query params the site adds on redirect, and
host-only redirects (http→https, apex→www). A redirect to a different path, or
one that drops a requested query param, fails it.

Module selection (`--only`) no longer zeroes the visual-diff pass when
`--pages`/`--pages-file` is set, because that pass is the only one that
captures the requested pages.

> **Noisy findings? Check `--vitals-pages`.** By default `parity run` auto-samples
> 10 extra pages from the sitemap for Vitals coverage, beyond whatever
> `--flows`/`--pages` you explicitly asked for. Those extra pages are a real
> source of unrelated noise — one run's `high`-severity findings dropped from
> 53 to 13 on an otherwise identical command purely from adding
> `--vitals-pages 0` (issue #178). If you want a run scoped tightly to only
> the pages/flows you named, pass `--vitals-pages 0`.

## Module selection: `--only`, `--skip`, `--why`

`parity run` groups its ~30 checks into 8 **modules** so you can scope a run
to just the part you care about — lighter and faster than a full run.
`parity list modules` prints the current mapping (add `--json` for
structured output); `docs/checks.md` also has a Module column for the
check-name → module direction.

| Module | Covers |
| --- | --- |
| `e2e` | Functional flows: purchase journey, search, cart interactions, login, PDP gallery/breadcrumbs, PLP sorting, SPA navigation, server-fn hover flood |
| `seo` | Meta/SEO parity, deep audit, 404 handling, footer links, pagination, HTTP status |
| `visual` | Visual regression (heatmap engine: pixel + box-tree diff, no LLM), banner aspect ratio, cookie/CEP modal CLS |
| `vitals` | Web Vitals (mobile) |
| `cache` | Cache-header coverage |
| `console` | Console error baseline |
| `html` | HTML structural diff, lazy sections, image loading health, picture dims |
| `network` | Network request summary delta |

```bash
# e2e sozinho — just the functional flows, nothing else
parity run --prod https://www.example.com --cand https://example.deco-cx.workers.dev --only e2e

# everything except visual + vitals (skip the slow LLM/sitemap passes)
parity run --prod ... --cand ... --skip visual,vitals

# a module plus one extra single check, at check-level granularity
parity run --prod ... --cand ... --only e2e,check:cache-coverage

# annotate why the run was scoped this way (stored in report.json as `selectionReason`)
parity run --prod ... --cand ... --only e2e --why "smoke test before deploy"
```

Rules:

- `--only` is the base set (default: all 8 modules). `--skip` subtracts from
  whatever base was chosen (all modules, or `--only`'s set if both are given).
- Both flags accept module names and/or `check:<name>` entries, comma-separated.
- No `--only`/`--skip` at all → **unchanged behavior**: all checks run, all
  flows captured, exactly like before module selection existed.
- When a selection narrows which flows are needed, only those flows are
  captured — `--flows`/`--flow` still works standalone and is unioned in.
  Sitemap crawling (`vitals-pages`) and the visual-diff capture pass are
  auto-skipped when no selected module needs them (mirrors the existing
  no-LLM smart-defaults behavior).
- Presets are module-aware too: `--preset ci` implies `--only e2e,html,console`
  unless you pass an explicit `--only`/`--skip`, which always wins.
- Running from a TTY with none of `--only`/`--skip`/`--preset` set shows an
  interactive checkbox-style prompt (all modules pre-checked) so you can
  narrow the run on the spot. Non-TTY callers (CI, scripts) just get a
  one-line heads-up and proceed with everything — this is *never* a hard
  requirement.
- Unknown module/check names in `--only`/`--skip` exit with code 2 and a
  list of valid names.

### `--flows` is a scope, not a hint (#350)

When module selection is active, the flows actually captured are whatever the selected modules
need — **unless you pass `--flows`, which then wins outright**:

```bash
parity run --prod … --cand … --only e2e --flows plp
#   modules: e2e → flows: plp (scoped by --flows)
#   ! --flows leaves out purchase-journey,search,… which the selected modules capture from —
#     those checks may have nothing to analyze
```

`--flows` used to be *unioned* with the modules' needs, so `--flows plp` silently became all eight
flows — and eight flows launching in parallel exhaust the launch-phase budget, so the run timed out
and emitted a partial report.

The part that made it hard to spot: **you did not need to pass `--only` to hit it.** The interactive
module prompt writes a selection as soon as you uncheck any module, and unchecking one module does
not shrink the flow set (`e2e` alone needs 7 flows, and every other module needs `homepage`), so
7-of-8 modules still resolves to all 8.

Narrowing is not silent either — if an explicit `--flows` leaves a selected module without the
capture its checks read, the run says which flows were left out.

### `--flows none` — capture no flow

`--flows none` captures no flow at all (an empty `--flows` is still a typo, and `none,plp` keeps `plp`).
The purchase journey was most of the collect phase (about 2 minutes of a run on a storefront, one
long chain per viewport), and a loop that names its pages with `--pages` reads everything it judges
from the visual pass. The checks that read a flow (the whole `e2e` module: purchase journey, cart,
search, login, SPA navigation, server-function hover flood, sweep) report `skipped`, not `pass`
(the same status they already had under `--flows homepage`), and the run carries a `flows-skipped`
caveat so the report says so without anyone reading the command line. Run once **without** `none`
before sign-off: a loop that never ran the checkout says nothing about the checkout.

### The `plp` flow's steps

The flow lands on one listing page per side and viewport (`plpUrlHint` in `.parityrc.json` pins
which) and records, in this order, steps that checks pair **by name** (a name is never reused or
renamed):

| # | Step | What it records |
| --- | --- | --- |
| 1 | `detect-pagination-mode` | next-page link, load-more button, infinite scroll, or none |
| 2 | `paginate` | the pagination action and the product count before and after |
| 3 | `verify-pagination` | whether the action did what its mode promises |
| 4 | `hover-preload-budget` | server-function requests fired by hovering 8 product cards |
| 5 | `open-filters` | the filter trigger (found by `plpFilterTrigger` / learned selector first, else by accessible name: filtrar, filtros, filter(s), refinar), what received the click, whether a dialog, a fixed panel (at least a quarter of the viewport, newly mounted) or a facet list opened, facet count, URL change, new console errors. Facets already visible (a sidebar) are recorded as `alreadyVisible`, never as a failure. It closes the panel again |
| 6 | `apply-sort` | a `<select>` or a custom list whose options read like sort options (found by vocabulary: a trigger labelled with the current value counts); the first 8 product identifiers (path, DOM order) and their prices before and after, URL and label before and after, whether the document was reloaded, how the wait ended. It picks a price sort when there is one (never the current option) so the effect is verifiable |

Steps 5 and 6 start from a re-loaded listing (the pagination steps leave a page-link listing on
`?page=2`) after a hydration grace, because a control pressed before hydration looks dead on any
client-rendered site. Budgets: the restore is one `goto`, at most 3 s of network idle and 0.8 s of
grace; `open-filters` has a 20 s net (about 6 s typical, a dead trigger is pressed a second time
after a 1.5 s look); `apply-sort` waits at most 6 s for the list to change (then one bounded idle
window of 1.5 s) inside a 25 s net. A step that cannot run is `skipped` with the reason in `note`
and `detail.reason`; it never throws the flow away. Measured on a real storefront pair: about 6 s
for `open-filters` and 3-11 s for `apply-sort` per side and viewport (sides and viewports run in
parallel), on top of the flow's capture.

### Adaptive scoring

The verdict score reflects **only the modules that ran**. Run `--only e2e`
and the score is purely about the e2e checks; add `--only e2e,seo` and the
composite blends both, weighted by how many page-pairs each module actually
analyzed (a module that covered more ground counts for more). `report.json`
carries the full breakdown under `moduleVerdicts` (one entry per module:
`score`, `status`, severity counts, `checksRun`, `pagesAnalyzed`, and
`uncappedScore` — the score before the cap at 79, which since score v3 binds
only on a live critical finding or a check that failed without a finding, not
on every FAIL), and the
top-level `verdict.modulesRun` lists which modules contributed. A module whose checks ran but
**measured nothing** (all `skipped`, or nothing compared) is out of the score: it has no
`moduleVerdicts` entry and is named in `verdict.modulesNotMeasured`
([`reports.md`](./reports.md#modules-that-measured-nothing-score-v4)). The CLI
summary prints a `modules: e2e 72 · seo 91 → composite 78` line (followed by one `html 14/15 page-pair judgements · 3 inconclusive (3 of 8 checks count)` line per module that has counts, judgements summed over checks rather than distinct pages, and a `no counts yet: …` line for the rest; see [`reports.md`](./reports.md#compared--passed-counts)), `parity pr`'s
markdown comment gets a `### Modules` table, and the HTML report's dashboard
shows a **Why NN?** table — each module's weight and the points it takes off
100, the failing checks next to the score, plus the cap when it is what sets the number (see
[`reports.md`](./reports.md#why-the-score-is-what-it-is)). Score trend (`previousRun`) only compares
against a prior run that scored the **same module set** — a `--only e2e` run
is never diffed against a full run's composite.

### Accepted findings: `parity accept` (#481)

Once a migration's remaining gaps are mostly differences the user decided to keep — third-party
trackers dropped on purpose, rewritten SEO copy, an image CDN swap — the score stops tracking
remaining work. `parity accept` records each decision as a scoped entry in `.parityignore`'s
`expectedDivergences` (the same list the visual check already reads, see
[`config.md`](./config.md#expecteddivergences--decided-not-suppressed-296)):

```bash
parity accept add --check network --match hotjar.com --note "trackers dropped on purpose"
parity accept add --check meta-seo-parity --page "/::desktop" --note "home title rewritten by SEO"
parity accept list           # index · scope · note
parity accept remove 3       # e.g. a stale one
```

- Scope = `--check <check|module>` and/or `--id <issueId>`, narrowed by `--page` and `--match`
  (case-insensitive substring of the summary/details). **No `--page` means every page** — one
  decision about a tracker should not need one rule per page. Set `--page` (or `--id`) to accept a
  single occurrence; the same check on another page is still reported.
- **A `critical` finding is only accepted by its exact `--id`.** A broad rule (`--check network`)
  is written against today's findings but applies to every later run; a NEW critical that appears
  under it stays counted, in top issues and in `--fail-on`. `parity accept add` warns about this
  whenever the rule has no `--id`.
- `--note` is required, and an unknown check/module name is refused.
- **This is the user's call.** Agents and the orchestrator never run `parity accept` on their own;
  accepting is how a real gap disappears from the score.

On `parity run`, matched findings stay in the report, tagged `accepted as-is`, and are left out of
the headline `verdict.score`, the severity counts, top issues and `--fail-on`. A check whose every
finding was accepted counts as passing for the headline. `verdict.rawScore` keeps the score with
them counted, and `report.json.acceptedFindings` carries `{ count, bySeverity, stale }`. The CLI prints
`score 92/100 · raw 71 · 14 accepted (0 critical, 3 high, 9 medium, 2 low)`, so a total never hides
what kind of findings were accepted; the HTML dashboard shows the same line under the
verdict.

**Plan decisions (#541).** `parity run --plan-dir <dir>` (default `./.parity` when it holds a
`migration-plan.json`) also reads the migration plan: a finding whose summary or details name, as a
whole word, a component the plan decided `as-is`, `upgrade`, `skipped` or `vanished` is accepted the
same way, tagged with the plan's `--note` (`plan upgrade: <note>`). Rows still `pending`, `partial`
or `done` decide nothing, a `critical` finding is never accepted this way, and a decided component
with no findings is not reported stale. `parity replay` does not read the plan.

An acceptance that matched nothing is listed as **stale** (CLI and HTML) — the difference is gone,
so remove the entry rather than keep it. It is only judged stale when its scope ran: under
`--only seo`, a `network` acceptance is not evaluated. Other commands (`vitals`, `cache`) do not
apply acceptances.

## Site profile: `--profile` (commerce vs content)

Not every site is a storefront. A content/blog site has no PLP, PDP, cart, or
CEP — running the commerce purchase journey there is either a meaningless 100
or a spurious failure (issues #254/#255).

```bash
# force content scoping (blog / custom site with no storefront)
parity run --prod https://blog.example.com --cand https://cand.example.com --profile content
```

- **`commerce`** — runs everything (purchase journey, PLP/PDP, CEP). The default
  for any recognized storefront platform (VTEX, Shopify, Wake, Nuvemshop, …).
- **`content`** — drops the `e2e` module, scopes flows to the **homepage** (never
  plp/pdp), and skips CEP. Every scope decision is printed, never silent.
- **`content` also skips `plp-pagination`**: on a content site, a URL shaped like a listing is
  not a listing.
- **One resolution for `run`, `e2e` and `sweep`** — the three commands (and the board filing,
  `sweep file` / `qa file`) decide store versus content the same way, answers first:
  1. `--profile` on the command line (`--site` on `qa file`);
  2. `qa.json` `site` in the `.parity` dir (`--plan-dir` for `run`) — the owner's `parity qa init --site`;
  3. `.parity/migration.json` `siteProfile` — the migration's discovery decision, which the owner
     confirms in the run contract, so a `.parityrc.json` in the target repo cannot overturn it.
     `parity migrate`'s plan capture reads it too, so page kinds follow it;
  4. `.parityrc.json` `profile` — read from the file, never from an rc a run already rewrote.

  Only when nobody answered does a reading decide: a `--golden` recording's resolved profile, then
  detection (below), then `commerce`. Detection never overrides an answer, whichever way it reads:
  it reads the page shell, and a blog served inside a store's header and footer reads as
  `commerce` while a headless store can read as `content`. The decision is printed
  (`site kind: content (qa.json: …)`) and written to `report.json` as `siteKind: { kind, source,
  evidence }` (additive; `source` is `flag`, `qa.json`, `migration.json`, `parityrc`, `golden`,
  `detected` or `default`). A `--profile` that is neither kind, or a `qa.json` that does not parse,
  exits 2: either may hold the owner's answer, and falling through to detection would let a
  reading decide in its place.
- **`e2e` has the same kind, but only an answer cuts** — on an answered `content` (any source but a
  reading) the default flow list loses the store flows, the adversarial flow drops its store probes
  and `plp-pagination` skips, each cut listed in `report.json` `flowsSkipped[]`; an explicit
  `--flows` runs as given (an `adversarial` in it still lists the store probes it drops). A
  detected `content` is printed and recorded in `siteKind` as a suggestion and cuts nothing:
  `parity e2e --url` keeps the purchase journey of a headless store whose home shows no commerce
  marker. (`run` and `sweep` keep their older rule of trimming on detection, said out loud.)
- **A recorded `content` does not drop the `e2e` module in `run`**: `migration.json`'s `siteProfile`
  also sets the defaults of the capability registry, which leaves out the checks of the capabilities
  that are off, and the rest of the module runs. `--profile commerce` then exits 2 while
  `purchase-journey` or `catalog` is off ([capabilities.md](capabilities.md#what-off-does)). What
  `capabilities.json` turns on for a content site stays on: `e2e` and `sweep` keep its flows and
  the board filing keeps its findings.
- **Auto-detection** — when nobody answered, the profile is derived from
  the prod home page's HTML and platform. The commerce **backend** is checked
  first (the same live-stack classifier `capture` uses): a deco/custom
  frontend that shows a real commerce marker (e.g. `vtexassets`) is `commerce`
  regardless of what host it's on — a deco storefront on a `.deco.site` host
  in front of VTEX is commerce, not content (issue #409). Only when no
  backend signal is found does it fall back to the platform. A bare framework
  (`deco`) or an unrecognized stack (printed as `unknown`, stored as `custom`)
  does not decide: the page is `commerce` when it has a link to its own cart or
  checkout (at the root, or after a locale or `/loja`, `/shop`, `/store`; also
  `/cart.php` and OpenCart's `?route=checkout/cart`), a button or a `#` link
  labelled as the cart, or a product with a buy button, and `content` when it
  has text and none of those. A price in the text, Product JSON-LD alone or a link
  to another site's cart is not a store. A failed fetch or a page with no readable
  text (an empty client-rendered shell) is `commerce`. The run prints the profile
  and the signal behind it. Explicit `--profile`/`--only`/`--skip` win over detection.
- **Dropped modules are recorded, not silent** — when the auto-detected
  `content` profile drops the `e2e` module, the CLI prints a visible
  `INCONCLUSIVE:` line (not a dim/grey log), and `report.json`'s
  `verdict.modulesSkipped` records the module and reason. This distinguishes
  "e2e was not run" from "e2e ran and found nothing" (issue #417).

## Visual Diff tab

`parity run`'s visual module runs on the **`parity heatmap` engine** — no LLM.
For each sampled page × viewport (`--visual-pages`, `--pages`) the visual pass
photographs both sides full-page at `deviceScaleFactor: 1`, takes a second frame
of prod ~600ms later, and reads both box trees off the same open page. Then:

1. Pixels prod could not reproduce across its own two frames (a carousel that
   advanced, a marquee) are masked out of both sides.
2. What is left is diffed at zero tolerance.
3. Each differing region is named from the box-tree delta under it — element,
   property, px:
   `[offset] button "Grab Yours Now!" sits 18px further down than prod (rect.offsetY: 572px → 590px)`.
   A moved element leaves two regions (where prod has it, where cand put it);
   both resolve to the same claim and are filed once.

Per page the verdict is `pass` (pixel-identical), `diffs`, or `failed` —
**not compared**: different page sizes, fonts still loading, prod moving over
more than 20% of its frame, a side the pass never captured. `failed` never counts
as a pass; a pass that ran but compared nothing reports `visual:nothing-compared`,
and a run without the pass reports the check as `skipped`.

Not compared is not all "could not tell". **Same width, different height is a
measured difference**, filed as a real finding, `visual:height:<page>` — `page
height differs: prod 2171 px, cand 2169 px (Δ -2 px, -0.1%)` — with severity
scaled to the page's own height: low under 50 px *and* 2% (a margin, rounding),
high from 10% (a block of content missing or extra), medium between; no critical
tier. The pixel diff is still skipped for that pair and the page stays `failed`
(`notComparedKind: "height-differs"`, the reason unchanged), so nothing below the
first height difference is compared until the heights match. Where both box trees
are in hand the finding names the first sections (by `data-section`) whose height
differs; the cause is then found with `parity section --box-tree` per section.
Different widths, a side the pass never captured and the other reasons stay
*inconclusive* low issues. Because height findings carry weight, a candidate
missing half a page no longer scores like one that matches.

The run summary splits the pages the same way:
`visual: ✖ parityOk=DIFFS · 10 pages · 2 diffs · 2 pass · 6 not compared (height differs: 4, not captured: 1, other: 1)`.
The HTML report's Visual Diff badges and the visual prompt carry the same split.

Issue severity, per region: `horizontal-overflow` is high; `image-source`
(the two sides serve images from different hosts) is low; anything else is
high at ≥ 50,000 differing pixels, medium at ≥ 2,500, low below. Two or more
items of one list (`…ul[0]>li[N]`) shifted horizontally by the same px are a
carousel track resting at a different position, not N defects: kept, low.

The **Visual Diff** tab shows per page: prod · cand · diff image, the
element/property/px list, sections present in prod's DOM but missing in cand,
and a copy-ready `parity heatmap` command to re-verify one page. Its "LLM prompt
(visual)" card is the same findings in `parity heatmap`'s report shape, for an
agent to fix from. `report.json` keeps the old shape — `visualDiff.results[]`
gains `engine: "heatmap"`, `findings[]`, `diffPixels`, `noiseFloorPixels`,
`maskedCoverage` and `reason`; `differences[]` stays empty on heatmap pages, and
reports written before this still render their LLM `differences`.

### `--box-tree` — the numeric geometry diff

`--computed-styles` reads a fixed 35-key subset from the **one** element the
selector matched. That answers "did this section render at roughly the right
size". It cannot answer "why does this header look a little off", because the
answer is usually eight pixels on a child four levels down.

`--box-tree` walks the selector's whole subtree on both sides and reports the
differences as numbers, biggest first:

```bash
parity section \
  --prod https://www.example.com \
  --cand http://localhost:3000 \
  --selector 'header' --box-tree
```

```
node                        property      prod → cand
header                      rect.height   72px → 64px    -8
header>div[0]               margin-top    32px → 24px    -8
header>div[0]               justify-self  center → start
header>nav[0]>a[0]          margin-left   40px → 32px    -8
header>div[1]>img[0]        object-fit    cover → contain
header>nav[1]               —             only in prod (Header/Submenu)
```

Deterministic: no LLM, no token cost, and two runs on unchanged pages print
identically — so a fix loop can gate on it. Longhand properties
(`margin-top`, not `margin`) so every difference has a magnitude to sort by.

#### How the two trees are paired

Strongest evidence first, because a wrong pairing does not produce a small
error — it produces the loudest rows in the report.

1. **Anchors.** A **unique** `data-section` / `data-testid` / `id`
   (canonicalised through `--plan-dir`, below), then a **unique** text run of
   three characters or more. Text is deliberately tag-blind: prod's
   `<button>New In` and the port's `<a>New In` are the same nav item, and that
   difference is a finding, not a reason to refuse the pairing. The subtree root
   is an anchor by construction — it is what `--selector` named.
   `textContent` includes descendants, so a nav, its `ul`, its `li` and its
   `button` all read as `"New In"`; when the claimants form one ancestor chain
   it collapses to the innermost, which is the element the text belongs to.
   Anything else duplicated is dropped.
2. **Ancestor propagation.** Wrapper `div`s carry no label and no text, so
   nothing identifies them directly — but if two leaves are provably the same
   element, their parents very probably are too. Each anchor's chain is walked
   up in lockstep while the tags agree, and down through only children. The
   nearest claim to an anchor wins, and a node two anchors claim differently at
   the same distance is dropped: disagreement is evidence the chains do not
   correspond, not a tie to break.
3. **Descent from a paired parent.** Children are matched by their own path
   segment (`div[0]` — the tag plus its index among same-tag siblings),
   relative to the pair rather than by absolute path, so once an anchor bridges
   an extra wrapper on one side the whole subtree below it keeps pairing. Where
   the two structures agree this is identical to matching on the absolute path.

A **parent**, not merely an ancestor, has to be paired for step 3 to offer a
child a pairing. The difference is not academic: prod's 900px full-screen menu
scrim and the port's 28px desktop nav row both sat at `header>div[0]>div[0]`
with an unpaired parent, and accepting the subtree root three levels up as the
justifying ancestor produced 18 of the 25 rows in that report — a scrim
measured against a nav row.

Three sanity checks apply to any pairing that rests on position rather than on
a label:

- A rendered box is not the same element as a collapsed one.
- A box carrying text is not the same element as a box carrying none.
- Two boxes whose text shares no word are not the same element. Both sides must
  have words of three characters or more, and one word in common is enough, so
  truncation at 40 characters and a stray nested label do not break a good
  pairing.

None of them applies to an anchored pairing — when a label proves the identity,
a box that collapsed or lost its text is the defect being hunted and gets
reported as one. It is position that never justifies the claim.

That last check is the residue the structural rules cannot reach. One header's
action cluster began with a 32px icon button on prod where the port began with
its 180px search pill: same paired parent, same path segment, both rendered,
both carrying text. Every structural guard passed and the report read
`rect.width 32px → 180px`, which is worse than an absurd number because it looks
like a defect worth fixing. The only evidence available was the words inside.

**Why the order is not "path first".** Two stacks laid a header out in the
opposite order — prod `div[0]>div[1]>div[0]` desktop over `div[0]>div[0]`
mobile, the port the reverse. The paths collide, so prod's visible desktop row
paired against the port's `display: none` mobile one:

```
header>div[0]>div[1]>div[0]        rect.width   1380px → 0px   -1380
header>div[0]>div[0]               rect.height   900px → 28px   -872
header>div[0]>div[1]>div[0]        display      flex → none
header>div[0]>div[0]               display      block → flex
```

Every one of those is an artifact of one index collision, and they sort to the
top because a mispairing produces bigger numbers than any real defect — burying
the two true findings (`position: fixed → sticky`, a `margin-left` inset). The
label pass alone would not have saved it: both nodes are unlabelled wrappers
inside one section. The leaf text did, propagated back up the chain.

#### `--plan-dir` — the spelling table

The two sides write the same component's identity differently:

```
prod (deco)       data-manifest-key="site/sections/Hero/HeroBannerV2.tsx"
                  data-section="Hero/HeroBannerV2.tsx"
cand (FastStore)  data-fs-section="HeroSlideshow"
```

Nothing in the markup connects those three strings. `migration-plan.json` does:
the row's `name` is the cand-side component and its `file` is the source path.

```bash
parity section --prod … --cand … --selector 'header' --box-tree \
  --plan-dir ./parity-output/migrate-example-com
```

```
  plan aliases: 61 spellings from 24 component rows
```

Every spelling maps to one canonical id, and a spelling two rows both claim is
dropped rather than guessed. Also accepted by `parity bench` and
`parity states`. Without it, unlabelled nodes fall through to the path pass —
the command behaves exactly as it did before the flag existed.

### When the alignment fails, and what to do about it

Every pass can miss. On a real deco/Fresh → FastStore header the numbers came
back:

```
matched 7 · only in prod 63 · only in cand 55
```

The two headers have genuinely different wrapper markup and neither side carried
`data-section` on most nodes, so the path pass could not pair them and the
anchors had nothing to work with. **The rows it does report are then
untrustworthy**: a path that happens to exist on both sides may be two unrelated
elements, and `rect.width 1380px → 0px` is far more likely a mispairing than a
regression.

A node reported `wrapper only in prod — its contents paired` is not a missing
element: the port dropped a wrapper and kept what was inside it, which is a
normal outcome between two stacks. Plain `only in prod` is the one worth
chasing.

Read `matched` against `only in prod` / `only in cand` before reading the
deltas. If `matched` is small, the table is noise. Three ways out, best first:

1. **Put `data-section="<Namespace/Name>"` on every ported section root.** The
   porter contract already requires it; the anchor pass is what turns a
   structurally divergent pair into a matched one, and one anchor pulls its
   whole wrapper chain in with it.
   Pass `--plan-dir` so the two sides' spellings resolve to each other.
2. **Use a tighter selector.** One component at a time beats a whole header:
   less wrapper divergence to survive.
3. **Use [`parity bench`](#parity-bench--one-component-in-isolation)** once the
   harness route exists. Isolation removes the wrapper divergence entirely,
   which is the point of it.

Signal still gets through a bad alignment — the same run surfaced
`header: position fixed → sticky`, which is real and was worth knowing. Just do
not read the magnitudes until `matched` says you can.

Notes:

- `<script>`, `<style>`, `<link>` and the other non-rendered tags are skipped.
  `getBoundingClientRect` answers for them with whatever the engine happens to
  hold, and on one real PLP 41 of the reported rows were `script` nodes —
  `body>script[1] rect.offsetY 318px → -20px  -338`, large numbers about
  elements that do not render.
- A node that is visually hidden on one side and rendered on the other collapses
  to a single `visually-hidden: yes → no` row. `sr-only` is a 1px
  absolutely-positioned element holding the label a sighted user reads off an
  icon; its width, position, overflow and white-space are one fact, and one row
  is what that fact deserves.
- Differences of 1px or less are dropped. That is subpixel rounding and
  font-metric noise between two engines rendering the same thing; a real spacing
  regression is never 1px.
- Ranking is three tiers, because magnitude alone ranks a report backwards.
  **Type** on a node that carries text (`font-size`, `font-weight`,
  `line-height`, `letter-spacing`, `text-transform`, `text-align`) outranks any
  px delta: nobody arrives at the wrong type by a strategy decision, whereas
  container geometry differs between two stacks constantly and legitimately.
  Then a **value change** with no magnitude (`flex-direction: row → column`,
  `object-fit: cover → contain`), which breaks a component in a way no px delta
  describes. Then **px deltas**, ordered by magnitude but capped: past a few
  hundred pixels "huge" is all the ordering left.

  What the tiers are for: on one PLP the loudest row was
  `body rect.height 53046px → 5892px` — the legacy page ships its whole listing
  in one document, the port mounts a three-page window and appends as sentinels
  cross. A true statement about two pagination strategies, uninformative as
  parity, and structurally guaranteed to be the biggest number on the page. Two
  rows below it sat a heading at twice production's size and the wrong weight,
  shipped four hours earlier and "verified" against the port's own previous
  rendering. The signal was in the table; the ranking buried it.
- A `font-size` difference on a node with no text is inherited and changes
  nothing anybody sees, so it stays in the px tier.
- Rects are relative to the subtree root, so a shift *above* the component does
  not smear a delta across every node inside it.
- A diff of nothing against nothing reports
  `geometry: INCONCLUSIVE — 1 node(s) paired, so nothing was compared`, never
  `clean`. Both selectors matching a bare wrapper — a harness route that failed
  to mount, a section that rendered empty, a `--cand-selector` typo — produces
  no deltas, and no deltas reads as agreement. `parity bench --fail-on-diff`
  treats it as not clean, so a porter's loop cannot exit through it.
- A framework-generated `id` is not used as a label. React's `useId` output —
  `:r0:` and `:R2m:` on React 18, `_r_2_` and `_R_1a_` on React 19 — is
  documented as opaque and is not stable across runs: two consecutive reads of
  the same build of the same page differed on exactly those rows, 2 out of 715.
  Anything that diffs one run against another (`variance`, a CI comparison, a
  before/after) would inherit that as permanent noise. An element whose only id
  is generated falls through to the text evidence instead.
- Caps at 400 nodes / depth 12. When a cap is hit the output says
  `TRUNCATED — absence of a delta is not proof`.
- The flag is additive: `--box-tree` alone still runs the default three facets.
  `parity fix` turns it on with everything else.

### The score comes with its band

`parity run` prints the spread of the last few **comparable** runs under the
score, and — the part that matters — names any check that reported differently
across them:

```
  ⚠  parity FAIL · score 53/100  (-9 vs run anterior: 62)
     checks: 31 pass · 4 fail · 8 skipped
     issues: 0 critical · 3 high · 7 medium · 12 low
     last 4 comparable runs: 53–62 (spread 9) — 1 check reported differently
       across them: visual-regression (fail/warn)
     ⚠ a check that reports differently across runs contributes points that do
       not track the code — read this score as ±9 until it is stable
```

This exists because a real migration saw 57 → 62 → 53 → 54 with one CSS corner
radius and one width class between two of those runs. A nine-point swing that
change cannot cost, from an LLM-judged check flipping warn/fail on effectively
identical input. The team abandoned the score as a steering signal — which was
the correct response to a bare integer, and the wrong outcome.

The **spread** is honest but blunt: it mixes real improvement with noise, so on
its own it would discredit real progress. The **flipping check** is the evidence
of noise specifically, and naming it turns "the score is unreliable" into "this
check is unreliable", which someone can act on.

Rules:

- Comparability is the same as the score trend's — same host pair, same score
  version, same module set. A spread across runs that measured different things
  is a number that means nothing while looking authoritative.
- Silent on a first run, and silent when the spread is under 3 points with
  nothing flipping.
- **A flip shows at any spread.** It says the number is not measuring the code,
  which a reader needs before quoting it.
- A check added or removed between runs is not a flip. It differs for a reason
  that is not instability, and reporting it would send someone to debug working
  code.
- Also on `report.json` as `scoreBand`, so a dashboard can render the band
  rather than the bare integer.

`parity variance` is the next step from here: the band says the score moves, and
running it on two runs of *unchanged* code proves which part of the movement was
noise.

### `font-display: optional` makes a first view lie

`optional` gives the browser a zero-length swap period. On a page's first-ever
view the font file is not cached yet, so the fallback face paints and **never
swaps** — while `document.fonts.ready` resolves and `document.fonts.check()`
answers true, because the face did load, it just did not get used. Nothing on
the page contradicts you.

A fresh browser therefore measures the fallback's metrics. One real heading came
back 2.7% wider than production at every size, a text-width delta with no cause
on the page.

Which tier that lands in is worth knowing: computed `font-size` and
`font-weight` do not depend on which face actually painted, so the type rows are
honest either way. What a fallback face corrupts is **measured width** — the px
tier — where a phantom delta is indistinguishable from a real spacing
regression. Verified against a real page: a second visit changed no type row and
no rect row on a 715-row report.

So `section`, `bench`, `states` and `locate` check whether any loaded face
declares `optional` and, if one does, visit a second time with the file cached
before measuring. Only pages that declare it pay for the extra load, and
`locate` says when it happened.

### Measuring at the right moment

`--wait` is a guess about how long the *other* side takes to render, and for
this tool's central comparison the guess is systematically wrong. A legacy
storefront renders its product grid server-side; the port fetches
shopper-dependent data in the browser. A settle tuned to the first measures the
second before its cells exist, and the diff reports:

```
body             rect.height  57038.11px → 5892.09px   -51146
body>section[14] rect.height  56279.81px →   137.00px  -56142
```

A 51,000px height "regression" that is entirely *you looked too early*. Moving
rendering from the server to the client is a normal thing for a migration to
do, so this is the common case rather than an edge one.

So `section`, `bench` and `states` all wait for the layout to stop changing
before they measure: `document.body.scrollHeight` plus the element count —
because a grid that fills a fixed-height container changes the second and not
the first — sampled every 200ms until three identical readings, with an 8s
budget. A longer fixed wait would be slower for everyone and still a guess.

When the budget runs out the command measures anyway and says so, next to the
numbers rather than in a log line above them:

```
  cand: layout still changing after 8000ms (height 5892px) — measured anyway,
        so a large rect delta may be a timing artifact
```

`parity bench` records the same in `bench-<component>-<viewport>.json` under
`settle`.

## `parity gate` — did this change break a page that was fine?

A fixer can edit for 40 minutes and a full `parity run` (5-8 minutes, flows, 40+ checks) then
shows the round broke a listing at one viewport, made a page 500 px shorter, left a drawer
unclickable. Each of those costs a whole extra round. `parity gate` is the cheap question to ask
before each commit: **did this change break a page that was fine at the last accepted state?**

```bash
# once, on a state known to be good (refuses if any page cannot be loaded)
parity gate --cand http://localhost:3000 --dir <target>/.parity --pages /,/c/shoes,/p/known-product --update-baseline
# before every commit
parity gate --cand http://localhost:3000 --dir <target>/.parity --only /c/shoes
# after a commit that deliberately changed a page for the better
parity gate --cand http://localhost:3000 --dir <target>/.parity --only /c/shoes --update-baseline
```

It is a regression gate against a baseline **of the candidate itself**, not a parity verdict
against prod (that stays `parity run`). Flags: `--cand <url>` (required), `--pages` /
`--pages-file` (else `--golden`'s pages, else the pages the baseline already tracks),
`--viewports` (default `mobile,desktop`), `--dir` (default `.parity`; the baseline is
`<dir>/gate-baseline.json`), `--only <paths>` (restrict to the pages a change touched; with a
baseline-derived list it names the pages exactly, so a brand-new route is gated as "new"),
`--golden <dir>` (a `--record` recording: its pages, and prod's page height, interactive
count and server HTML, size and content, so that a change toward prod is an improvement), `--update-baseline`, `--json`.

**Output.** The text leads with `gate: exit <n>, <verdict> · <summary>`, then every cell that could not be
judged (`! inconclusive <page> [<viewport>]: <reason>`), then per viewport a tally and the cells that moved
(regressed, new, improved) with their first reason and how many more; unchanged cells are only counted.
At most 8 cells per list, with `… N more`, and the whole text stays under 3,000 characters. The full result
(the `--json` object: `exit`, `summary`, `counts`, `cells`, `degraded`, `timing`) is always written to
`$TMPDIR/parity-out/gate-<time>-<id>.json`, named on the last line. `--json` prints that object instead; the
hub reads it that way.

**What it captures** per page x viewport, with one browser and strictly sequential navigations
(a dev server degrades under concurrent and aborted requests): HTTP status, server HTML size,
console errors classified by `diff/console.ts` (section crash, hydration, uncaught exception),
page height after the fixed-depth scroll, the rendered controls in the first viewport, the click probe and first-viewport probe, and the
count of interactive elements (`INTERACTIVE_SELECTOR`, the click probe's own list). It reuses
`capturePage` with `lean: true`, which **skips** every vitals read, the repeated vitals runs and
(with `skipScreenshot`) the screenshot, carousel pin and skeleton wait, and runs the depth-limited,
no-skeleton-wait scroll (`scrollFullPage(..., quick)`). Versus `run` it also has no flows, no pixel diff, no
network/cache modules, and no prod capture.

**Rules, against the baseline entry of the same `page::viewport` key.**

| Regressed (blocks) | Quiet (never blocks) |
| --- | --- |
| status 2xx -> not 2xx, or no answer after a good prime | a console error the baseline already had; an uncaught error the baseline has on another page, from the same script (said in the cell; a chunk named only by its hash has no stable name, so its error blocks after a rebuild); a third-party error; an app `console.error`; a 404/CSP/request-failed line |
| a NEW section-crash / hydration / uncaught error, by stable key (a crash is keyed by its section, not its message) | height change within `heightRel` (5%) or under `heightMinPx` (100 px) |
| page height beyond tolerance; with `--golden`, only when it moved AWAY from prod's height | height moving toward prod (reported as improved) |
| interactive elements dropped by `interactiveDropRel` (10%) and at least `interactiveDropMin` (3); with `--golden`, only when they are also that far below prod's count, or further from it than the baseline was | more elements; a drop that ends near prod's count (reported as improved) |
| with `--golden`: a section of the baseline that lost more than `contentLostShare` (20%) of the texts and links prod's server also sends | content the baseline never had, or that prod's server does not send either (it defers it); prices and other numbers; a shelf with other products in it |
| server HTML below `htmlCollapseRatio` (50%) of the baseline; with `--golden`, unless it still has the content prod sends or, when the content could not be compared (an older baseline, too little in common), it moved toward prod's size and kept that share of it (the cell says when the content was not compared, and why) | smaller server HTML with the same content, under prod's own size too (reported as improved) |
| a first-viewport section that was server-rendered is now deferred | |
| a click-blocking overlay appeared (`clickProbe.blockedShareMin`) | |
| transferred JS bytes, or server HTML bytes, grew by `weightRel` (10%) AND `weightMinBytes` (20 KB), both | growth meeting only one of the two; a page that got lighter (reported as improved) |
| rendered links and buttons in the first viewport dropped by `viewportDropRel` (30%) and at least `viewportDropMin` (5): a header or hero still in the DOM but hidden | |

**Page weight.** The same capture records the script bytes the page's load requested
(`content-length`, else the body size, summed; cache-independent) beside the server HTML bytes. Weight is
judged only when both the baseline and this run were taken against a **remote** candidate: a localhost
(dev server) side serves unbundled, unminified JS, so its weight is not the build's, and a baseline
recorded before weight was tracked (no `weightDev`) has nothing to compare. Either case leaves the rule
out of `judgedOn`, never `regressed` and never a pass on weight. On a remote candidate, a side that did not
capture a size (a script of unknown size, no script at all) makes the cell `inconclusive` (exit 2), named
in the reason. To get weight judged, record the baseline with `--update-baseline` against a deployed
preview, and gate against a preview.

**How deep it measures.** The scroll goes to a fixed depth, `TOLERANCES.scrollGrowth.gateDepthViewports`
(4 viewport heights from the top), then reads the document height, the interactive element count and
the rendered controls of the first viewport, and stops. It does not wait for skeleton placeholders
(a page can keep one that never clears), and does not go to the bottom, so a page that appends
products on scroll is never asked for more: the reading is the same whatever the feed would append and
however fast it answers. A walk "until the height stops rising" read the same listing at 15 102,
28 498 and 41 564 px on an unchanged build; over the fixed depth five captures agree. Consequence: a
regression BELOW that depth (a footer, a lower shelf) is not seen by the gate; `parity run` walks the
whole page. A page shorter than the depth that appends on scroll before reaching it is still bounded by
`gateCapEvents`. The baseline records the depth (`scroll.depth`) and how the scroll ended; height and
element count are compared only when both sides were read over the same depth. A baseline recorded
before this (no depth), or one where the scroll was not recorded, makes those two rules `inconclusive`
(named in the reason), never `regressed` and never counted as compared; re-record it with
`--update-baseline`. Status, errors, HTML size, first-viewport and click-blocker rules always apply.

**Timing.** About 3 s per page x viewport on a production-built storefront (navigation + load +
800 ms settle + ~1.5 s of scroll), plus ~2 s of priming for a local candidate: 8 cells in under 30 s,
not minutes. A dev server compiles routes on first request, which priming absorbs but is not free.

Tolerances are in `src/commands/gate-tolerances.ts`, all `assumed`, not flags: a verdict that
moves with a flag cannot be compared between runs. A page with **no baseline entry** is judged
only on absolute signals (2xx, no section crash), reported as `new (no baseline)`, and counted in
the summary so a first run cannot be read as a pass. A page the gate cannot judge (candidate
cold, priming never answered, document collapsed against its priming load, server found degraded
after the passes, or a remote candidate that never answered) is `inconclusive`: never
"regressed" and never "pass". The candidate-health code is the one `parity run` uses.

**Output.** One line per page x viewport (`REGRESSED  /c/shoes [mobile]  new section-crash:
ProductShelf`), then a summary, e.g. `8 compared, 7 unchanged, 1 regressed`. `--json` prints one
object: `exit`, `summary`, `counts` (`compared`, `unchanged`, `improved`, `regressed`, `new`,
`inconclusive`), `cells[]` (`key`, `page`, `viewport`, `verdict`, `reason`, `reasons`,
`baselined`, `judgedOn` - the rules that actually had both sides - and `ms`), `degraded`,
`timing`. Errors are `{ exit: 2, error: { code, message } }`.

**Exit codes.** 0 no regression **and** at least one page compared against a baseline; 1 at
least one regression; 2 could not judge: no baseline (`nothing compared: no baseline`), no
pages, a cold/degraded candidate, every page inconclusive, or some page inconclusive with no
regression (treat it as unverified). `--update-baseline` exits 0 after writing (it merges: keys
not re-measured stay) and 2 without writing when any page is unjudgeable; a page recorded while
already broken is named in the output.

**Measured** (static fixture, 4 pages x 2 viewports, warm): about 3.4 s per page x viewport,
28 s in total, 6 s for one page at both viewports. Dominated by the autoscroll and settle, not
the probes. A long listing page costs more: the scroll is ~250 ms per viewport-height.

**What it cannot see.** It judges a page as it loads. A drawer that opens but ignores clicks, a
cart that does not add, a menu that does not expand: anything behind an interaction is invisible
to it. Those are `parity run`'s flows and `parity states`.

## `parity doctor --plugin` — is what runs what you installed?

Warns when `~/.claude/plugins/cache/parity/parity/<version>` holds a copy other than the one
`installed_plugins.json` says is loaded, and when any cached `agents/*.md` pins a dated model id
(`claude-haiku-4-5-20251001`) instead of the `haiku` alias. A session that resolves an old copy runs the
old agents and models; the repo moved to aliases in #821, so a run still reporting Haiku 4.5 is a stale
install, not a repo bug. Fix: `/plugin update parity`, then delete the old version directories. Exit 0 clean, 1 warnings.

## `parity time` — how long, and why it stopped

```
parity time --dir .parity [--json] [--round n] [--transcripts <dir>]
```

Reads `events.jsonl` (and the transcripts the agent events point at, for tokens). Reports wall time
(first to last event), active time, and stopped time by reason (`usage-limit`, `auth`, `machine-down`,
`waiting-owner`, `ci`, `crash`, `stuck`, `unknown`), overall, per phase and per round; work time by agent type and
outcome (`ok`/`failed`/`unreported`: n, median, p90); tokens by agent type and by account label (the
`token-switched` label active when the run started; the label only, never the token).

Stops are painted in layers so no instant counts twice: `halt-start`/`halt-end` pairs (by `haltId`), then
legacy `paused`/`resumed` (a usage limit), then any silence over 30 minutes between two events, as
`unknown`, except the part covered by a finished agent run. A stop is never counted as active: a log
with no `halt-*` events says so in `notes`. An open stop runs to the next event that is not
bookkeeping. Exit 0 a report; 2 `no data` (missing or empty log, a single instant, or a round no event
carries). The same JSON is the MCP tool `TIME` and the hub route `GET /api/time[?round=n]`
(`{noData: true, reason}` when there is nothing to report).

### `parity time --steps` — per kind of step

```
parity time --steps --dir .parity [--top N] [--compare <other .parity>] [--json]
```

Every span (see `span-*` in the event list, plus agents, page-loop steps, `measure`, halts and parked questions read
from their own events) grouped by kind: count, total, median and p90, failed, and not closed; the `--top` longest
single ones (default 10); work done again, as the same build, install or gate on the same commit more than once
(the runs past the first) and attempts that failed and were done again (the failed ones' time; a last attempt that
failed is the open problem, not counted); and the waiting by reason (`person`, `review`, `usage-limit`, `slot`,
`deploy`, …), each reason's overlaps counted once, with its share of the wall time. Spans overlap, so work is given
twice and never mixed: `wallMs` (time anything ran) and `summedMs` (each span once, a page-loop step's own worker
pieces not again). A span never closed is listed and counted as open, never added up; one whose stop is timestamped
before its start and carries no monotonic `ms` is said in `notes` and not counted. An old log without `span-*` lines
still gives its agents, steps, measurements and waits, and says in `notes` that worker, slot, checkout and install
times were not recorded. `--compare` puts another migration's (or a copy of one round's) figures beside these, kind
by kind; a kind on one side only reads "only on one side", never 0. Exit 0, or 2 `no data`.

## `parity cost` — model plus machine

```
parity cost --dir .parity [--by page|card|phase|role|worker|step] [--machine-prices <json>] [--prices <file>] [--json]
```

Model: every line of `llm-usage.jsonl` (the agents' tokens are read from their transcripts first, as `parity usage`
does). `measuredUsd` is a cost the provider reported on the line; `estimatedUsd` is the tokens times the price table
(`--prices` / `PARITY_PRICES`, else the default one), `+` when a rate is missing; a call with no cost is `unpriced`,
never 0. Machine: the seconds of every closed `task` span, by kind of worker, with its size (`memoryGB`, `cpus`).
Their price is the operator's own figure per kind of worker, `--machine-prices` or `PARITY_MACHINE_PRICES` (the hub:
its settings page, key `machinePrices`):

```json
{ "local": { "watts": 120, "usdPerKwh": 0.2 }, "container": { "usdPerHour": 0.08 } }
```

`usdPerHour`, or for one's own computer `watts` and `usdPerKwh`. There is no default rate. A kind with no price shows
its time and `price: "not set"`, `usd: null`; some kinds priced is `partial`; a log with no worker task at all
(older than #1072, or a CLI-only run) is `not recorded`. `totalUsd` is model + machine only when every part is known;
otherwise it is null and `knownUsd` is the floor. A task never closed is counted as open, not timed, not priced. An
agent dispatch is joined to its worker task through its id, so `--by worker` holds its model cost too. `workerWait
{seconds, tasks}` is the time tasks waited in the queue for a joined worker (`wait:worker` spans), apart from the
machine time and never priced; by worker, under the worker that then took the task (`(none)` when none did). It is
absent where no joined worker ever was, and null ("not recorded", never 0) where joined workers worked and no wait was
written. The same JSON is the MCP tool `COST` and the hub route `GET /api/cost[?by=…]`. Exit 0, or 2 on no data or bad
input.

## `parity tools` — which tools the agents used, left, and why

```
parity tools [dirs...] [--json]
```

Read by code from what the hub already stores: every tool call of every dispatch in
`<dir>/steps/<dispatch>.jsonl`, the dispatches and the hub's own steps in `events.jsonl`. Several `.parity/` dirs (or
target repos holding one) add up; they are numbered `m1`, `m2`… in the order given. **Names and counts only**: no
command text, URL, path or output is printed; a file or page read again is a short hash.

- **Usage**, per parity command and per agent role: calls, `--help` reads apart, dispatches, the calls that found a difference
  (`differs`) and that could not judge (`inconclusive`), failures, refusals by the policy's reason (`unreadable`, `not-granted`…, or `approval-deny` / `approval-parked`), time from start to end, and
  the size of the output returned to the agent. Time and size are over the calls where it was the only parity
  command; a call with two is `shared`. The commands inside `parity exec` (its heredoc, or after `--`) count as
  themselves. The shell is read with the dispatch policy's own parser, so a `.parity/` in a path, a `parity probe`
  inside a quoted text and a `--help` are not calls. For a command whose exit code is its answer (`probe`, `heatmap`,
  `gate`…: 1 = it found something, 2 = it could not judge) neither is a failure; bad arguments and a crash are.
- **By hand instead** (`work`): the calls whose purpose is `read-production`, `measure`, `measure-script` or
  `fetch-store`, by purpose, with calls, dispatches and roles. And per kind (`hand`): `browser-script`, `own-parser` (python/node inline), `script-file`, `fetch` (curl or
  wget on the store), `gh`, `git`, `grep`; with the parity command that answers the same question where one does
  (`fetch` → `html`, `browser-script` → `probe`). Failed calls that share one error are grouped by a hash of its first
  line after the exit code, which alone is no cause: one cause behind many calls.
- **Where the text agents read came from**: the output split by source, the shell by purpose (`parity`,
  `parity-help` (a `--help` read: the manual, not a use), `read-code`, `write-code` (a file the shell writes,
  `cat > src/x.tsx <<EOF`: the agent writing the target's code, not a script of its own), `git-gh`, `fetch-store`
  (curl/wget), a script of its own split by what its code does: `read-production` (it fetches, or parses HTML or CSS),
  `measure` (boxes, computed styles, image sizes, a browser), `measure-script` (its code is not on record, or does
  neither), then `build-test`, `other`) and every other tool by name; the largest calls,
  the targets read most often, and per card the files read and the pages fetched by more than one of its agents
  (`sameCard[].files`, `.pages`; `targets` is both). Reading code is work:
  it is its own line, not waste.
- **Told to use and left**: the commands each dispatch's agent file and brief name (recorded on `agent-start` as
  `expects`; an older dispatch reads today's agent file and says so). For each one not used, the reason the code knows
  (`refused`, `failed`, `failed-before`, `capability-off`), else the agent's own word from the optional
  `toolsSkipped` of its `PARITY_RESULT` (`not-needed`, `did-not-know-how`, `too-slow`, `failed`, `output-unusable`,
  `wrong-tool`), else `not-said`. Never guessed. `not-needed` is a fine answer: usage is not a goal.
- **Typed tools, pilot** (`pilot`, only when `agentTools` was on, see `hub.md`): per role, the dispatches with them and by
  the shell, and per dispatch the calls, refusals, minutes and cost of each group. `over` says how many dispatches each
  figure was read for, null is "not measured", and `enough: false` means there is no comparison yet.
- **Never called**: every command of the CLI registry (read off the command tree itself) that no agent and no hub step
  ran, with how many dispatches, migrations and phases that is over. Under 50 dispatches or 2 migrations it reads
  `not-enough-runs`; a command told only in phases none of these migrations reached reads `phases-never-ran`. A
  person's own calls are not recorded anywhere: `people: "not recorded"`. Nothing is proposed for deletion.
- **Candidates**, each with counts and dispatch ids: two commands run one after the other on the same target (`join`),
  a command that fails or is refused in 30% of 5+ calls, a command followed within 3 calls by the agent's own script
  about the same target, and a large output (median 16k characters, or most calls cut by a `| head`/`| jq`…).
- **Found late**: a command QA ran before refusing a card that no producer of that card (porter, fixer…) had run, and
  how often the producer had been told to; and per command, the role and phase that called it first on each card.

An unread or missing ledger, or one that lost steps, is listed with its count, and the notes say every count is a
floor; no ledger read at all is exit 2, never a report of zeros. The same JSON is the hub route `GET /api/tools` (one
migration) and `GET /api/tools/all` (every migration the request may see, added up; with sign-in, the active
organization's), with one thing more: each command row, each `work` row and each output source carries `samples`,
the newest six calls it counts (the largest six for an output source), each with the dispatch (`task`), the agent,
the component or card its start names, the time, the first three lines of the command with secrets redacted (240
characters at most), and the tool call's id, so the hub opens a line on what is behind it and links to that moment of
the session. The printed report and `--json` carry none. Exit 0, or 2 with nothing to report.

## `parity timeline` — where did the time and tokens go?

A migration used to be tuned from numbers read off agent completion notices one by one.
During an active migration the `emit-agent-lifecycle` plugin hook records every agent's start
and stop in `.parity/events.jsonl`, and `parity timeline` turns that log into a report.

CLI-side LLM calls (`src/llm/client.ts`: triage, selector discovery, explain…) are recorded
separately, one line per call in `.parity/llm-usage.jsonl` when `./.parity` exists (or at
`PARITY_USAGE_LOG`): feature, provider, model, input/output/cache tokens, cost when the provider
reports it, latency and outcome (`ok` / `empty` / `error`). Failed calls are included; tokens a
provider did not report are `null`, never 0 (a call whose provider sent only zeros, which the Agent
SDK does when nothing ran, is stored as null with `usage: "unreported"`), and a blank reply is
`empty`, not `ok`; no prompt or response content is stored.

Agent dispatches go into the same file as `kind: "agent"` lines (agent, phase, round, page, card,
model, input/output/cache tokens, `dispatchId`), read from the agents' transcripts by
`parity usage --collect-only` (the SubagentStop hook starts it detached; `parity usage` and the hub run it too). One
line per dispatch, written once; a dispatch whose transcript is missing, unreadable or still being
written is skipped and retried, never written as zero. Cost is not stored: the transcript carries
tokens, so cost is applied when read, from the default table in `src/llm/prices.ts` (source and date
in its comment) or a table you supply (`--prices` or `PARITY_PRICES`, same shape as
`parity timeline --prices`, replaces the default). A model with no price is listed, not guessed. The table prices
5-minute and 1-hour cache writes apart (the transcript's `cache_creation.ephemeral_5m/1h` split is
carried into the ledger as `models[...].cacheWrite1h`); a write the transcript did not split is
priced at the 5-minute rate, and Haiku 5.5 dispatches whose input side passes its 100K-token
threshold in total are priced at the lower tier: both print as a floor (`≥$x`), as does any row with
an unpriced run. The totals above the table are the CLI's own LLM calls only; dispatches are
`--by agent|phase|round`. In JSON, `uncollected` counts dispatches whose tokens are not in the
ledger yet (transcript unreadable or still being written), `unmeasured` those that never can be
(an older log without their agent id).

```bash
parity timeline --dir <target>/.parity                 # text report
parity timeline --dir <target>/.parity --json          # same data
parity timeline --since 6h                             # or an ISO time
parity timeline --round 2                              # events of one round (events carrying `round`)
parity timeline --transcripts ~/.claude/projects/<project> --prices prices.json
```

Exit 0 printed, 2 `nothing recorded` (missing or empty log, or a filter that leaves nothing).
Totals print how many events they come from.

| Event | Fields |
| --- | --- |
| `agent-start` | `agent`, `id` (the dispatching tool_use_id), `task` (redacted, 120 chars), `page`, `phase`, `attempt?` (porter / fixer: the Nth dispatch on the same `card`, else `component@page`, else `page`; denied and failed dispatches are not counted; absent for every other agent — perf-optimizer included, it is re-dispatched by design — when the dispatch names none of them, and when the log outgrew the hook's 8 MB read window), `model?`, `session`, `transcript`, `capacity?` `{slots, limitedBy, load1, availableGB}` |
| `agent-backgrounded` | `agent`, `id`, `agentId` (a background launch returns at once) |
| `agent-stop` | `agent`, `id?`, `agentId?`, `ok?`/`signal?`/`probeGap?`/`toolsSkipped?` (the `PARITY_RESULT` line), `durationMs?`, `toolUses?`, `lastRequestTokens?`, `agentTranscript?` |
| `review-verdict` | `verdict` (`approve` \| `changes` \| `inconclusive`: the gate said it could not judge, or refused with no blocker and no finding; it is run again and then a person is asked, and no fixer is sent; written as `changes` before #1078, and read the same), `by` (`reviewer` \| `security` \| `qa`), `reasons[]` (the gate's `blockers`, else its `findings`, ≤ 8), `card?`, `page?`, `detail?` (qa's own verdict), `keys?` (one per finding, `id:<id>` or `<file>|<rule>`, only when every blocker was an object that names one: the page loop's router gives a second refusal another fixer round when all its keys are new, up to 4 refusals by one gate; plain-text blockers read as a repeat), `attempt?` (the attempt of the producer dispatch it judged: the latest producer start on the same card/page), `id`, `agentId?`, `round?`. Written by `hooks/emit-agent-lifecycle.mjs` once per gate run, from the `approved` field of its `PARITY_RESULT`; a gate that returned no `approved` (an API error, `card-reviewer`'s counts) judged nothing and writes none. A person's review is `parity event review-verdict --data '{…}'` |
| `card-route` | `card`, `kind` (a label: `style`/`content`/`logic`/`perf`/`cls-fallback`/`sensitive`), `component?`, `route[]` (`{step, agent?, reason}`), `reason`; emitted when the triager's route is applied and again each time steps are added. `agents.minutesPerCard` joins the last kind per card to its finished runs by `component` |
| `stale-process` | `agent`, `agentId`, `pid`, `port`, `cwd`, `command?`: a listener left running in a stopped agent's linked worktree |
| `measure` | `command` (`run`/`gate`), `seconds`, `pages`, `viewports`, `score?`, `exit`, `baseline?` (gate only: `recorded` when the run wrote the baseline, `missing` when there was none) |

Pairing and its limits. Claude Code documents `PreToolUse`/`PostToolUse` on the `Agent` tool and
`SubagentStop`. A foreground agent's stop reuses the start's `tool_use_id`. A background agent
returns `status: "async_launched"` with an `agentId`; its `SubagentStop` knows only `agent_id`, so
the timeline joins them through that id. The docs do not state that the two ids are the same value;
if they differ in some version, that agent is listed as "still running or never reported" rather than
guessed. Agents that never reach `SubagentStop` (session killed) land in the same list.

Tokens come from the transcripts, not the hook, and `totalTokens` in the Agent tool result covers the
last request only (the docs say so): on a measured run it was 92k against 1.2M actually processed.
Each message id is counted once (a transcript repeats a message per content block). The transcript
path in `agent-start` is stored with `~` for the home dir. A run whose transcript is missing is
`not measured`, not 0; the orchestrator's own usage is the main transcript inside the log's window.
The per-tool figures are an ESTIMATE of what entered the context (result text length / 4), not billed
tokens. Cost is printed only with `--prices` (currency per million tokens, per model).

**Scripts and declared gaps.** `gaps` (text block "Scripts agents wrote") counts, per agent type, the
Bash calls in the runs' transcripts that ran a hand-written script (`node|bun|tsx|python <file>`, or a
heredoc into an interpreter; `node -e` and `bun run <package-script>` do not count) and lists the
`probeGap` each agent declared in its `PARITY_RESULT`. `withoutGap` is the number of runs that wrote a
script and declared nothing: the CLI limit they hit went unreported. Runs whose transcript was not read
are excluded from the counts (`measured/runs`), never counted as zero scripts. This is the material for
a gap issue.

**Orchestrator context.** The "context entering each run" table covers subagents only. The
orchestrator (main thread) has its own block, text and JSON (`orchestratorContext`): the input
side (input + cache read + cache creation) entering each of its turns, de-duplicated by message
id, as `first` / `last` / `max` / `turns` overall and per round, so a restart's effect is visible
(`last` of one round high, `first` of the next low). Compactions are counted from
`compact_boundary` markers in the main transcript with the size they compacted; a transcript
without markers reports `not derivable`, because no marker is not proof of none. Context restarts
(`context-restart`: `round`, `contextTokens` = context before, `via` = `tmux`|`headless`,
`sessionBefore`) and `context-restart-skipped` (`round`, `reason`) are listed from the log. No
main transcript found: the block says `not measured` and carries no numbers.

### Context restart (autonomous runs)

`state.autonomy.contextRestart = { mode: "round" | "context" | "off", contextTokens }` (optional;
absent = `round` for a confirmed autonomous run, never for a supervised one; `contextTokens`
defaults to 150000, a guess to tune with the block above). The `autonomy-loop.mjs` Stop hook
restarts the session with an empty context at a round boundary: `state.round` past the round of
the last restart (`.parity/loop.json` `restartRound`, so at most one restart per round), phase
`triage`, no agent of the session without an `agent-stop`, no live detached job (`catalog.job.pid`
or `.parity/*.pid`), no usage-limit pause (`paused.json` wins), and `.parity/rounds/handover.md`
newer than the last `commit`/`phase-change`/`score` event. A missing or stale handover is asked for
once (a `block`); if still missing at the next stop the hook emits `context-restart-skipped` and the
run goes on as before. Restart paths, in order: tmux (`TMUX` and `TMUX_PANE` set: a detached helper
waits for an idle prompt, sends `/clear` then `/parity:resume` to the same pane, never types into
a dialog or over typed text, one instance via `.parity/context-restart.lock`), headless (a fresh
`claude -p /parity:resume`, no `--resume`, log in `.parity/resume.log`), else skipped. Any error in
this path means "behave as before" plus an event. Idle detection reads the pane text
(`hooks/lib/pane.mjs`) and is a heuristic.

Not reported: rework (the log has no per-commit file lists), findings closed per token, machine load
over time. See `NEXT.md`.

## `parity usage` — the CLI's LLM calls, by role

`parity timeline` covers the agents; `parity usage` covers the calls the CLI itself makes
(`llm-usage.jsonl`, above), grouped by feature (call site) and by model.

```bash
parity usage --dir <target>/.parity         # two tables: by feature, by model
parity usage --since 6h                     # or an ISO time
parity usage --json                         # {total, byFeature[], byModel[]}
parity usage --by agent|phase|round         # the agent dispatches, grouped (add --prices prices.json for cost)
```

Per row: calls, empty and error rate, p50/p90 latency (nearest rank, failed calls included: a
timeout is latency the run paid), input/output/cache-read/cache-write tokens, cache hit ratio
(`cacheRead / (input + cacheRead + cacheWrite)`), cost when the provider reports it. Tokens no call
reported print `-` and stay `null` in JSON, and a row says how many of its calls were `not measured`.
Exit 0 printed, 2 `nothing recorded` (missing or empty ledger, or a `--since` that leaves nothing),
never a table of zeros.

**Prompt caching.** Each call site's tool definition and system prompt are constant and carry the
cache breakpoint (OpenRouter: on `anthropic/*` slugs, as a marked system content part); only the
user message varies, and `tests/llm/untrusted.test.ts` fails if that stops being true. A cache hit
needs the prefix above the model's minimum cacheable length: selector discovery, step recovery and
explain clear it on the sonnet tier; the short prompts (PLP/PDP matching, search terms, section
understanding, component relabeling) do not, so their hit ratio stays at 0 by design rather than
being padded.

**What a prompt says about the stack.** The base prompt of each call names no stack. Knowledge of one
(deco, VTEX, Shopify, Fresh → TanStack) is in `skills/<name>/<stack>.md`, and is added only when that
stack was detected on the page (a deco TanStack page by the rule `parity intake` uses) or recorded in
the run's `migration.json` (`--plan-dir`, default `.parity`; `source.kind`, `target`). An
unknown stack gets the base prompt alone. The system prompt is then constant per set of stacks, and
the cache holds across the calls of one run.

### Trying a faster model on one role

A tier is never changed on judgement alone (#102). The procedure, also written next to
`DEFAULT_FEATURE_TIER` in `src/llm/models.ts`:

1. Fix the inputs: one target, the same pages and flows, a separate ledger per arm
   (`PARITY_USAGE_LOG=/tmp/arm-a/llm-usage.jsonl`, then `/tmp/arm-b/llm-usage.jsonl`).
2. Run the baseline, then the same command with only that role moved:
   `PARITY_LLM_MODEL=step-recovery=claude-haiku-5-5 parity run …`.
3. `parity usage --dir /tmp/arm-a` and `--dir /tmp/arm-b`: the `By model` table confirms the candidate served the role;
   compare p50/p90, empty and error rate, tokens and cost for that feature.
4. Compare the run outcome on both arms (journey steps reached, score, findings): empty rate is the
   LLM-side proxy, the outcome is the verdict.
5. Keep only if outcomes hold on every input, and change the default in a PR that carries both
   tables and the outcome comparison.

## `parity browser serve` — one Chromium for every command

Every `parity` command that renders a page launches its own headless Chromium (~30 of them, one
launch per invocation). With several agents running, that is a browser root, a cold start and idle
helper processes per command — on a CPU- and swap-bound box it is part of why only ~2 agents fit.

```
parity browser serve        # prints: export PARITY_BROWSER_WS=ws://localhost:<port>/<token>
export PARITY_BROWSER_WS=…  # in the shell/agents that should share it
```

With the variable set, `launchBrowser` connects instead of launching. Each command still gets its
own isolated context (cookies, storage and cache are not shared) and closing its `Browser`
disconnects only that client. Safety valves: an unreachable endpoint logs one warning and the
command launches its own browser; `--headed`, slow-mo and classic scrollbars (`parity overlay`)
cannot be honoured by a running server and always launch their own. The endpoint binds to
loopback with an unguessable path; whoever starts the server stops it (SIGINT/SIGTERM).

Measured locally (macOS, 4 concurrent commands each opening one page): private browsers — 4 browser
roots, 16 Chromium processes, ~1.0 GB RSS, ~0.3–0.6 s to first page; shared — 1 root, 7 processes,
~0.5 GB, ~0.1 s. Active renderers still cost per page; the saving is roots and idle helpers.

## `parity exec` — a long log never enters an agent's context

An agent that runs `bun install` or `next build` itself reads the whole log into a context that is
re-read on every later turn. Every parity agent except the `runner` may now dispatch the `runner`
(`parity:runner`, and nothing else: `hooks/delegation-guard.mjs` denies any other dispatch from a
subagent), and the runner runs the command through `parity exec`.

```bash
parity exec <<'PARITY_CMD'
cd <target.dir> && bun run build
PARITY_CMD
parity exec -- bun run build        # argv form: run directly, no shell
```

The command comes on stdin (run by `bash -c`, so `&&` and pipes work) or as argv after `--`. The
heredoc form is the one the runner uses: its lines stay bare in the Bash call, where the PreToolUse
guards for deploys and foreground servers read them (they also read through `parity exec --`).

Output under ~80 lines and 4 KB comes back whole, under one header line
(`[exec] exit 0 · 0.4s · 40 lines`); the log would only repeat it, so it is deleted. Larger output
keeps its log and has this shape:

```
[exec] exit 2 · 12.3s · 451 lines · 18.2 KB
log: .parity/logs/<ts>-<pid>-<slug>.log
errors/warnings: 3 matched, 2 before the tail
  L401: src/x.ts(3,1): error TS2304: Cannot find name 'y'.
tail (20):
  …
```

The whole stdout+stderr (interleaved as they happened) is in the log of every larger output. A line is flagged when it matches `error`/`fail`/`warn` words or a known shape
(`error TS…`, `lint/…`, `Type error:`, `Failed to compile`, `ELIFECYCLE`; an empty JSON field such as
`"error": null` is data, not a match); the match is deliberately wide, because a missing error line is the failure this exists to prevent. A flagged line that is
already inside the last 20 is printed once, there. Exit code is the command's own: 127 could not
start, 2 no command. `.parity/logs/` is append-only and never read whole. The plugin and the CLI
install separately: against a CLI without `exec` the output begins with `error: unknown command 'exec'` (then a "Did you
mean" line), and the runner runs the
command plain and says `exec: unavailable` in its signal (`agents/runner.md`).

Depth: `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2` (orchestrator -> agent -> runner) is set where parity
starts a session (resume, context restart, cockpit tasks, local workers). A session started by hand
has no such variable and relies on the hook, which lets through only an agent that has no `Agent`.

## `parity deco port-page` — the hygiene a porter improvised

Every page a porter moved from a v7 site to a v8 target needed the same small fixes, written as a
throwaway script each time. This is that script, deterministic and with a report of what it changed.

```bash
parity deco port-page .deco/blocks/pages-Home-1.json --into ../site-v8 [--drop-null-ids | --keep-null-ids] [--prune-from r.json] [--json]
parity deco port-page "Header - Desktop" --source ../site-v7 --into ../site-v8   # a saved block, by name
```

| Step | What it does | Not done |
| --- | --- | --- |
| Async wrappers | `website/sections/Rendering/{Lazy,SingleDeferred,Deferred}.tsx` give way to their sections, at any depth; in a list a `Deferred` becomes ALL its sections, outside one only a wrapper holding exactly one section is unwrapped (the blocks migration script's rule; mirrored here until decocms/blocks#910 exports the step) | A wrapper outside a list that holds 0 or 2+ sections is left and reported |
| Legacy types | `multivariate/{image,message,page}.ts` and `$live/flags/multivariate.ts` → `website/flags/multivariate.ts`; `$live/matchers/MatchAlways.ts` → `website/matchers/always.ts`; each rename is reported | `website/matchers/date.ts` / `MatchDate.ts` become `date`, which v8 has no block for: reported as a decision (move the window into a saved block `campaigns`) |
| Split strings | `{"0":"a","1":"b"}` becomes `"ab"` | Fewer than 2 keys, a gap, a value of more than one character or a named key beside the digits: real content, left |
| `ids: [null]` | Reported with the loader's type | **Not rewritten.** In the VTEX `productList` loaders the by-ids mode runs only for a non-empty array, so `[null]` ran a junk `sku:` query while `[]` falls through to `collection` / a search term: a shelf empty on the source would start listing products. `--drop-null-ids` applies it knowingly; `--keep-null-ids` records that it stays (still listed, exit no longer held at 1) |
| Referenced blocks | Every `__resolveType` that names a saved block of the source is copied under the same file name, and its own references followed | A different file already in the target is kept and reported as a conflict, never overwritten or pruned |
| Unknown fields | Runs `deco check --json` from the target's `node_modules/.bin`, removes every error-level `unknown field` in the files it wrote, runs it again and reports what is left | With no `deco` in the target, `--prune-from <report.json>` reads a saved report instead (not re-checked) |

Exit 0 only when the files are written, `deco check` ran clean on them and no `ids: [null]` or
wrapper-it-could-not-unwrap or `date` matcher awaits a decision. Exit 1 otherwise, and **no check at all is exit 1, "unchecked"**,
however clean the content looks. Exit 2 nothing written (unknown block, missing target, invalid JSON).
Run `deco schema` first: `deco check` validates against the schema file as it is on disk. A rerun
REWRITES a target file that is the source with some keys removed (the output of an earlier run) and prunes it again from the check
as it stands now: a key pruned under a stale schema comes back once the schema is fixed, and a key the source gained arrives. A
file is reported `unchanged` only when it ends up byte-identical to what was there, and then its work is not narrated again.
Every source file is parsed before any is written (an invalid one is exit 2 with the target untouched). With no check available a rerun does NOT rewrite a file that is a pruned variant of the source: it is kept and reported `kept (unchecked)`, since re-pruning is impossible. A rewrite lists each key it brought back as `key-restored`. `--prune-from` is validated before anything is written (no `problems` array is exit 2). Paths in the forms `a[0]`, `a["key"]`
are understood; one that cannot be located is reported as not removed.

## `parity deco field` — one field of a block

```bash
parity deco field .deco/blocks/Hero.json title                      # prints the value, as JSON
parity deco field .deco/blocks/Hero.json cta.label --text "Comprar"  # a string
parity deco field .deco/blocks/Hero.json slides.0 --set '{"image": "https://example.com/c.webp", "alt": "C"}'
parity deco field .decofile.json "/Header v1.2/logo" --text a.svg    # a file of many blocks: the block's name first
```

What agents did with a throwaway script. The file is edited as text at that one value, so indentation, key order,
escapes and the final newline stay as they were; an object or list is written indented as the file is at that line.
The new file is parsed and compared with the old one with only that value changed before it is written. A path the
file does not have is refused, with the fields that are there, and nothing is written (exit 2): a typo never adds a
key that no section reads. `--json` prints `{ok, file, path, before, after}` or `{ok: false, refused}`.

## `parity capacity` — may one more agent start?

The orchestrator used to dispatch "up to 5" agents whatever the machine was doing.
Each fixer runs a dev server and a headless Chromium, and its gates run a test suite
and a build; on a 10-core / 16 GB laptop with swap 90% used, three of them pushed the
1-minute load to 11.8 and made everything slower, not faster. `parity capacity` is the
admission check: run it before starting EACH additional agent and start one only when
it says so.

```bash
parity capacity --json --dir <target.dir>            # before each dispatch
parity capacity --json --max 3 --running 2           # the state's budget.maxParallel as the ceiling
```

`slots = max(0, min(max, memSlots, cpuSlots, swapCap, diskSlots))`:

| Term | Formula | Default |
| --- | --- | --- |
| `memSlots` | `floor((availableGB - reserveGB) / perAgentGB)` | 1.5 GB per agent, 2 GB reserve |
| `cpuSlots` | `floor((cores - load1 - reserveCores) / perAgentCores)` | 2 cores per agent, 0 reserve |
| `swapCap` | `swapCap` when swap used / total is above the threshold **and** available memory is below `reserveGB + min(max, 5) × perAgentGB`, else no cap (`null`). Used swap is sticky (cold pages stay there after RAM frees up), so on its own it held a 12-core box with 12 GB free at 2 agents | above 0.75 -> 2 |
| `diskSlots` | `floor((freeDiskGB - reserveDiskGB) / perAgentDiskGB)` | 1 GB per agent, 3 GB reserve |
| `max` | `--max` | 5 |

Every default is `assumed` (see `src/commands/capacity-tolerances.ts`), calibrated on
one measured machine, so each has a flag: `--max`, `--per-agent-gb`, `--reserve-gb`,
`--per-agent-cores`, `--reserve-cores`, `--swap-threshold`, `--swap-cap`,
`--per-agent-disk-gb`, `--reserve-disk-gb`. Other flags: `--dir` (volume whose free disk is
measured, default cwd), `--running <n>`, `--json`.

**Stray listeners.** `--strays` adds a `strays` block: TCP listeners (via `lsof`) whose process runs
inside a linked git worktree of `--dir` (the main checkout is excluded: the orchestrator's candidate
server lives there). `stray: true` = no agent without a stop younger than 2 h in `.parity/events.jsonl`,
so nothing can own it; `null` = agents are live and the owner cannot be told apart; `status: "unknown"`
= `lsof` or the worktree list could not be read, never "none". It does not change the exit code.
`--under <path>` limits the roots to one directory and treats every listener there as stray: the
`SubagentStop` hook (`emit-agent-lifecycle.mjs`) runs it on the stopped agent's linked worktree and logs
`stale-process {agent, agentId, pid, port, cwd, command?}` per listener, the check behind the agents'
"Leave nothing running" rule.

**Reaping orphans.** `--reap` replaces the measurement: it sends SIGTERM to every server listening
from a worktree under `<dir>/.parity/worktrees` that no longer exists (an agent left it up and the
orchestrator removed the worktree after the merge; Linux shows the cwd as `<path> (deleted)`).
Nothing can be using such a server, so no owner check is needed. The agent-stop hook runs it after
every agent and logs `stale-process {pid, port, cwd, command?, reaped: true}` per server stopped.
Exit 0, or 2 when `lsof` could not be read. A live run had eleven of these, never logged, before it
existed.

It also stops the servers of a worktree that still exists when its branch's PR has **merged** and
none is open (one `gh pr list --state all`): the fix is in the target, so the server only holds
memory. Deliberately narrow, because a wrongly killed preview costs a measurement: a detached
worktree (the `rN-main` previews), the default branch (the main checkout's server), a branch with
no PR yet, a branch name reused for a new open PR and a PR that was only *closed* are never
reaped, and a `gh` failure or unreadable branch reaps nothing — unknown is never "merged".

Third rule: a detached `rN-main` round preview is stopped once a **newer** round's `rM-main`
(M > N, compared as numbers) has its own listener. Only a serving newer preview counts — a newer
worktree that exists but is not listening yet keeps the old one up — so the preview the next
measurement needs is never the one reaped. The newest preview, a lone preview, detached worktrees
not named `rN-main` and a `rN-main` that carries a branch are kept; an unreadable branch kills
nothing.

**Removing the worktrees.** After the servers, `--reap` removes the clean worktrees themselves (a
measured run kept 24 of 26 GB in `.parity/worktrees`, ~1.2 GB each, most for PRs long merged).
A worktree goes when its PR is **merged** or **closed**, or when it is the `rN-main` of a round
smaller than `state.round`. Before removing, every process whose cwd is inside it is stopped by PID
(SIGTERM, then SIGKILL after 1.5 s) only when every process with a cwd inside is one of the tree's
listeners, something they spawned, or a `sh`/`npm`/`bun`/`node` wrapper directly above one; anything
else (a shell, an editor, another agent's Bash, a `claude` that shows as `node`, the reaper's own
ancestors) keeps the worktree as `in use by pid N (cmd)`, and so does a process that survives SIGKILL
or a `lsof` that cannot be read (`could not read process cwds`). Then
`git worktree remove` runs **without `--force`** and with a 120 s timeout (a ~1 GB `node_modules`), so git itself refuses a dirty tree. Kept, with
the reason printed: uncommitted changes, locked, no PR yet, PR open, commits that exist on no remote
(unless the PR's `headRefOid` equals HEAD: a squash-merge deletes the remote branch), the default
branch, the active round's preview, an unreadable `gh` / git status / round. A folder under
`.parity/worktrees` that git does not know is reported, never deleted.

`--dry-run` prints the plan and touches nothing. `--emit` is what the hooks pass: it appends
`stale-process`, `worktree-removed {name, reason, killed}` and always one `reap-run {servers,
removed, kept, round, gh, serversStatus, worktreesStatus}` to `events.jsonl` (so a reaper that
silently does nothing shows up as a `gh` status, not as an absence), and takes `.parity/reap.lock`
so concurrent triggers collapse to one run per 2 minutes. The `SubagentStop` and `Stop` hooks start it
detached; the end of each round runs it explicitly. `--json` is additive: `dryRun`, `gh`, `round`,
`worktrees`.

Logs and pid files of a server an agent starts belong under `.parity/jobs/`, never beside the
worktree: a loose file in `.parity/worktrees/` is a path the reaper reports as "not a worktree".

`--running` is **echoed back and never subtracted**: the 1-minute load and the available
memory already include the agents that are running, so subtracting them would count them
twice. `slots` means "how many more may start now"; re-measure before each start.

**Where each number comes from.** Cores: `os.availableParallelism()`. Load: `os.loadavg()[0]`
(unknown on Windows, where it is always zero). Available memory: macOS `vm_stat`
(free + file-backed + purgeable pages, at the page size in its header: 16384 on Apple
silicon), because `os.freemem()` counts only free pages and read 2.0 GB on a machine with 5.3 GB
genuinely available; Linux `MemAvailable` from `/proc/meminfo`, further capped by the cgroup
v2 `memory.max - memory.current` when set (a container's `/proc/meminfo` shows the host);
Windows `os.freemem()`. Swap: macOS `sysctl vm.swapusage`, Linux `SwapTotal`/`SwapFree`
(zero total = no swap, not a cap; Windows: unknown). Disk: `fs.statfsSync(--dir)`.

**An input that cannot be read is `null`, named in `unknown`, and contributes a cap of 1,
never headroom.** `limitedBy` is then `"unknown"`.

**Exit codes:** `0` admit (`slots >= 1`, every input read), `1` no headroom (`slots` is 0;
a known "no" wins over an unknown input), `2` the answer rests on an input that could not
be read (`slots` is at most 1: run one agent at a time) or a flag was not a valid number.
In `--json` a bad flag prints `{ "error": { "code": "bad_flag", "message" } }`.

```json
{
  "slots": 2,
  "admit": true,
  "limitedBy": "memory",
  "inputs": { "cores": 10, "load1": 3.93, "availableGB": 5.31, "swapUsedGB": 1.98, "swapTotalGB": 3, "freeDiskGB": 12.3 },
  "terms": { "memSlots": 2, "cpuSlots": 3, "swapCap": null, "diskSlots": 9 },
  "unknown": [],
  "running": 1,
  "advice": "room for 2 more agent(s) now (limited by memory); re-check before each start"
}
```

`limitedBy` is `memory | cpu | swap | disk | max | unknown`; on a tie the first of
swap, memory, cpu, disk wins, except that `unknown` beats a known term. `terms` are the raw
values, so `cpuSlots` can be negative (load above the core count) while `slots` stays at 0.
`running` appears only when `--running` was passed.

## `parity drift` — what did the source ship since the cut?

The store keeps shipping while a migration is ported. `parity drift` answers
"how far has the source moved" deterministically, so agents read JSON instead of
re-deriving a `git log` incantation.

```bash
parity drift --json                       # source + base from .parity/migration.json
parity drift --source ../store --base 3f9c2ab --no-fetch
```

| Flag | Meaning |
| --- | --- |
| `--source <path>` | Local clone of the source repo. Default: `source.repo` in the state file |
| `--base <sha>` | Commit to measure from. Default: `source.reconciledTo.sha`, else `source.snapshot.sha`. Must be a hex SHA |
| `--state <path>` | State file (default `.parity/migration.json` in the cwd). Read-only: the command never writes it |
| `--head <ref>` | Ref to measure to (default `@{upstream}`) |
| `--no-fetch` | Skip the quiet `git fetch` that runs first |
| `--json` | One-line JSON instead of text |

Flags override the file. `.deco/` is excluded (published CMS content has its own sync).

**Exit codes:** `0` no drift (git ran and the range was empty), `1` drift present,
`2` could not tell: no state and no flags, no source repo or `source.kind` is
`live-only`, not a git repo, base not found / not an ancestor of head, no upstream,
fetch failed. A git failure is never reported as `0`. In `--json` an exit 2 prints
`{ "error": { "code", "message" } }`.

```json
{
  "source": "/work/store-source",
  "base": "3f9c2ab0d1e4",
  "baseFrom": "snapshot",
  "head": { "ref": "@{upstream}", "sha": "9a1b7c4e5d2f" },
  "commits": 2,
  "commitList": [
    { "sha": "9a1b7c4e5d2f", "subject": "fix: hero spacing", "author": "Ada", "date": "2026-05-02T10:00:00+00:00" },
    { "sha": "5e8d2c1a7b90", "subject": "feat: rename hero section", "author": "Bob", "date": "2026-05-01T16:30:00+00:00" }
  ],
  "files": [
    { "path": "sections/Banner.tsx", "oldPath": "sections/Hero.tsx", "status": "R", "group": "sections" },
    { "path": "src/components/Card.tsx", "status": "M", "group": "src/components" }
  ],
  "groups": [{ "group": "sections", "files": 1 }, { "group": "src/components", "files": 1 }],
  "excluded": [":!.deco"],
  "fetched": true
}
```

`group` is the top-level directory, or the first two segments under `src/`,
`packages/` and `apps/`; root files are `(root)`. `files` is the net
`base..head` tree diff (renames detected, new path in `path`); `commitList` is the
commit log of the same range, so a change reverted inside the range appears in
`commits` but not in `files`. Paths containing tabs, newlines or quotes come back
C-quoted from git and are not unquoted.

## `parity variance` — is the score trustworthy?

The score is the product's central claim, so its worst failure is moving when
nothing changed. Nothing measured that: a run reported a number, the next run
reported a different one, and there was no way to separate a real regression
from a flaky check. `docs/ROADMAP-1.0.md` records one instance read the wrong way
round — cold-start variance on a route taken for a slow page, with a transform
written for it.

```bash
parity run --prod ... --cand ...        # twice, against unchanged code
parity variance <runIdA> <runIdB> --score-budget 1
```

```
runs      run-a, run-b
scores    90, 84  (spread 6, budget 1)

unstable checks (identical code, different result):
  FLIP    spa-navigation — status flips pass / fail
  wobble  network-summary — issue count varies 3, 5

UNSTABLE — a score change on this pair cannot yet be attributed to the code
```

The spread is the symptom; the named check is the cause. A check whose status
flips between two runs of the same code is not measuring the code, and every
score it contributes to is unfalsifiable until it is named — which is why this
reports per-check instability rather than a single "±3 points".

- **A status FLIP outranks a count wobble.** A flip changes the verdict; a
  wobble only nudges the score. A flip means unstable at any budget.
- **Runs of different host pairs, or different score versions, are refused**
  rather than reported as unstable. A spread between two different sites is not
  variance, it is a mistake, and averaging it would manufacture a reassuring
  number out of an error.
- **A check that ran in one run and not another is listed separately.** That is
  module selection or an unmet precondition, not noise — calling it flaky sends
  someone debugging code that behaved correctly.
- Exits 0 stable, 1 unstable, 2 not comparable.

It consumes saved runs rather than capturing, so the expensive part stays in
`parity run` and this can be pointed at runs you already have.

## Captures that do not write to the store (`--block-writes`, `--keep-consent`, `--browser-path`)

A comparison opens production in a real browser, and what the page sends on load (a newsletter
sign-up, a cart write, a beacon) reaches the store. `run`, `heatmap` and `section` take three
options for that, the same on each; `run --record` (the recording of production) takes them as
`run` does. All three are off by default, and with none of them the browser, the requests and the
report are what they always were.

| Option | What it does | Default |
| --- | --- | --- |
| `--block-writes` | Requests that write are stopped before they leave the browser, on both sides | off |
| `--keep-consent` | The cookie banner is never clicked: the consent state the caller set up (a storage state, a cookie) stays | off: accepted |
| `--browser-path <file>` | This Chromium. Missing or not starting: the result is `inconclusive` (exit 2), and no other browser is launched or downloaded | Playwright's own |

They are plain options: nothing the caller passes runs inside the page. They apply to the whole
browser, before the first page opens, so both sides always get the same. A shared browser
(`PARITY_BROWSER_WS`) is not used with `--block-writes` or `--browser-path`.

**What counts as a write.** A method is not enough: stores read their catalog by POST, and stopping
those would change the page measured. In order:

1. a platform's own API: a deco invoke of `…/loaders/…` reads and of `…/actions/…` writes; a VTEX
   shipping simulation reads, any other orderForm call and the add-to-cart link (a GET) write; a
   FastStore operation named `…Query` reads and `…Mutation` writes;
2. GET, HEAD and OPTIONS read;
3. a beacon (`sendBeacon`, `<a ping>`) and a form's own submission write;
4. a GraphQL body with its text reads when every operation is a query, writes when one is a mutation;
5. PUT, PATCH and DELETE write, and so does a POST of a form, a file or plain text.

What is left is **unknown**: a POST with a JSON body none of these describe (a persisted GraphQL
operation with no name that says what it is, a search vendor's API, a server function). It is
**stopped**, because the option promises that nothing writes, and named. A comparison that stopped one
never reads as a match: `heatmap` says `inconclusive` (exit 2), `section` exits 2, and `run` turns a
`pass` into `inconclusive`. The fix is to tell it apart (a platform adapter in
`src/engine/platforms/`), not to turn the option off. Analytics collectors are answered 204 as they
always are.

**What the report says.** `captureOptions` in `report.json` (`run`) and in the `--json` output
(`heatmap`, `section`): the options in force and, with `--block-writes`, each request stopped by
method, host and path (never a query string or a body), with its kind (`write` / `unknown`), why, and
a count for both sides together. The text output prints the same. The field is absent when no option
was given.

**Coverage.** The guard is one browser-level CDP `Fetch` session, so it sees every target of the
browser: the page, its iframes, dedicated and service workers, popups, and a `sendBeacon` or
`keepalive` request sent on `pagehide` when a page is closed or navigated away. Playwright's
`context.route` misses that last one (measured on a local page), and does not see what a service
worker answers. Not covered: WebSocket and WebRTC traffic (there is no request to stop).

**Flows that exist to write** (`purchase-journey`, `cart-interactions`, `login`, `account-area`,
`adversarial`, `checkout`) are refused with `--block-writes`: `run` exits 2 before loading anything and
says which. Pass `--flows` without them (`--flows homepage,plp,pdp,search`).

**Vitals.** Every request waits on the guard for a round trip before it leaves, far more on a remote
production than on a local candidate, so `run --block-writes` leaves the `vitals` module out (as
`--skip vitals`) and says so. The HTTP cache itself stays on.

**With a golden.** A recording keeps these rules (all but `--browser-path`), and a comparison with `--golden` takes
them from it: nothing has to be repeated on `run`, `heatmap`, `section`, `gate`, `locate`, `probe`, `plan audit` or
`open-states`. Asking for one the recording was not made with (or for another `--consent`) is refused: its prod is not
the side this run would have captured, so `run --golden` exits 2, and `heatmap` / `section --golden` read prod live and
say why. A recording with no rule is compared as it always was.

## Captures without the tag manager, and with the consent given (`--block-tags`, `--consent`)

A migrated site loads the tag manager only on the real address, so production is measured with ads, A/B tools and
floating widgets that the candidate does not have. And the consent banner is clicked away on every load, which is slow
and not always the same. On `run`, `heatmap` and `section`, off by default:

| Option | What it does |
| --- | --- |
| `--block-tags` | The container script (`googletagmanager.com/gtm.js`, and the scripts of Tealium and Adobe's hosts) is aborted before it leaves the browser, on both sides. Matched by host: a store's own `/assets/gtm.js` loads, and so does a tag the page carries by itself (`gtag/js`). `window.dataLayer` is not touched. |
| `--consent cookie:<name>=<value>` / `storage:<name>=<value>` | The cookie, or the `localStorage` key, is there before any script of the page runs, only on the hosts of the compared URLs (and their `www.` twin), on both sides. The banner is then never clicked: one that still shows is a real difference. |

**What is not measured with `--block-tags`.** `analytics-beacon-parity` and `third-party-scripts-parity` compare the
requests of the tags: they are `skipped` with "not measured: tags were blocked", never a pass. `datalayer-on-load` is measured
only with this flag (the events each page pushes when it loads), and so is `datalayer-on-action` (when a visitor acts on it; its buy button puts one product
in an anonymous cart per product page and viewport, unless `--block-writes`). `datalayer-diff` still
judges, because the store's own code pushes its events without the container; its summary says that the events the tags
push were not measured. Vitals are those of a page without its tags. A container served from the store's own host is
not recognised, and loads.

**Which entry is it?** `parity consent-detect --url <url>` loads the page with the tag manager blocked, accepts the
banner and looks at which cookies and `localStorage` entries changed. Ids of analytics change too, so each candidate is
proven (up to 6, one at a time): a fresh visitor with only that entry sees no banner, and one without it does. Exit 0
prints the `--consent` to use, and the value after a reject when the banner has that button; exit 2 says why not (no
banner without the tag manager, nothing written, the banner stayed). A consent kept in two entries together, in
`sessionStorage` or on the server is not found.

## `--golden` on `section`, `heatmap` and `locate`

`parity probe --golden` was the first single-page command that read prod from a `--record`
recording; `section`, `heatmap` and `locate` take the same flag so a fix loop touches only the
candidate and finishes in seconds. `--prod` becomes optional: the page is the path and query of
`--cand`, on the recording's prod URL.

What a recording can answer, and what it cannot:

| Command | From the recording | Read live from prod instead |
| --- | --- | --- |
| `locate` | prod's whole-`body` box tree at the recorded page and viewport | `--selector` other than `body`, a viewport or page the recording lacks, a truncated tree |
| `heatmap` | prod's full-page frame, its repeat (the noise floor) and box tree, per preset viewport; with `--selector`, the element's crop of that frame and its subtree, placed through the recorded DOM | a selector the recorded page does not place on exactly one element (or whose recorded DOM and frame disagree at that place), a literal `WxH` size, `--prod-cookie` / `--prod-storage-state`, a viewport or page the recording lacks, a recording with no repeat frame or a clipped capture |
| `section` | the HTML facet (`--output-html` alone) | any of styles, screenshot, `--heatmap`, `--box-tree`, `--css-source`, `--prompt` (no facet flag means all of them), a cookie / login pin, a viewport or page the recording lacks |

With `--selector`, what was fixed to the screen over the element in the recorded frame (a cookie notice, a
buy bar) is left out of the comparison and named in the reason (`covered` in `--json`). A clean rest is
`inconclusive`, never `identical`, when more was hidden than the noise ceiling allows.

Anything the recording cannot answer is read live from prod, with a note (stderr for `section` and
`heatmap`, so `--json` stays one line; the `caveats` of `locate`), never compared against an empty
side. A recording that does not load exits 2. The JSON says where prod came from: `section` has
`prodFrom`, `heatmap` has `prodFrom` per viewport and `goldenRecordedAt`, and `locate` lists it in
`caveats`. Prod's content drifts under a long loop, so the note carries the recording's age and a
stale warning past a week.

With `--selector`, `heatmap` resolves the selector in the recorded DOM (`cap.html` of that page and viewport),
spells its element's structural path the way the box tree does (`body>main[0]>section[1]`), and cuts that node's
box out of the frame and its repeat. When it cannot be sure which element that is (no match or several, a box tree
that stopped before it, a DOM and frame that disagree at that place, a box outside the frame) prod is read live, and
the note on stderr says which.

When prod comes from the recording, `heatmap` reads the recording's `prod-varies.json` (where production differs from
itself, #908; `docs/hub.md`) and applies the rule `run --golden` applies (`varyingRegionOf`,
`src/diff/expected-divergence.ts`): another image or other text, or the kind of difference production showed there,
lying wholly inside a varying region leaves `findings` for the viewport's `prodVaries.setAside` (each with its region).
A crop's findings are moved into the frame's px first (the element's box × dpr), so a component that reaches past
the region keeps its finding. A wrong size, spacing or style, a `missing` element, an overflow, and every finding of
an `unsteady` or `unchecked` page stay. A viewport whose only findings were set aside is `inconclusive` (exit 2),
never `identical`; one with others left still `differs`, and its reason counts what was set aside. Each viewport's
`prodVaries` carries the page's state (`unchecked` when the recording was never measured); a prod read live has
none, because its pixels are another load. `section` needs none of this: its pixel facets always read prod live.

## Asked again: `.parity/measure-cache/`

An agent asks the same measurement again, often minutes later, and often of a side that cannot have moved:
production inside one recording, or the candidate at one commit the hub serves. Inside a migration (a `.parity` with
`migration.json`, found from `--golden` or the working directory, worktrees included) these answers are kept in
`.parity/measure-cache/` and reused:

| Command | Reused | Keyed by | Kept for |
| --- | --- | --- | --- |
| `heatmap --golden --selector` | production's cut of the component from the recorded frame (its crop, repeat, subtree, placement) | the recording's identity (its `context.json` bytes), page, viewport, selector | the recording's life |
| `heatmap --golden` | a whole viewport's answer, when the candidate is a hub preview (`previews.json`, its server alive) and production came from the recording | the above, plus the preview's commit, the candidate's path, `--cand-selector`, `--wait`, the viewport's size | 2 hours |
| `html --url` / `--prod` of `html --diff` | the page's HTML, on production's own origin (`source.prodUrl`) only | URL, viewport, `--wait`, deferred resolution | 15 minutes |

Every key also names parity's build (its version and the running bundle), so a new recording, commit or build never
reads an old entry. What is not kept: a cut the recording could not make, an `inconclusive` viewport or one with a side
error, a viewport with `--base` or `--cand-storage-state`, a preview that was rebuilt while it was measured, an HTML
read that answered an HTTP error or left deferred sections as placeholders, any candidate that is not a hub preview
(an agent's own server), and anything outside a migration.

Who reads the candidate back: only an author's own run (`PARITY_AGENT` porter, fixer, fallbacker, perf-optimizer,
reconciler, builder). QA, the reviewer, security, the hub's own page gate (no agent) and `parity run` always measure
the new site; production's side from the recording they may reuse, since a recording never changes.

Every reused answer says so on stderr (`prod's cut of .hero reused from <time> (3 min ago, the recording): --fresh
measures again`) and in `--json` as `reused` (`at`, `age`, `source`, and the viewport or URL). `--fresh` measures again
and replaces the entry. `PARITY_MEASURE_CACHE=off` turns it off. The directory is bounded (512 MB; the oldest entries
go first), each entry is a directory renamed into place whole, a newer measurement replaces an older one, and two
agents writing one key at once leave one whole entry. It is safe to delete.

On a made-up store page of 2.2 MB of HTML and a mobile frame of 980×35,000 px (first call → second call, the same
findings byte for byte): `heatmap --golden --selector` 12.4 s → 4.8 s for QA (production's cut reused) and 0.9 s for a
porter at the same preview commit; a whole-page `heatmap --golden` 62 s → 1.3 s for that porter, and unchanged for
anyone else (loading, scrolling and photographing the candidate is 46 s of it, comparing 29 s, of which production's
own noise floor is 6 s); `html --url` of production 3.7 s → 0.8 s. Starting the process is about 1 s of every call.

## `parity locate` — where is this element on each side?

The primitive under every other comparison, on its own. It exists because
people keep writing it by hand and the hand-written version is wrong in the
same way every time. A real one, 36 lines:

```js
const el = [...document.querySelectorAll('*')].filter(e => {
  if (e.children.length > 2) return false
  const t = (e.textContent || '').trim()
  return t.startsWith(label)
})[0]
```

On the legacy side that landed on the inner card; on the port, on the outer
`<section>`. Two different elements, one label, and a table of `x / y / w / h`
with no column saying which node produced each row — so it read as
authoritative and sent an agent after a 219px offset that did not exist.

```bash
parity locate \
  --prod https://www.example.com \
  --cand http://localhost:3000 \
  --label 'S/S Rio' --label 'Bazar masculino' \
  --viewports mobile,tablet,desktop
```

```
  Bazar masculino — desktop
    prod  h1        x30 y1840 w221.61 h26  22px/500 left
          node: body>section[14]>div[1]>h1[0]
    cand  h1        x50 y980 w519.84 h56  48px/400 start
          node: body>section[14]>div[1]>div[0]>h1[0]
    diff  font-size +26  font-weight -100  text-align left → start  x +20  y -860  width +298.23  height +30
```

The `diff` row is derived, ordered the way the box-tree diff orders its table —
type, then a value change, then pixels — and it prints **below** both node
lines. A delta column invites reading the number and skipping the two nodes
that produced it, which is how someone comes to trust a difference between two
things that are not the same thing. Here the pairing is the command's contract,
so a number only ever appears under a pairing the reader has already been
shown.

`y` is in there because a vertical offset is the thing a hand-rolled `x/w/h`
table cannot see. On one real heading it changed sign across viewports — a
second defect in the same element, invisible to the script that found the
first.

Two things make it different from the script, and they are the whole point:

- **It prints the node it matched on each side.** A measurement whose subject
  is unstated cannot be checked.
- **It refuses when either side has more than one candidate**, instead of
  taking the first:

  ```
    Adicionar — desktop
      prod  24 elements carry this label — cannot tell which
            candidate: body>section[2]>ul[0]>li[0]>button[0]
            candidate: body>section[2]>ul[0]>li[1]>button[0]
  ```

  "I could not tell which" is a useful answer. A confident wrong one is not.

A label is a `data-section` / `data-testid` value — resolved through
[`--plan-dir`](#--plan-dir--the-spelling-table) when the two sides spell it
differently — or the text the element starts with. Attribute matches win over
text matches. For a text match the candidates collapse to the **innermost**
element still carrying the text, because `textContent` includes descendants;
that collapse is what replaces the `children.length > 2` heuristic.

Type is printed next to geometry because type is usually what proves the
defect: a heading at twice the reference's size is a defect nearly every time,
where a container's width differs between two stacks constantly and
legitimately. `--viewports` takes several because a type defect is often one
breakpoint, and three widths is how you tell a responsive rule from a broken
one.

#### The `note` lines

"Innermost element carrying the text" is the right default and it gets one shape
wrong: when one side wraps the label in an extra element and the other does not.
Both nodes carry the text, both are rendered, both have real boxes, so no
refusal fires and none should — the reader is the one who knows whether the two
elements are the same thing. What the command can do is say what looks off.

Three tells, each from a real mispairing, each firing independently:

- **One side's match adds no box of its own** — no padding on any side, and
  something inside it exactly as tall. A search control nested a
  `w-full h-[18px] pointer-events-none` button inside its pill on one side and
  put the click target on the pill itself on the other; the reported
  `+16w / +10h` was the pill's `px-2` and `h-7`.
- **A box too short for its own type.** This one needs a single side: a
  13.008px label cannot live in a 4.61px box, whatever the other side looks
  like. That height is an inline box reporting its line box, which is what a
  label descending into an inner `<span>` measures.
- **Tag, width and height all disagreeing at once.** Two elements that really
  are the same one rarely differ on all three: a `<button>` that became an
  `<a>` still measures the same box, and a spacing regression keeps the tag.

The mirror-image case is why the first tell is not enough on its own. On one
home page `Ver Tudo` paired prod's `<button>` (72.25 × 34, holding its text
directly) against the port's inner `<span>` (50.25 × 4.61), reporting
`x +9  y +102.21  width -22  height -29.39` — four artifacts, with the two
buttons byte-identical at 72.25 × 34. The descended node there is a leaf, so it
has no same-height child, and prod's button has padding: both sides report
adding a box of their own. The other two tells fire.

For contrast, a correct pairing from the same run:

```
  ASAP — desktop
    prod  h2  x356 y2736.88 w728 h176.72  62px/500 center
    cand  h2  x356 y2750.25 w728 h176.72  62px/500 center
    diff  y +13.37
```

Same tag, same width, same height to two decimals, same type, one honest
vertical offset, no notes. That is the shape to trust on sight.

Exits 1 when any label could not be located on both sides, so a loop can gate
on it.

## `parity bench` — one component, in isolation

Every other comparison happens on a whole loaded page, so a component is only
measurable where the site puts it, in whatever state the page happens to be in.
That makes a difference expensive to attribute: a shifted card might be the card,
or a lazy image above it that had not loaded, or the carousel sitting on slide 2,
or the cookie banner. Each round of "is it the component or the page?" costs a
full capture and a person looking at two screenshots.

```bash
# two-sided: both dev servers running, same props
parity bench --component Header \
  --prod http://localhost:8000 \
  --cand http://localhost:3000 \
  --props ./header.props.json

# one-sided: before a source dev server exists
parity bench --component Header \
  --prod https://www.example.com --prod-selector 'header' \
  --cand http://localhost:3000
```

`--plan-dir <dir>` reads `migration-plan.json` so the two sides' spellings of
the component resolve to each other — see
[`--plan-dir`](#--plan-dir--the-spelling-table).

A run that compared nothing — the harness returned a bare wrapper on both
sides — is `inconclusive`, not clean, and `--fail-on-diff` exits 1 on it. The
run JSON carries the flag.

It runs the box-tree diff and the motion diff on the isolated component, writes
`bench-<component>-<viewport>.json` plus a screenshot per side, and with
`--fail-on-diff` exits 1 when either is dirty — so a porter can loop on it.

**The harness is one route, not a Storybook**:
`/__parity/bench?component=<name>&props=<base64 json>`, rendering only that
component inside a `data-parity-bench` wrapper. A target adds it once and
resolves the name through the registry it already has; there is no per-component
registration to keep in sync, which is the part of a component explorer that
rots. Contract, guard and a reference implementation per target:
[`skills/knowledge/parity/bench-harness.md`](../../../skills/knowledge/parity/bench-harness.md).

**A side with an explicit selector is a live page; a side without one is a
harness.** That is what makes the one-sided mode work before the source repo's
dev server exists — and the two-sided mode is the only way to isolate the
ORIGINAL component at all, since a live page cannot be asked to render one
component on its own.

**Props are base64'd** because real props carry `&`, `#`, `+` and `=` — URLs,
query strings, hex colors. As a raw query string half the object silently
disappears, and the symptom is "the component renders wrong in the bench only".

Prefer real prop values over invented ones. `source-project.json` records which
sections each published page composes and their prop keys; the source decofiles
carry the values. A component fed placeholder content converges on placeholder
layout, and that only shows up when somebody opens the real page.

## `parity states` — the hover and animation diff

**Calibrate first: run it with prod on both sides.**

```bash
parity states --prod https://www.example.com --cand https://www.example.com --selector 'header'
```

Every finding is then noise by construction, so anything reported is the
command's floor rather than your migration's. It is the only check that tells
you the floor without needing you to already know the answer — and it is the
check nobody invents for themselves, because comparing something against itself
does not occur to you until a diff has burned you. Do it on any page you have
not measured before.

Every other comparison in the tool looks at a loaded page sitting still. That is
most of a migration and none of the feedback that stalls one: "the header has a
crazy hover effect", "the hover effects are not the same".

There was no instrument for it. `parity migrate`'s interaction capture says so
in its own header — *"'Light' = NO live exercising"* — it records that a `:hover`
rule exists and what the computed `transition` shorthand is, and stops.
`@keyframes` bodies are never read, and the theme keeps motion as two bags of
scalars with no attachment to the elements using them.

```bash
parity states \
  --prod https://www.example.com \
  --cand http://localhost:3000 \
  --selector 'header'
```

Two deterministic signals.

**Declared motion**, per interactive element: `transition-property`, duration,
delay and easing as longhands, plus `animation-*` and the resolved `@keyframes`
bodies the animation names point at.

```
  hdr>nav[0]>a[0]   missing-transition   prod transitions color, background-color over 300ms; cand's node has no transition, and no descendant of it declares one either
  hdr>nav[0]>a[0]   property-set         transitioned properties differ: prod [color, background-color] vs cand [color]
  hdr>button[0]     duration             transition duration 300ms → 150ms
  hdr>panel[0]      moved-to-descendant  prod transitions opacity over 300ms on this node; cand declares it on a DESCENDANT instead (opacity over 200ms). The effect exists — the node carrying it differs.
      cand node: hdr>div[0]>div[2]>panel[0]
```

A finding names the **cand** node too whenever label pairing matched across
divergent structure. Without it the reader cannot check which element was read,
which is how a finding gets believed about the wrong one. Motion pairs labels
before paths — see
[how the two trees are paired](#how-the-two-trees-are-paired) — and takes the
same `--plan-dir`.

**Hover effects**: hover each interactive element in turn, re-read the
component's box tree, and diff against the resting frame. The difference *is* the
effect, as numbers — so comparing prod's set of effects to cand's says which ones
did not survive the port.

When no hover changed anything on either side, the verdict is
`INCONCLUSIVE — no hover changed anything on either side, so nothing was
exercised`, and the command exits 1. "Every hover that changes something in prod
changes the same in cand" is vacuously true of a selector holding no
interactive element, and the element counts are printed either way — a count
nothing fails on is decoration.

```
  Hover effects (7 prod / 5 cand)
  LOST    hdr>nav[0]>a[2] (Sale) — prod moves [background-color, color] on hover; cand moves nothing
  DIFFERS hdr>a[0] — prod [color, text-decoration-line] vs cand [color]
  ADDED   hdr>button[1] — cand moves [transform]; prod does not
```

Notes:

- **Animation names are not compared, keyframe steps are.** Names differ across
  stacks as a matter of course — a hashed CSS-module name against a Tailwind one
  — so comparing them would report every ported animation as broken.
- **A zero-duration transition is not a transition.** `transition-property: color`
  with `0s` declares the property and never animates it, which is most of a
  Tailwind site; counting it would report a lost transition on every such
  element.
- Hovering is sequential and capped (`--max-states`, default 12, per component
  or per card). Hover is stateful — the previous one has to be released before
  the next read means anything — and a mega-nav has hundreds of links sharing
  one hover rule. The cap is never silent: when it cuts anything the output says
  `CAPPED — prod: hovered 12 of 79 interactive elements; raise with
  --max-states N`, and `--json` carries the same lines in `caps`.
- **`--hover-settle` (default 250ms) matters more than it looks.** A pure CSS
  transition needs no wait: its end state is already in the computed style on
  the first frame. Anything gated on a JS timer needs the whole timer. A real
  mega menu with a 120ms hover-intent delay measured as "moves nothing" at
  60ms, and three separate agents on that migration independently concluded the
  menu was broken before anyone suspected the probe. When the first read finds
  nothing, a second is taken at 4× the settle before concluding — so a site
  without hover-intent never pays for one.
- **LOST, UNPAIRED and DIFFERS are three verdicts, not one.** `LOST` means the
  cand element was found, hovered, and stayed inert — evidence. `UNPAIRED` means
  no counterpart was found, which is the *absence* of evidence and not a defect.
  Even with the label pass a third case remains (no path match, no unique
  label), and reporting it as `LOST` would reintroduce
  pairing-failure-looks-like-a-defect at low frequency — worse than at high
  frequency, because nobody would be looking for it. `UNPAIRED` never fails the
  command; when nothing paired at all, the output says so in one line instead of
  printing a list of phantom defects.
- **A hover that restructures the subtree invalidates the comparison, and the
  tool says which properties it invalidated.** Measured on a production header:
  hovering a nav item inserts 64 nodes inside `<header>` (69 descendants → 133).
  That renumbers sibling indices, so the same structural path resolves to a
  *different element* before and after, and the resulting `font-size` /
  `letter-spacing` / `line-height` deltas are two unrelated elements subtracted
  from each other. Reading the five nav items directly showed nothing changing
  but `background-color` on the hovered one and `rect.y` by 1px.

  So every property read across a mutation is quarantined:

  ```
  DIFFERS  header>…>li[1]>button[0] (Men)
             prod also moves [rect.offsetY] on the element itself
             not comparable: [font-size, grid-template-rows, letter-spacing,
               line-height, margin-right, opacity, rect.height] — prod's hover
               restructured this subtree by +64 nodes, which renumbers sibling
               paths, so these were read on elements that may not be the same
               ones. Bench the component, or pick a selector whose subtree the
               hover does not restructure.
  ```

  The hovered element's own path is trusted regardless: insertions land inside
  or beside it, never in its ancestor chain.

  An earlier version of this rule split on the property's *category* — geometry
  escapes, paint and type stay. That was a guess and it was wrong in both
  directions: it reported five renumbering artifacts as defects, and it waved
  off a genuine `rect.height` growth on a hovered element as "possible scope
  artifact". The node a value was read on is the discriminator; the kind of
  property never was.
- **Effects pair by path, then by a unique label** (`data-testid`,
  `aria-label`, or the element's own text). The label pass is load-bearing
  across stacks: a migration routinely changes the ELEMENT, so a nav item that
  was a `<button>` opening a menu becomes an `<a>` that also navigates, and no
  amount of correct behaviour makes `li[0]>a[0]` match `li[0]>button[0]`.
  Without it, five working hovers reported as lost and eight as added, with
  zero changed.

### Different markup per side, and repeated components (product cards)

When no single selector names the component on both sides, give each side its
own: `--prod-selector` and `--cand-selector` (`--selector` is the shorthand for
both). Each must resolve to **one visible element**, or to **product cards**:

```bash
parity states \
  --prod https://www.example.com/category \
  --cand http://localhost:3000/category \
  --prod-selector 'a.product-link' \
  --cand-selector 'div.card'
```

- **One visible element** — the component, compared as always.
- **Several visible elements, some of them product cards** — card mode. The
  non-cards are dropped (a header menu `li` caught by `ul li:first-child` is
  never compared with a card), the first `--max-cards` (default 4) are measured
  one by one, and prod's cards pair with cand's by product name (image `alt`,
  link `aria-label`/`title`) when the name is unique on both sides, then by
  position — every card on a grid shares one hover rule, so card #2 against
  card #2 compares the same effect even when the products differ. Leftover cards
  are listed as `UNPAIRED cards` and not compared; `compared 4 of 24 product
  cards; raise with --max-cards N` says what the cap cut.
- **Several visible elements, none a card** — exit 2, listing the first matches
  with a text snippet. Taking the first match is how a header menu item got
  reported as the product card's hover.

A **product card** is an element with an image, a link (its own, an
ancestor's — `a > div.card` — or a descendant's) and a price (`R$ 79,90`,
`$12`, `12,90 €`) in its text. Class names are not consulted: a port's card is
`div.card` as often as `article.product-card`, and a header menu item has a link
and often an icon but never a price. A matched element that holds another
matched card is the grid, not a card.

An empty pairing — one side resolved to a non-card element and the other to
cards, or no card on one side — is `INCONCLUSIVE` and exits 1, never a pass.

### Three confounders, and what the command does about each

Every false positive this command has produced came from comparing two things
that were never the same thing. Three of them, each with its own guard:

| Confounder | Guard |
| --- | --- |
| **Not the same element.** A `<button>` that opens a menu becomes an `<a>` that also navigates. | Pairing falls back to a unique label, so "New In" matches "New In". |
| **Not the same moment.** A 120ms hover-intent timer means an early read sees nothing. | `--hover-settle` (default 250ms), plus a second read at 4× when the first found nothing. |
| **Not the same node.** A hover that opens a panel inside the subtree renumbers sibling indices, so one path names two different elements. | Per-node fingerprint (tag + label + text). Non-matching paths are quarantined, not reported. |
| **Not the same cause.** A carousel three sections away advances between the two reads. | A control read: wait the same settle, hover nothing, subtract whatever moved anyway. |
| **Not the same level.** Prod animates an outer card; the port animates the panel inside it. | Before calling a transition missing, look for it on a descendant — reported as `moved-to-descendant`, a structural difference rather than a lost effect. |

That last one is why a wide selector used to be the worst place to run this. At
`--selector body` on a real storefront, an auto-advancing carousel produced
~100 `rect.offsetX` changes that were attributed to a hover on an unrelated
link — stable nodes, real changes, wrong cause. The control read costs one
extra read per side (not per element) and the output says how much it
subtracted:

```
119 prod / 113 cand node+property pair(s) were moving with no interaction
(carousel, autoplaying video, anything on a timer) and were subtracted. A large
count means --selector contains something animating on its own; narrow it.
```

**Calibrate with prod against prod.** Point both sides at the same URL: every
finding is then noise by construction, so anything reported is the command's
floor rather than the migration's. On the storefront above that is clean at both
`header` and `body`. Do this before trusting a run on a page you do not know,
the same way `parity variance` calibrates the score.

### The selector is the horizon

Both signals only see **inside** the selector. If a component's open state
renders somewhere else in the DOM — a portal, a sibling of the header, a
body-level overlay — hovering the trigger changes nothing the tree can see, and
the finding reads as a lost effect.

This is not theoretical: on one migration, production's mega-menu panel lives
inside `<header>` and the port's renders outside it. `--selector 'header'` then
reports the reveal as missing on a candidate where it works.

Two tells that you are looking at this rather than a defect:

- the missing properties are all *layout* (`grid-template-rows`, `rect.height`)
  rather than *paint* (`color`, `background-color`) — a panel that opens
  elsewhere takes its geometry with it;
- a longer `--hover-settle` does not change the result.

Fix: use a selector that contains the panel on both sides, or bench the panel
component directly.
- A missing transition outranks any timing nuance. A lost effect is a lost
  effect; 50ms is a feel.
- Exits 1 when prod has an effect cand lost, or when there is any motion
  finding — so it can gate a loop.

## `parity open-states` — what opens on a click, recorded open and compared

Every other capture reads a page as it loads, and a drawer at load is a closed shell: no text, no link. Two closed
shells compare as identical. `open-states` finds what opens from what the markup declares (`aria-haspopup`,
`aria-expanded`, `aria-controls`, a checkbox drawer's `<label for>`, a `<summary>`, a `:hover` rule that shows a
hidden panel of links) and from the words a store's blocks use (menu, drawer, minicart, search, filter, size guide,
modal). It never exercises a buy, a submit, a login or a link that leaves; a trigger that leaves the page anyway is
dropped. Opened, the panel is what became visible that was not, so no selector of it is needed on either side.

```bash
# production's openings into a recording it has (only open-states.json + open-states/ change)
parity open-states record --recording <target>/.parity/golden --plan-dir <target>/.parity

# the same openings on a candidate
parity open-states compare --dir <target>/.parity --cand http://localhost:3000 [--only side-drawer] [--json]

# one recorded opening, as a port needs it (the recording only: no browser, no network)
parity open-states show menu-abrir-menu --dir <target>/.parity [--viewport desktop] [--within "<text>"|#n] [--json]
```

`record` visits the first page of each kind of the plan (four at most), each viewport of the recording, at most
`--per-page` openings per page and `--budget` seconds per viewport. A global opening (in the header, or on several
pages) is recorded once per viewport. Each one keeps its HTML, box tree, picture, links in order with their level
(2 = inside a submenu opened in it), its second levels (six at most) and facts: focus moved into it, Escape
closes it, a click outside closes it, the keyboard opens a hover panel. A bound that cut something sets
`truncated`. Exit 0 recorded, 2 nothing found or no recording. With `--plan-dir` the openings are placed in the plan
(`docs/hub.md`, "What opens on a click").

`compare` finds each trigger on the candidate by kind and name (one of its kind on each side is the same opening
whatever it is called), opens it the same way and compares: which links (missing, extra), in which order, at which
level; the panel's size and box tree; the facts. A verdict per opening and viewport:

- `same` only when something was compared and nothing differs;
- `differs` with each difference (two drawers of the same box with other links differ);
- `inconclusive` with `side: "cand"` when it has no trigger like production's, does not open or leaves the page
  there, `side: "prod"` when it did not open in production's recording; two panels with nothing in them are
  "nothing compared". A recording without `open-states.json` is "open states not recorded", never equal.

Exit 0 every one the same, 1 one differs, 2 nothing compared or one not judged. With `--dir` the result is merged
into `<dir>/open-states-compare.json` and the candidate's pictures go to `<dir>/open-states/cand/` (the hub shows
them). `--only` takes opening ids or plan rows (a row's `opens`).

`show` reads one opening from the recording and prints what a port builds from, so nobody scripts over
`open-states/<id>.<viewport>.box.json` and greps stylesheets by hand:

1. what opens it (click or hover, on which trigger), how it closes (Escape, a click outside, focus), the panel's box
   against the viewport and the path of its picture;
2. an outline of the open panel: each element that matters (text, link, button, image, input, a box with a background
   or a border, a flex or grid row), indented, with its size and position relative to the panel and only the styles
   that are not the initial value or inherited unchanged. Wrappers that carry nothing are looked through. Equal
   siblings are shown once, `×20, each like this:`, then each one's text and href. `#n` numbers a node;
3. the links by level, in order (level 1 is one line when the outline already lists it in that order);
4. the recording's CSS rules whose selectors name the panel's classes: deduplicated, `@media`/`@supports` kept with
   the viewports a width query holds at, ordered by how many elements in the panel they match. A rule matching 0 is
   a state the recording does not show (`.is-open`) or an ancestor outside the panel. The classes no rule names are
   listed. Stylesheets come from the page the opening was recorded on: its `<style>` blocks, and the linked sheets
   the porting step cached in `<dir>/briefs/facts/cache`. A linked sheet neither holds is counted as not read.

Each part is bounded, and what a bound left out is listed under "Left out" with how to narrow: `--within` takes a
text in the panel (the part that text heads), a box-tree key or `#n`, and narrows the outline, the levels and the CSS.
An id that is not recorded, a viewport where it did not open or a `--within` that matches nothing is exit 2 with the
recorded ids listed, never an empty success. A porter's facts hold this output for each opening of its row
(`briefs/facts/<row>/open-<id>.<viewport>.txt`).

## `parity overlay` — does opening a drawer move the page?

A drawer, sheet or modal that locks scroll with `overflow: hidden` removes the
scrollbar; the page widens by its width and every centered element jumps on open
and back on close. `heatmap`, `section` and `states` all measure with overlays
closed, so none of them sees it.

```bash
parity overlay \
  --url https://www.example.com http://localhost:3000 \
  --trigger '[aria-label="Open menu"]' '[data-minicart-trigger]' \
  --close '.drawer-overlay'
```

Per URL and trigger, on a fresh load: read the `<html>` box width and the x of
`--anchor` (default `header a`) at rest, click the trigger, wait for the overlay
to open, read again, close it (`--close` selector, default Escape), read again.
Any delta over 0.5px is an `overlay-layout-shift`, printed with the phase, the
metric and the px. Fix: have the scroll lock set `scrollbar-gutter: stable` on
`html` while it is active, or pad the lock by the scrollbar width. Not a permanent
global gutter: that reserves ~15px even where the scrollbar is overlay or hidden,
so every page at rest is narrower than prod.

| Result | Exit | Meaning |
| --- | --- | --- |
| clean | 0 | Every trigger opened and closed, nothing moved. |
| `overlay-layout-shift` | 1 | At least one trigger moved the layout. |
| inconclusive | 2 | A trigger matched no visible element, nothing opened, the overlay never closed, or there was no scrollbar at rest to remove. |

- "Opened" defaults to an increase in visible `dialog[open]` / `[role=dialog]` /
  `[aria-modal=true]`, checked daisyUI `.drawer-toggle`, `aria-expanded="true"`,
  or a scroll lock on `html`/`body`. Pass `--open <selector>` when the overlay
  shows none of those.
- Width is the `<html>` box, not `clientWidth`: once the root is locked,
  Chromium counts a `scrollbar-gutter: stable` gutter as client area, so
  `clientWidth` grows by 15px on exactly the page that is fixed.
- Runs with scrollbars visible (Playwright hides them in headless by default,
  and `heatmap`/`section` hide them on purpose). `--viewport mobile` has overlay
  scrollbars and comes back inconclusive; use `desktop` (the default).
- `--url` takes several pages; each is judged on its own, so passing prod and
  cand shows whether the shift is inherited or introduced by the port.

## `parity check content-freshness` — served CMS content vs main (#484)

"The candidate shows old content" used to be answered by running
`sync:kv --set-live` by hand, which is a live deploy and the control plane's
job. This measures the lag instead, and changes nothing:

```bash
parity check content-freshness --cand https://my-site.deco-cx.workers.dev \
  --repo ../my-site --ref origin/main      # --repo defaults to ., --ref to origin/main
```

- **Main side:** every `.deco/blocks/*.json` at `--ref`, read with `git ls-tree`
  / `git cat-file`. The checkout is never switched; `git fetch` first if the
  ref should be current. Filenames decode the way the blocks build decodes
  them, and two files that are the same block under different encodings
  (`%20` / `%2520`) count as one.
- **Served side:** `GET <cand>/.decofile`, the admin route `@decocms/blocks`
  wires on tanstack and Next.js sites. It returns the decofile the answering
  isolate holds (after fast-deploy KV hydration), and its ETag is the revision
  hash, printed as `revision`.

| Status | Exit | Meaning |
|---|---|---|
| `fresh` | 0 | Every block on main is served, with the same content (JSON-equal, so key order and whitespace do not count) |
| `stale` | 1 | Lists `on main, not served` and `served with different content` |
| `inconclusive` | 2 | Nothing was compared, and `reason` says why: `/.decofile` answered non-2xx (route not wired, behind auth), returned HTML or non-JSON, the request failed, or `--ref` has no `.deco/blocks`. Never reported as fresh |

`served, not on main` is listed but does not make the result stale: the build
adds synthetic blocks of its own (CSV redirects), and a Studio edit not yet
committed lands there too. `--json` prints the full result on one line.

## `parity replay` — re-run the checks on a recording

```bash
parity run --prod ... --cand ... --record ./rec      # once, with a browser
parity replay ./rec                                   # any time after, no browser
parity replay ./rec --update-expected                 # write ./rec/expected.json
parity replay ./rec --expect                          # compare with ./rec/expected.json
```

Loads a recording made by `parity run --record`, serves the checks' `fetch` calls from
`fetch.json`, runs exactly the checks the recording says were executed, and scores them with the
same code `parity run` uses. Nothing is captured and no browser is launched, so a change to a
check or to the scoring can be tried on real captured pages in seconds. The recording's pages are
the pages it was captured with; `--pages` scoping is not part of a replay.

A recording of `parity run --golden` keeps the golden's reading of production's own variation (`prodVaries` in
`context.json`, `null` when it was never measured; absent for a live run), so the replay sets aside the same findings
with the same `applyProdVariance` and prints the run's line about it ("production's own variation: …"); `--json`
carries it as `prodVaries`, in the shape of `report.prodVaries`. Recordings made before it have no such field and
replay as a live run's: nothing set aside.

| Flag | Meaning |
| --- | --- |
| `--json` | Structured output (meta, outcome, verdict, `missingFiles`, `unrecordedFetches`, and the diff with `--expect`); human text goes to stderr |
| `--out <dir>` | Keep artifacts (the visual check's diff PNGs) here. Default: a temp dir removed afterwards |
| `--expect` | Compare with `<dir>/expected.json` (see [reports.md](reports.md#parity-replay-and-the-corpus-suite)) |
| `--update-expected` | (Re)write `<dir>/expected.json` from this replay; an existing file's `notes` are kept. Exclusive with `--expect` |

| Exit | Meaning |
| --- | --- |
| `0` | The replay ran (and, with `--expect`, matched) |
| `1` | With `--expect`: the outcome differs. Prints checks whose status changed, issue ids added, issue ids removed, and a changed verdict status |
| `2` | Nothing could be judged: not a recording, unsupported `formatVersion`, no `fetch.json`, no page pairs and no flows, no check ran or every check was skipped, an **incomplete** recording (a check made a request the recording lacks; `--json` has `"incomplete": true`; also refused by `--update-expected` and, under `--expect`, 2 rather than 1), `--expect` without an `expected.json`, or an unreadable `expected.json` when updating. Never reported as a pass |

A request a check makes that the recording never saw is not served an empty 200: the fetch throws
`UnrecordedFetchError`, and the replay records it even when the check catches the error and
carries on (some checks then report `pass` on data they never got). Any such request makes the
replay incomplete: exit 2, the requests listed, nothing written. The recording predates a request
the checks now make and must be re-recorded. A referenced file that was missing at record time is
reported as a count.

## `parity run --golden` — capture only cand

```bash
parity run --prod ... --cand ... --record ./golden     # once: both sides, with a browser
parity run --cand ... --golden ./golden                # every cycle after: cand only
```

In a port → measure → fix loop prod has not changed, yet every run recaptures it, which costs
capture time and injects prod's own run-to-run noise into the comparison. `--golden` reads prod's
half of a recording instead. Prod is never contacted: no pre-flight, no site-profile or platform
probe, no selector discovery, no sitemap sampling, no warm-up, and the visual and extra-vitals
passes capture cand only.

**Validated before any browser work (exit 2, every problem listed):**

- `<dir>` is not a loadable recording (the same errors as `parity replay`);
- `--prod` is given and its origin is not the recording's `prodUrl`;
- a requested `--viewports` value is not in the recording;
- the recording was made with `--only`/`--skip` and does not cover the checks this run executes
  (its fetch log only holds those checks' prod requests);
- the recording holds no prod pages and no prod flows (nothing to compare against is never a pass);
- `--pages`/`--pages-file` names a prod path the recording has no visual-pass capture of (the
  paths are listed). Pages are **not** discovered from prod's sitemap: cand is captured at exactly
  the recording's page keys (a pinned `prod->cand` pair keeps its cand path), so every cand capture
  has a prod counterpart.

**Where prod's inputs come from.** Pages, flows and the visual probes (including the prod
noise-floor frame) are the recording's, copied into the run's `screenshots/` so the report links
resolve and nothing the run deletes is the golden's. The resolved `rc` (selectors discovered on
prod, URL hints, profile, CEP) is the recording's; `.parityignore` is read fresh, so an acceptance
added since takes effect. The platform is the recording's `platform` (recordings made before it
existed re-detect it from the recorded home page). Cand's flows pick their own PDP/PLP and search
term from `rc`; nothing is passed from a prod capture to a cand capture.

**Fetches during checks.** Seven checks fetch live on both sides. With `--golden`, a request to the
recording's prod origin is answered **only** from its `fetch.json`; every other origin goes to the
network. A prod request the recording never saw is not made live and not answered empty: it throws
as in `parity replay`, and the run lists it as `golden is stale for: …`, writes it to
`report.json` `golden.staleRequests`, and exits **2** (a failing verdict still exits 1 first). Re-
record the golden to clear it.

**Age.** The summary always prints how old the golden is and warns past 7 days
(`GOLDEN_STALE_AFTER_DAYS` in `src/engine/golden.ts` — a guess, not a measured threshold; a golden
of a rarely edited site stays useful longer). The recording is never written to. `--golden` with
`--record <new dir>` is allowed and records the merged context (a golden of a golden).

Not covered: `parity section`, `states`, `heatmap`, `bench` have their own capture functions and
ignore `--golden`. Without `--golden` nothing changes.

### Measuring where `parity run` spends its time

`parity run --timings` prints the breakdown below; the same numbers are in `report.json`. Measured
on one storefront (4 pages x mobile and desktop, candidate a local production build, prod from a
recording, `--golden`), one run, before the skeleton-wait change:

| Phase | Wall-clock | What it is |
| --- | --- | --- |
| `collect` | 2m40s (36%) | the purchase journey, one chain per viewport; the desktop chain (home 51 s, listing 45 s, product 25 s, add-to-cart 13 s) is the long pole, mobile finished at 59 s |
| `visual-diff` | 3m39s (48%) | 8 captures over 2 workers (a local candidate gets 2 contexts) |
| `checks` | 18 s to 1m17s across runs (7-15%) | the slowest in its own time: visual-regression-keyframes 9 s, seo-deep-audit 2 s |
| `prime-cand` | 5 s | one sequential load per URL |

Summed over the captures (they overlap, so this is effort, not wall-clock), the stages were:

| Stage | Summed | Share |
| --- | --- | --- |
| scroll: waiting for skeleton placeholders between steps | 208 s | 38% |
| scroll: the steps themselves (400 ms per step, bottom, top) | 151 s | 28% |
| settle (2 s in a flow, 4 s in the visual pass) | 40 s | 7% |
| `networkidle` (6 s cap, hit on every page that never goes idle) | 38 s | 7% |
| vitals warm-up (one throwaway load per page) | 35 s | 6% |
| post-scroll (3 s `networkidle` cap + 0.8 s) | 22 s | 4% |
| final skeleton wait before the screenshot | 20 s | 4% |
| screenshot, load, goto, carousel pin, HTML | 32 s | 6% |

The skeleton wait was the cost: the autoscroll waited up to 1.5 s per step for any placeholder in
the document, and the page holds a few that never clear (an image overlay), so every step of every
capture paid the whole cap (a home page: 16 steps, 26 s). It now waits for placeholders that are
rendered and in the viewport, gives up on a kind (tag + class) that has used the cap more often than
one of its elements was seen to clear, spends at most 20 s per page, and ends the wait before the
screenshot once nothing is in flight and the page has not changed for 1.5 s. A placeholder that is
resolving (a request in flight, or the page still changing) is still waited for in full. After the
change the same pages spend 0-5 s there, and the run took 268-296 s (median 287) against 372-447 s
(median 404) before, three runs each, same flags.

**What did not change, on purpose.** The scroll step wait, the settle, `networkidle` and the vitals
warm-up decide what a capture looks like, and shortening them would change screenshots and vitals;
they are the next costs (see `NEXT.md`). Pages that append content on scroll are still cut at a fixed
number of growth events or at the 45 s scroll budget, whichever comes first, and with the placeholder
waits gone the walk gets further in that budget: a listing that used to be cut at 28 000 px now
reaches the growth cap. **A golden recorded before this change holds the old, time-cut height**, so
that pair is now reported as not compared (`appends content as it is scrolled`) instead of as a
small height difference between two captures that stopped at the same wall-clock. Re-record the
golden once after upgrading.

### The migration fix loop: what to run, and what each flag costs

```bash
parity run --cand <candUrl> --golden <dir> --pages <the pages this round touches> \
           --flows none --vitals-pages 0
```

A round's closing measurement is the same command with `--flows plp,pdp,search` in place of `--flows none`,
and the round's `--pages` holds at least one listing page when the site has any. The per-fix loop
clicks nothing, so a filter trigger that does nothing and a sort that changes the URL but not the
order are invisible to it; the `plp` flow presses both (`open-filters`, `apply-sort`, read by the
`plp-controls` check), and the `search` flow types into the header search (`search-autocomplete`,
`serverfn-error-body`). The recording the round compares against must hold those flows
(`--record <dir> --flows purchase-journey,plp,pdp,search`); against one without a prod `plp` capture the
check judges cand alone, by absolute criteria. A recording made without `search` leaves the requested
flow unjudged, which makes the closing verdict `inconclusive`: re-record it once at a round boundary.

Run the full command (no `--flows none`, no `--pages`) once before sign-off.

| Flag | What it saves | What it costs you |
| --- | --- | --- |
| `--golden <dir>` | prod is not captured: no second browser side, no pre-flight, no sitemap sampling, and prod's own run-to-run noise leaves the comparison (measured earlier on the same storefront: 393-543 s without it, 317-396 s with) | prod is as it was when recorded: re-record when it moves (the summary prints the golden's age) |
| `--pages <list>` | only the listed pages are captured and compared, on top of the golden's own: each page costs roughly 15-55 s of capture per viewport on a local candidate (2 workers) | pages not listed are not judged this round |
| `--flows none` | the whole collect phase: 2m03s of a 5-minute run | the `e2e` checks (15) report `skipped` and the report says `flows-skipped`; the checkout is not exercised |
| `--vitals-pages 0` | the sampled extra-vitals pass | none for a fix loop; vitals belong to the performance phase |
| `--viewports mobile` (or desktop) | half of every pass | the other viewport is not judged: use it when the round only touches one |

Measured, same storefront, 4 pages x 2 viewports: the full run with `--golden` took a median 287 s
(268-296, three runs); the loop command took a median 177 s (164-193, six runs; what is left is the
capture of the listing pages, about 45 s each, over two workers). The findings of a loop run are the
full run's with the flow-only ones removed: the pages only a flow visits, and the `e2e` family.

## One answer shape

`parity probe`, `parity heatmap` and `parity preview up` start their text with the result, then
`<command> · exit <n> · <why>`; `--json` has the same word as `answer` (a call `heatmap --json` refuses prints only the
line, on stderr). The word says more than the exit code can.

| First word | `probe` | `heatmap` | `preview up` |
| --- | --- | --- | --- |
| `same` | both sides read, nothing differs (exit 0) | `identical` (exit 0) | never: it compares nothing |
| `different` | something differs (exit 1) | `differs` (exit 1) | never |
| `could not judge` | `inconclusive` (exit 2); also one side only, or `--allow-missing` with the element on neither side (exit 0) | `inconclusive` (exit 2) | not started: no place, no recipe (exit 2) |
| `error` | a side gave no response, no document or a 5xx (any exit); one side's click is covered (exit 1); a refused call (exit 2); the browser did not start (exit 1) | the same, per side | the build or the start failed (exit 1); a wrong `--key` or `--wait` (exit 2) |
| `serving` | | | the URL serves the commit (exit 0) |

`serving` is a word of its own because `same` would read as a page that matches production. A difference seen on one
viewport stands when another viewport failed: the answer is `different`, and the failure is named below it. Two equal
error pages (5xx on a side) are never `identical`: the verdict is `inconclusive`, exit 2, and the answer `error`. A 404
page is compared as any other.

## `parity heatmap` — the zero-tolerance gate

`parity section` explains a difference. `parity heatmap` decides whether there
is one. Different questions, so they are different commands — and only this one
is safe to gate on, because it answers the same way twice and there is no flag
that changes the answer.

```bash
# Whole page, every viewport
parity heatmap --prod https://www.example.com --cand http://localhost:3000

# One section, with the ported selector on the candidate side
parity heatmap \
  --prod https://www.example.com \
  --cand http://localhost:3000 \
  --selector '.vtex-store-components-3-x-container' \
  --cand-selector '[data-fs-product-shelf]' \
  --json

# A page behind a login: one Playwright storageState per side
parity heatmap --prod https://www.example.com/account --cand http://localhost:3000/account \
  --prod-storage-state .auth/prod.json --cand-storage-state .auth/cand.json
```

**Text output: one line per cause.** A border colour or a shadow on one element differs in several regions, and
each region used to be its own line. The text (and the brief the hub gives a fixer) joins regions whose deciding
delta is the same element, property and both values into one line, `… in N regions, largest at x,y — w×h`; at most
5 lines per viewport, then `… N more`. The first line is the answer ([One answer shape](#one-answer-shape)); the
text ends with one `<viewport> left out:` line per viewport (pixels prod does not reproduce, findings where production
varies by itself, differences the base already has, a placement that is not judged), the answer again, and the path of
the full result (`$TMPDIR/parity-out/heatmap-<time>-<id>.json`). A region no delta explains is never joined. `--json` still lists every
region as its own finding.

**Judging a PR: `--base <url>` (#533).** Measuring a PR's preview against prod blames the PR for
every difference main already carries (a theme colour, mirrored `space-x` margins). With
`--base <the base branch's preview>` the base goes through the same capture against prod, and a
viewport is `differs` only on findings cand has and base does not (matched by element + property;
a finding with no element, by type and a coarse position), or on a length, or the component's place, now 1px or
more further from prod than on base. Findings both share are counted as
`absolute.preExisting` and never blamed; prod's own verdict stays on each viewport under `absolute`
for the page-level question. Not-attributable is never a pass: an unreadable base, or a pixel
difference no finding names, is `inconclusive`. When base and cand both have a size prod does not, the
two are compared with each other: the very same picture is `identical` (the PR introduced nothing, and the
reason says prod could not be compared), anything else stays `inconclusive`. The report gains `baseUrl`; without `--base`
nothing changes.

**Where the component sits (`placement`).** In section mode each viewport also carries `placement`: the
element's box in the document and the room to its previous and next element siblings, per side. A crop of the
element alone is the same picture wherever it sits, so an x offset or a width change beyond 1px makes the viewport
`differs` (`placement.judged`, and `[placement]` in the text output). A move down, and a gap to a neighbour that
changed, come from what sits above it or beside it as often as from the component: they are listed in
`placement.named` (`[placement, not judged]`) and never change the verdict, nor does x on a page of another width
(a centred element moves with it). Additive.

**Three verdicts, and the third one matters most.**

| Verdict | Exit | Meaning |
| --- | --- | --- |
| `identical` | 0 | Zero differing pixels, at every viewport in the sweep. |
| `differs` | 1 | At least one pixel differs somewhere. |
| `inconclusive` | 2 | Two comparable things were not compared. **This is not a pass.** |

Also `inconclusive`: a crop under 100 pixels (a selector on a collapsed wrapper
matches trivially on both sides, and a green verdict from comparing almost
nothing is the failure this command refuses), and a full-page capture that hit
Chromium's ~16384px screenshot ceiling — both sides clip identically, so the
pixel count cannot show that the lower half of the page was never photographed.

**Capture normalisation (#464, #467).** Every capture context freezes CSS
animations and transitions (`0s` duration and delay) — before #467 that style
was injected before the document had a root element and silently never applied,
so in-flight motion could still differ between the two sides. `states`, `bench`
and the `migrate` theme/interaction scrape opt out, because motion is what they
read, and so do the vitals-only captures (`parity vitals --no-lighthouse` and
`parity run`'s extra vitals pages): a frozen slide-in banner never shifts layout,
so CLS read under the freeze is lower than what users and Lighthouse see (#190).
Their extra `--runs` samples each get a fresh context too — a page on the
first context reused its HTTP cache and sockets, so a cacheable document came
back with a ~1ms TTFB and the median described a repeat visit. A document that
still comes from the browser cache is kept but labelled `ttfbCached: true` in
the vitals JSON. Both `heatmap` and `section` also hide scrollbars
(including the 15px a `scrollbar-gutter: stable` candidate reserves, which
otherwise made the boxes 1425 vs 1440 wide and the verdict `inconclusive`),
accept a visible cookie-consent banner so it cannot overlap the region, and pin
autoplay carousels a second time *after* the scroll and skeleton wait — a 5s
autoplay moves several times during that ~35s window, so the first pin alone left
prod and cand on different slides. A selector that matches several elements stays
`inconclusive` on purpose: picking one for you is the guess this command refuses.

**Horizontal overflow (#464).** Each side records `horizontalOverflow`
(`scrollWidth - clientWidth` of the document, plus the `widest` element whose
right edge passes the viewport the most — elements clipped by an `overflow`
ancestor, like a carousel track, and `position: fixed` ones are skipped). It is
`null` when the page fits and absent when the read failed. A candidate that
overflows **more than prod** is `differs` with a single `horizontal-overflow`
finding naming that element, decided before the pixels: the overflow shifts
every position, so the pixel diff would only be offset noise. Equal overflow on
both sides and prod-only overflow are not a candidate defect — the pixel verdict
stands, and the human-readable output notes the overflow. A failed read is
`inconclusive`, never a fall-through to the pixels: an unmeasured **cand** always
(content past the right edge can sit outside a full-page frame, so clean pixels
prove nothing about it), and an unmeasured **prod** when cand overflows (no
baseline to call it a regression against). A cand measured as fitting makes an
unmeasured prod harmless. Hidden scrollbars do not blind the read:
`scrollbar-width: none` removes the bar, not the scroll range.

A run goes `inconclusive` when any of these is true, and each is a case that
used to read as success:

- **The two screenshots are different sizes.** `diffScreenshots` crops to the
  intersection, so a candidate 200px shorter than prod scores zero on the part
  that overlaps. That is the largest difference there is and the number cannot
  show it.
- **The selector matched zero or several elements** on either side. Several is
  the quiet one: `.first()` then picks whichever the DOM happens to order first,
  and the two sides can silently land on different elements.

  A `position: fixed` or `sticky` element is captured through
  `locator.screenshot()` with the page pinned to the top first, because for
  those the scroll position is part of the element's state — a hide-on-scroll
  promo bar is simply not there once the settle pass has scrolled the page.
- **`deviceScaleFactor` differs** between the sides. The same screen rasterised
  at 1× and 2× never matches pixel for pixel.
- **Fonts had not finished loading** (`document.fonts.status !== "loaded"`). The
  fallback face renders, so the pixels differ while the computed styles agree.
- **Prod could not reproduce enough of the frame.** Before comparing anything,
  the command captures prod twice and diffs those. Whatever moved between two
  reads of one URL did not move because of the candidate, so those pixels are
  **masked out** of the comparison and everything else is still held to zero.
  The mask is derived, not granted — nobody picked those pixels; prod nominated
  them by failing to reproduce them, which is what keeps this from being the
  tolerance knob the command refuses to have. Past 20% coverage the remainder is
  not worth a verdict and the run is `inconclusive` with the percentage as the
  reason. A missing second capture is also `inconclusive`: the floor is the
  licence to demand zero, so a run without one has not earned the demand.

**Viewport sweep.** `--viewports` takes a comma-separated list; each entry is a
preset (`mobile`, `tablet`, `desktop`) or a literal `<width>x<height>`.

```
default:            mobile,desktop
--viewports all:    mobile,tablet,1024x768,desktop,1920x1080,2560x1440
```

Two by default, not six. One screen size is how a broken breakpoint passes a
gate — but this command is dispatched in a loop (per component, then per PR,
then per fix cycle), and each viewport is a full navigate-and-settle on both
sides. Measured on a live storefront section: **36s for the default, 90s for
`all`**. Ask for `all` when closing a page; leave the default in the loop.

A section already inside the first viewport skips the 30s full-page scroll —
it has already loaded, and scrolling the whole document to photograph a header
was the single most expensive step in the capture. Page mode always scrolls:
there the subject *is* everything below the fold.

Every entry must be clean. One differing viewport fails the whole run — a
breakpoint that only breaks at 1024px is invisible to a mobile-only check. A
malformed entry is an argument error, not a skipped size: a sweep that quietly
shrank would report a pass over screens nobody looked at.

**What it tells the fixer.** Each hotspot is resolved to the element under it.
The context is pinned to `deviceScaleFactor: 1`, so box-tree rects (CSS pixels)
and heatmap coordinates (buffer pixels) are the same unit and can be joined
directly. The command reports a typed finding — `offset`,
`typography`, `color`, `spacing`, `size`, `image-source`, `missing`, `extra`, or
`unattributed` when the box tree cannot say (plus the page-level
`horizontal-overflow` above):

```
✗ 1920x1080   1234 differing pixels in 2 region(s)
    [offset] logo (header>a[0]) sits 5px further left than prod (rect.offsetX: 24px → 19px) at 24,18 — 96×32.
    [typography] h1 at 320,140 — 480×44: font-weight: 400 → 600.
```

`offset` comes from the box tree's own `rect.offsetX`/`rect.offsetY` deltas, so
it names the element and the exact px and it still works when the pixels are not
byte-identical — which is when you need it.

`image-source` is the one finding a fixer cannot fix in CSS. Different image
hosts mean different recompression, and pixel parity is unreachable until both
sides use the same provider.

**Why no tolerance flag.** The visual-regression check inside `parity run`
passes `maxPctDiff: 999` deliberately — its verdict comes from an LLM and the
percentage is context. Here the number *is* the verdict, so a knob that moves it
is a knob that erases it. Antialiasing, font rasterisation and image
recompression are causes to chase, and the command names them; they are not
tolerances to grant.

**Publishing to a PR (`--pr <n>`).** Uploads the failing viewports' diff images
and posts (or edits) one comment with the verdict, the images and the findings,
in English. Images go to `github.com/user-attachments/assets/…` — the only URL
GitHub renders inline in a private repo, since its camo proxy cannot
authenticate to `raw.githubusercontent.com`. The upload is undocumented, so the
returned URL is verified with an **authenticated** `HEAD` (no redirect
following) before it is embedded; anything that fails degrades to numbers and
local paths. **None of it can change the verdict or the exit code.**

`parity run` still produces its own heatmaps for the report's Visual Diff tab.
Nothing was removed from it — this is an additional, stricter instrument.

## Pixel-perfect fix loop

When `parity run` flags a section but you want the LLM to actually patch it, `parity section --all` bundles every signal into one Markdown prompt (`--all` turns on HTML diff + screenshot + computed-styles + heatmap + CSS source + prompt + LLM summary at once — the shortcut formerly named `parity fix`; that name still works and prints a deprecation notice):

```bash
parity section --all \
  --prod https://www.example.com \
  --cand https://example.deco-cx.workers.dev \
  --selector 'header'
```

Writes (under `./parity-output/sections/`):

- `section-<hash>-{prod,cand}.png` — locator screenshots, carousels stabilized
- `section-<hash>-heatmap.png` — pixelmatch with bounding-box analysis
- the box-tree delta table, printed to stdout (see `--box-tree` above)
- `section-<hash>-bundle.json` — machine-readable bundle (deltas + sources + bboxes)
- `section-<hash>-prompt.md` — paste-ready Markdown with embedded images, computed-style deltas, CSS source per property, HTML diff, and an opinionated "summarize what you understand first, no code yet" instruction

If `ANTHROPIC_API_KEY` is set, the LLM is invoked automatically and prints a one-paragraph diagnosis to stdout (uses Claude Vision on the screenshots). Pass `--no-llm` to stay offline.

### Pages behind a login (`--prod-storage-state` / `--cand-storage-state`)

An anonymous context is redirected to `/login` on both sides, so "my account"
would be compared as two login pages. Save a Playwright `storageState` per side
(`context.storageState({ path })` after logging in) and pass it:

```bash
parity section --all \
  --prod https://www.example.com/account --cand http://localhost:3000/account \
  --selector main \
  --prod-storage-state .auth/prod.json --cand-storage-state .auth/cand.json
```

`parity heatmap` takes the same two flags. `parity capture` reads one site, so it
takes one: `--storage-state <file>` (see `docs/migrate.md`). Keep the files out
of git — they hold session cookies.

### Prod runs an A/B test (`parity ab-detect`, `--prod-cookie`, #487)

When a fresh capture and the user's browser land in different buckets, both
"see prod" and disagree. Settle it before another fix cycle:

```bash
parity ab-detect --url https://www.example.com/masculino --selector '.product-card' --sessions 5
#  prod is A/B-testing .product-card: variants seen = [A (sessions 1,3,4; cookie:_abtest=A), B (sessions 2,5; cookie:_abtest=B)] (signals: …)
```

Each session is a new browser context. The selector's box tree (paths, tags,
layout styles — not text, rects, `transform` or `opacity`, which change per
request or per carousel tick) is hashed; sessions with the same hash are one
variant. Alongside, it records experiment signals: cookies, localStorage /
sessionStorage keys and response headers whose name looks like an experiment
(`ab`, `abtest`, `split`, `optimize`, `experiment`, `variant`, …; the bare
`ab` must stand alone, so `tab`/`label` do not count), `data-variant` / `ab-*`
/ `*variant*` attributes and classes under the selector, and A/B SDK globals
(`optimizely`, `VWO`, `_vis_opt_queue`, `google_optimize`, `ABTasty`,
`Kameleoon`). Per variant it lists the signals that set it apart — those are
what to pin.

- `no A/B detected` (exit 0): at least two sessions loaded, every one rendered
  the same structure, and no experiment signal differs between them.
- `prod is A/B-testing …` (exit 1, verdict `ab-detected`): its own finding, not
  a candidate defect.
- `possible A/B …: structure matches but signals differ: …` (exit 1, verdict
  `possible`): same fingerprint in every session, different buckets. This is a
  test that only changes behaviour (hover, slide vs fade) over identical
  markup — the fingerprint is taken after load and cannot see it. Pin the
  bucket the user sees and compare under it.
- `inconclusive` (exit 2): fewer than two sessions rendered the target.

Then compare under one variant. `--prod-cookie name=value` (repeatable) on
`parity heatmap` and `parity section` sets the cookie on the prod host, path
`/`, before navigation:

```bash
parity heatmap --prod https://www.example.com/masculino --cand http://localhost:3000/masculino \
  --selector '.product-card' --prod-cookie _abtest=B
```

A test bucketed in localStorage is pinned with `--prod-storage-state` instead:
save a storageState whose `origins[].localStorage` holds the key/value
`ab-detect` printed. `parity capture` has no cookie flag; use its
`--storage-state`.

Record which variant the migration follows on the component row, so the next
run and the next agent compare against the same one:

```bash
parity plan set-reference ProductCard --note "prod A/B: following variant B (_abtest=B), chosen by the client"
```

Without `--url` the reference stays prod; the note is what carries the pin.

A component built from a Figma frame points at its node instead:

```bash
parity plan set-reference ProductCard --note "from the design" --design-node .parity/design/source.fig#12:34 --selector '[data-section="product-card"]'
```

`--selector` is required with `--design-node`: a plan built from a design (`parity design plan`)
has no selector of its own, and without one every audit of the row is inconclusive. The file is
stored relative to the plan's dir (`design/source.fig`), never as this machine's absolute path;
`plan audit` resolves it against `--dir`.

`plan audit` renders that node (2x) and judges the candidate's element against it with the same
edge-tolerant `approve` judge as `parity design diff`: identical = pass, differs = fail,
`inconclusive` (size mismatch, no capture, no selector, no page, a render missing an image or glyphs, named
in the reason) stays inconclusive. The render is composed over the colour behind the candidate's
element (first ancestor with a background colour, white when none), so a transparent component on a
tinted page is not a background-wide difference. The candidate
page opens at the viewport of the screen the node is drawn on (its top-level frame's width when
that is a screen width, a phone or desktop screen height; desktop 1440x900 for a node on no screen;
a frame inside a Section and a node inside an instance count as on that screen), never at the
node's own box, and the element is cropped from it. A phone-width viewport opens with the mobile
device preset (mobile UA, `isMobile`, touch), so a storefront that picks its layout from the UA
serves the phone markup. The `.fig` is decoded once per run
and one browser serves every capture. The verdict is recorded with `against: "design"`, and every
component with a design node leaves the prod pass, audited or not: those cut by `--limit` are
reported as `designDeferred`, as are those `--max-minutes` stopped before (one budget for the run:
design rows first, the prod pass gets the rest) (pick them up with `--resume`, which also counts a design row that
could not be placed, `page: ""`, as done) and keep the exit at 2 instead of 0, with or without
`--prod`, unless `--only` left them out. `--prod` is optional; without it,
components with no design node are listed as `notMeasured` and the run exits 2 instead of 0 when
nothing differs (a partial read is not a pass). `--only` splits on commas; write a comma inside a
name as `\,`. `skipped`/`vanished` rows are not counted. A design
LINK (`reference.design`, a string) is still never diffed: only a structured node is.

In `parity plan page`, a row with a design node has `against: {kind: "design", url: "<file>#<node>"}`
and its command is `parity plan audit --cand <url> --dir <plan dir> --only <name>` (the dir when
the caller knows it; commas in the name escaped), never `parity section --prod`; an
`upgrade` row with a design node is `validate` (checkable), one with only a design link stays
`upgrade`.

### Parallel migrations on one repo (scopes)

Every command takes a run dir (`--dir` / `--plan-dir`), so each owner keeps a
separate plan with no new flag: `parity plan merge <capture-out>/<host> --dir
.parity/account` next to the shared `.parity/`. Set `scope` in `migration.json`
(`{ "include": [...], "exclude": [...] }`) and the `reviewer` blocks edits
outside it.

One board over every scope — repeat `--dir`:

```bash
parity plan board --dir .parity --dir .parity/account
```

Each card is tagged with the run dir it came from (`[.parity/account] /account`),
and `shell` / `no page` entries are prefixed the same way. A component two scopes
record differently (one owner ported the shared Header, the other's plan still
says pending) is listed under **conflicts** with every scope's row — the board
does not pick one. `--json` carries the same `conflicts` array. `--board studio`
pushes one `--dir` at a time, because card ids are written back into a single
plan.

### When the ported component has a different selector (`--cand-selector`)

A ported component rarely keeps the source's selector: VTEX IO class names
become hashed CSS Modules, `data-fs-*` attributes replace utility classes. Pass
the candidate's own selector so the cand side resolves at all:

```bash
parity section --all \
  --prod https://www.acme.com.ec \
  --cand http://localhost:3000 \
  --selector '.vtex-store-components-3-x-container' \
  --cand-selector '[data-fs-product-shelf]'
```

`parity section` accepts `--cand-selector` with or without `--all`; it defaults to `--selector`.
When the two differ, the generated prompt states both selectors and tells the
LLM to compare rendered output and computed styles rather than class names —
otherwise it reads the expected port divergence as the bug to fix.

## `parity e2e` — single-site functional run

The `audit` command runs absolute checks (vitals, console, network, images, SEO). `parity e2e` runs **all the functional flows** (homepage, plp, pdp, purchase-journey, search, cart-interactions, spa-navigation, optionally login) against a single URL plus all parity checks in single-site mode.

Like `parity run`, `e2e` **detects the platform and auto-discovers selectors via the LLM** (grounded on a real PLP/PDP crawled off the home), live-validates them, and **learns** from each run — so you usually don't need to hand-write `.parityrc.json` selectors. The purchase-journey and cart flows are evaluated on their own terms (a failed or skipped-critical step fails the run) instead of being diffed against a prod baseline.

```bash
parity e2e --url https://www.example.com
parity e2e --url http://localhost:5173/ --flows=purchase-journey   # migrated-build health check
parity e2e --url https://www.example.com --flows=search,cart-interactions
parity e2e --url https://www.example.com --search-terms="camisa,promocao"
parity e2e --url https://www.example.com --refresh-selectors        # re-run discovery, ignore cache
parity e2e --url https://www.example.com --no-auto-selectors        # defaults + .parityrc.json only
parity e2e --url https://www.example.com --no-learn                 # don't write learned-selectors.json

PARITY_LOGIN_EMAIL=test@example.com PARITY_LOGIN_PASSWORD=*** \
  parity e2e --url https://www.example.com --flows=login
```

Selector automation flags (mirror `parity run`): `--no-auto-selectors`, `--refresh-selectors`, `--no-learn`.

Tune the add-to-cart confirmation window with `--add-to-cart-timeout <ms>` (default 3000) when the journey reports a false "add-to-cart sem confirmação" on a site that actually works — e.g. a short-lived success toast or slow TTFB. Persist it per-project as `addToCartConfirmMs` in `.parityrc.json` (issue #143). Applies to `parity run` too.

**Watchdog / `--timeout <min>`:** `e2e` runs under a watchdog ceiling so a wedged browser can't hang a CI pipeline forever. By default the ceiling is *derived* from the flows you actually selected — the sum of each flow's own deadline (engine/flows/index.ts's `FLOW_DEADLINE_MS`, ~90s–420s per flow depending on how much it does) times the number of viewports, plus a fixed slack for selector discovery and report writing. Pass `--timeout <min>` to override it with an explicit ceiling in minutes. When the watchdog fires it prints `⏱ watchdog: cap de …s atingido` naming the cap that was hit, closes the browser, and writes whatever partial report was captured up to that point — it no longer force-kills the process silently (issue #412: a hardcoded 3-minute cap used to `kill -9` the CLI at exit 137, indistinguishable from an OOM kill, before any of the default flows could even finish). A hard `SIGKILL` is still the last resort if the graceful shutdown itself hangs. The report then carries `interrupted: "<reason>"` (additive; not `partial`, so the flows that finished keep their results), and the command exits **2** when nothing failed: a cut run is "could not judge", never clean. `parity sweep` also exits 2 when a post-report probe did not finish (`probesUnfinished`, see [sweep.md](sweep.md#a-sweep-that-did-not-finish-says-so)).

```bash
parity e2e --url https://www.example.com --timeout 10   # explicit 10-minute ceiling
```

**Use `parity e2e` when** you want to validate "does this site actually work end-to-end?" — pre-launch, post-deploy, partner sites, or an agent-in-loop validating a migrated build in CI/PR where there's no prod baseline to compare against (issue #141). **Use `parity run` when** you need to detect *regressions* between two versions.

> `parity run` requires both `--prod` and `--cand` (it's a prod↔cand diff). Running it with a single site (`--prod X --cand X`) is wasteful and produces a degenerate self-comparison — omit `--prod` and the CLI will point you at `parity e2e` instead.

## `parity sweep` — monthly QA sweep of one site

`parity e2e` asks "do the flows work?". `parity sweep` asks "is there anything broken on this
store?" — the pre-go-live / monthly question — and files what it finds where the team works.
One command, four parts:

1. **Crawl.** Bounded walk of the whole site from the home + sitemap: `--max-pages` (default 150),
   `--max-depth` (3), and per-kind samples (`sweep.sample`, default 10 PDPs / 5 PLPs — a catalog
   is one template repeated). Every visited page gets the per-page checks (status, console,
   images, SEO). What the caps left out is counted and reported, so coverage reads as bounded,
   never as complete.
2. **Flows.** All of `e2e`'s, plus three sweep flows: `login` → `account-area` (account pages
   load with the session, survive a reload, logout ends it), `adversarial` (hostile search terms
   incl. an XSS payload, `?page=9999|-1|abc`, `?skuId=abc`, `%00`, `/checkout` with an empty
   cart, quantity 0 / -1 / 9999, double-click add-to-cart, back/forward with a full cart, invalid
   newsletter email, invalid CEP), and `checkout` (VTEX checkout: email → profile → address →
   shipping → **Pix selected, stop**). Flow selection follows the config: `login`/`account-area`
   run unless `login.enabled` is false, with an account from env, cache or created (see docs/sweep.md), `checkout` only with `checkout.enabled`.
3. **Verdicts.** Every probe ends `ok`, `bug` or `inconclusive`. `inconclusive` = the probe could
   not run (selector not found, page never settled) — it is listed under "não verificado", never
   filed as a defect. A sweep where every probe was inconclusive is a `warn`, not a pass.
4. **Trend.** `report.json` gets `mode: "sweep"`, `crawl`, and `trend` against the newest
   earlier sweep of the same host: `new` / `recurring` / `resolved`, with `recurring: true` on the
   issues that survived the month.

```sh
parity sweep --url https://store.example                      # report only
parity sweep --url https://store.example --board studio       # + dry-run of the cards
parity sweep --url https://store.example --board studio --yes # + create/update the cards
parity sweep file --run <runId> --board studio --yes          # file an earlier run (merges sweeper-issues.json)
parity sweep schedule --url https://store.example --org acme  # print the control-plane JOB_CREATE payload
```

**Video, not just screenshots.** In sweep mode every flow page is recorded
(`<run>/videos/<flow>-<viewport>-<n>.webm`) and the animation freeze that keeps `parity run`'s
pixel diff stable is OFF — the point is to see the drawer slide, the modal fade, the carousel
move. Each sweep finding carries its flow's recording as `video` evidence; the `sweeper` agent
reviews motion from it (frame extraction), and a person can just watch it. The crawl is not
recorded (150 pages of video for status/console checks would be noise). Runtime errors the store
throws on a plain page load are a baseline, not a finding: a probe only reports errors it caused.

**Cards.** One per finding ≥ `--min-severity` (default `medium`), status `triage`, title
`[QA] [<page>] <check>: <summary>` (dedup boundary, as in the issue loop), body ≤ 1200 chars with
severity, URL, viewport, expected/actual, numbered reproduction, screenshots and videos (links
when `--artifacts-url` is set), fix hint and run id. The same defect seen on several captures or
viewports (the home is captured once per flow) is one card, not nine. A finding that already has an open card gets its
description refreshed plus a `[parity] ainda reproduz no sweep <mês>` comment; one whose card was
closed gets a new card suffixed `(regressão <mês>)`. Plus one summary card per host-month
(`[QA] Sweep <host> <YYYY-MM>`) with totals, crawl coverage, flows, trend, the cards opened and
the "não verificado" list. Refuses to file when the board's `triage` column has an automation
(each card would start an agent run) unless `--allow-automation`.

**Placing the Pix order.** Off by default. `checkout.placeOrder: true` in `.parityrc.json` AND
`--allow-order` on the command line are both required — it creates a real (unpaid, expiring)
order in the account's OMS every run, and a config file alone must not be able to do that.

**Agent pass.** `/parity:sweep` (plugin) runs the CLI, then the `sweeper` agent reproduces each
finding in a real browser, drops false positives, rewrites reproductions as tickets and explores
what the probes did not; it writes `<run>/sweeper-issues.json`, which `sweep file` merges
(`dropped` ids removed, agent issues winning on id).

**Findings that are not a sweep.** `parity qa file --issues <file.json> --url <site> [--repo
owner/name] [--min-severity S] [--json] [--yes]` files an `Issue[]` (or `{issues}`) through the
same card core, applying `card-review.json` found next to the file; no summary card, dry run
unless `--yes`. Findings sharing a `rootCause` are one card whatever check or source reported
them. Proof gate: a finding with neither an evidence file on disk nor a `verify` command, or
citing evidence not on disk, is held as `unproven` (printed with its reason, `unproven` in
`--json`), never filed and never dropped silently. `--dir <.parity> --round N --source S` make a
real filing record a `findings-filed` event. A migration files its triage and pixel-gate findings this way — see
[`sweep.md`](./sweep.md#one-qa-two-modes).

**Scheduling.** `sweep schedule` prints the `JOB_CREATE` payload for a monthly k8s cron job on
the deco control plane running the `ghcr.io/decocms/parity` image (`packages/parity/Dockerfile`);
`/parity:sweep schedule` makes the MCP call. Needs the `jobs` feature on the org, the image prefix
allowed, and a cluster Secret with the credentials — see `docs/sweep.md`.

Exit codes as `e2e`. Env: `PARITY_LOGIN_EMAIL`/`PASSWORD`, optional `PARITY_CHECKOUT_NAME` /
`PARITY_CHECKOUT_DOCUMENT` / `PARITY_CHECKOUT_PHONE` (only when the VTEX checkout asks),
`PARITY_STUDIO_*` for the board.

## `parity benchmark` — User Navigation Benchmark

A client-facing before/after story for a migration. It simulates a
real returning visitor and times each step of a shopping journey on **both** sites,
emitting a **single self-contained HTML** report (PT/EN toggle, mobile/desktop tabs,
scrollable full-page prints, links to every tested page).

```bash
parity benchmark --prod https://www.acme.com.br --cand https://acme-tanstack.deco.site
parity benchmark --prod ... --cand ... --plp /novidades --viewports mobile,desktop --open
```

**How it works.** A *scout* validates, in the browser, a category (PLP) and a product
(PDP) that actually work on **both** sites (render products, no error) and pins the
same pages for both. Then, as a returning visitor, each side warms the edge **and the
browser cache** (`--warmup-runs`, default 2) and is measured `--measured-runs` times
(default 3, median). Each navigation is timed by **wall-clock from the click to the
first product image rendering** (not `networkidle`, not the HAR). Steps: home load,
home→PLP (hamburger menu), pagination (per page × per technology), PDP entry, product→
product SPA shelf hop, and — only when the product has a colour variant — variant switch.
Web Vitals come from Lighthouse (cold first visit) per viewport. A full HAR of the
session is saved as `user-navigation-benchmark-<viewport>-<side>.har`.

**Content sites** (no PLP/PDP) auto-switch to a `content` journey
(`--journey content` to force). The prod home page decides, not the platform: a store on a
platform parity does not know gets the commerce journey, and the run prints the signal that
decided it. On a content site the scout picks two internal content routes that
load on **both** sites (from the prod home's nav), and each side is measured on
**home-load → click to page A → click to page B** with the same warm-context /
median / Lighthouse scaffolding. This is exactly the click→content timing that a
Speculation-Rules / hover-prefetch setup improves. The commerce journey above is
unchanged. Before each content hop the anchor is revealed (untimed): the mobile
hamburger is opened and dropdown triggers are **clicked** (deco dropdowns open on
click, not hover) until the target link is visible, so the hop is a real hover →
click instead of a cold `goto`. Nav items that own a submenu are dropdown toggles,
not pages, and are skipped during discovery. `--pages /a,/b,...` replaces the nav
scrape with your own candidates (the migration orchestrator passes the plan's closed
pages); they are still validated on both sites and the first two that load are used.

**Content steps end at content-ready, not `networkidle` (#259).** A prefetched page is
readable long before its trackers go idle, so waiting for `networkidle` hid most of
the prefetch gain. Each content step (home load and both hops) is timed to the first
moment the main content (`main`/`[role=main]`, else `body`) is visible in the viewport,
its largest image (≥120px, the LCP-ish element) has decoded — or, with no image, it
shows real text — no spinner / skeleton / `aria-busy` / indeterminate progressbar is
visible, and, for a hop, its text differs from the page the click left (a SPA updates
the URL before it swaps the content). Both sides use the same check, polled every
50 ms, capped at 8 s (12 s for the home load); a step that never gets there is
`ok: false`, as below.

**Content-journey numbers from before this change are not comparable.** `home-load`
and both content hops used to stop at `networkidle`; they now stop at content-ready, so
they read lower even when nothing on the site changed. Compare runs made on the same
version only.

**Prefetch is checked, not assumed (#259).** Every link-click hop (PDP entry, shelf
hop, content hops) records whether the browser issued a `Sec-Purpose: prefetch` (or
`prefetch;prerender`) request for the target between the **start of the current
document and the click**, as `prefetched` on the step in `report.json`. The request
listener is attached when the browser context is created, so a prefetch fired at page
load by an `eagerness: eager`/`immediate` rule counts as well as a hover-triggered
one. `prefetched: false` means that whole window was observed and no prefetch
happened: the report says so under the bars ("Sem prefetch / No prefetch") and the
CLI summary tags it `sem prefetch: prod|cand`, so it is never read as a
prefetch-enabled number. `prefetched: "unknown"` means the window was not fully
observed (document start unreadable, listener attached late); nothing is printed for
it, because "no prefetch" would then be a claim nobody checked. A phase is `true`
only when every measured pass was; any `"unknown"` pass makes it `"unknown"`.

On **mobile** viewports the click is a press → 500 ms hold → release (clock starts at
the release), because Chromium's `eagerness: moderate` triggers on pointerdown there,
not on hover. When the time comes from a `goto` instead of a click — no visible link,
or a click that did not navigate within 6 s (a dropdown toggle, an intercepted click)
— the step note says "medido via goto … sem hover/prefetch" and `prefetched` is left
out, instead of passing the goto off as a click time.

| Flag | What it does |
| --- | --- |
| `--prod <url>` / `--cand <url>` | Production ("before") and candidate ("after") URLs (required) |
| `--viewports <list>` | `mobile,desktop` (default) — pick one or both |
| `--warmup-runs <n>` | Warmup passes before measuring (default 2) |
| `--measured-runs <n>` | Measured passes per side, reported as the median (default 3) |
| `--paginations <n>` | How many times to scroll/paginate the PLP (default 3) |
| `--pagination-cap-ms <n>` | How long one scroll waits for new cards (default 5000). A load slower than this is truncated to the cap and read as "no more products", so raise it for a slow paginator |
| `--plp <path>` | Pin the PLP path (skip auto-discovery), e.g. `/novidades` |
| `--journey <type>` | `commerce` (home→PLP→PDP→variant) or `content` (home→page A→page B, for blog/custom sites with no PLP/PDP). Auto-detected from the prod home page when omitted, by the same rule as [`--profile`](#site-profile---profile-commerce-vs-content); the run prints the signal (#251) |
| `--pages <paths>` | Content journey: comma-separated candidate pages (e.g. `/blog,/sobre`) instead of scraping the home nav; the first two that load on both sites are measured. Implies `--journey content` when `--journey` is omitted |
| `--no-vitals` | Skip the Lighthouse Web-Vitals pass (faster) |
| `--no-auto-selectors` | Skip LLM selector discovery (defaults + learned only) |
| `--lang <pt\|en>` | Default report language (the toggle switches live) |
| `--open` | Open the HTML report when done |

Broken steps (a route the candidate doesn't have, pagination that didn't advance) are
flagged red and listed in a warning banner instead of being reported as a fake win.

**A step that hit its readiness cap is marked, not measured (#408).** Each step's
readiness signal (the product image rendering, or content-ready on the content
journey) either fires before the cap or it doesn't — there's no in-between. A step
that never got the signal is recorded `ok: false` with a note explaining it hit the
cap, exactly like an error page or a missing route; a phase aggregated across several
measured passes is only `ok: true` when **every** pass came back clean (one lucky pass
among several timeouts no longer launders the phase to a pass). When either side has
at least one such step, the report's hero number reads **"inconclusivo"** instead of a
bare "N× faster" — the per-step times are still shown (with the failing ones red and
the warning banner underneath), but the headline claim is withheld until every step on
both sides actually measured something.

**One run is not a regression detector (#274).** Prod, which does not change between
runs, has been measured drifting ~2x from one run to the next (network, CDN, machine
load) — and the median of `--measured-runs` drifts with it, since the cause outlasts the
run. So:

- Every step carries `spread: { minMs, maxMs, samples }` in `report.json` (the range of
  its measured passes; per-pass sums for `pagination`). The CLI summary prints it as
  `prod 7.30s (7.14s–11.96s)` and the HTML report shows it under each bar.
- When the prod↔cand difference of a step is no larger than either side's own range,
  the step is greyed out in the HTML and the CLI prints `~ prod variou 4.82s entre
  passes; a diferença de 520ms está dentro desse ruído — não é resultado`. Failed steps
  and steps with fewer than 2 passes are not judged; with `--measured-runs 1` the
  summary says no difference can be told apart from noise.
- prod and cand are measured **concurrently** in the same run (not all-prod-then-all-cand),
  so drift during the run hits both sides alike. To measure your own change, put both
  versions in one run — `--prod <cand-before> --cand <cand-after>` — instead of comparing
  the numbers of two separate runs.

## `parity loadtest` — throughput and per-segment warmup

Does the site hold N req/s, and did the load warm **every** cache segment? Plain
`fetch` at a constant arrival rate — no browser, so it reaches the whole sitemap
where `cache`/`vitals`/`benchmark` only go deep on a few pages (issue #353).

```bash
parity loadtest --url https://cand.example.com --rps 20 --duration 600
parity loadtest --url https://cand.example.com --paths paths.txt --rps 10 --duration 60 --devices mobile,desktop --json
```

| Flag | Default | |
| --- | --- | --- |
| `--url <url>` | required | Base URL |
| `--paths-from sitemap` | `sitemap` | Paths from the sitemap (auth pages skipped — they BYPASS by design) |
| `--paths <list-or-file>` | | Comma list or one path per line; overrides the sitemap |
| `--limit <n>` | `0` (all) | Cap distinct paths |
| `--rps <n>` | `10` | Requests per second, hard cap **100** |
| `--duration <s>` | `60` | Seconds, hard cap **900** |
| `--devices <list>` | `mobile,desktop` | UAs rotated per request (the same UAs the browser commands use) |
| `--json` | | Full result on stdout |

**Why rotate devices.** A device-segmented edge cache keeps one entry per
`x-cache-segment` (`desktop|r=all`, `mobile|r=all`). A generator sending one UA
warms one segment: a desktop-only run reported a fast p50 while the mobile half —
most real traffic — stayed cold. Devices rotate fastest, so `paths × devices`
requests touch every pair once; `coverage` says what share was reached.

**What it reports** — overall and grouped `bySegment` (keyed by the worker's
`x-cache-segment`, `<device>:unreported` when absent), `byDevice` and `byKind`:
requests, status mix (`error` = no response), p50/p95/p99 latency, and hit rate
from `x-cache` (falling back to `cf-cache-status`). `hitRate: null` means no
response carried a readable cache header — not 0%. Redirects are not followed, so
a redirect loop shows up as its 3xx.

**Client limits are reported, not hidden.** `sentRps` is what was actually
offered. When more than 512 requests are in flight, further slots are dropped
rather than queued, and dispatches more than 250ms late are counted; either sets
`clientLimited: true` with `clientLimitedWhy`. In that case `sentRps` is this
machine's ceiling, not the site's.

**Exit codes:** `0` ok · `1` any 5xx or network error · `2` refused (cap
exceeded, unknown device, **no paths** — nothing measured is never a pass) or every
request failed · `3` client-limited.

Not yet: a section in the HTML report, and reuse as the warmup stage for
`benchmark`/`vitals`.


## `parity probe` — one question, one page, seconds

Fix agents measuring a page used to write a throwaway browser script each time (launch, two
viewports, prod vs candidate, scroll, sleeps, JSON): more than 37 in one migration, with a 27 s
median per run. `probe` is the harness they kept rewriting: `capturePage` with `lean` (the gate's
fixed-depth scroll, no screenshot, no vitals, CSS animations frozen in the context as `heatmap`
does) plus a few in-page reads on the page it leaves open, both sides and both viewports in one
call. It is not a verdict (`run`), a regression gate (`gate`) or a pixel diff (`heatmap`).

| Question | Flags |
| --- | --- |
| Where does each section start, how tall, per side? | `--sections` (name, top, height, placeholder; pairing, per-section delta, page height) |
| WHICH links / images / text differ? | `--links` / `--images` / `--text`, scoped with `--within <css>` (multiset diff of normalised hrefs; own host, hash, trailing slash and tracking params removed; reordering is not a difference) |
| Does this console message appear, is it new on cand? | `--console [--match <regex>]` (errors + warnings, classified) |
| Which requests matched? | `--requests --match <regex>` (counts by status, first ones, diff by host+path) |
| Where is this element, what is its style? | `--select <css>` or `--text-anchor <visible text>`, `--ancestors <n>`, `--screenshot <path>` |
| Does this click work? | `--click <css>` or `--click text:<visible text>`: what `elementFromPoint` hits, then a real click; URL change, dialog opened, overlay share, new console errors |
| Interact first, then read? | A sequence of steps run in **argument order**, identically on both sides, before the read: `--click <css>` / `--click text:<text>` (repeatable), `--click-text <text>`, `--click-role <role>:<name>` (Playwright `getByRole`: icon-only buttons by `aria-label`, no coordinates), `--type <css>=<text>` (types char by char, then waits for network idle and settles: autocomplete), `--select-option <css>=<value\|label>` (native `<select>`; a custom dropdown is a sequence of `--click`). Combine with any read, e.g. `--click '#buy' --click '.drawer .plus' --text --within '.drawer'`, or `--type 'input[name=q]=rel' --requests --match autocomplete` |
| Does the ORDER differ? | `--ordered` with `--links` / `--text` / `--images` / `--select`: the multiset diff cannot see "same products, different order" (a sort that does not reorder). With it, `order` carries `firstDivergence` (index; the shorter length when one side is a prefix of the other), both sequences from there (capped by `--limit`) and the totals; `--select` reports `linksOrder` for the element's links |
| Show me the page after the sequence? | `--shot <path>`: a viewport screenshot per side, `<path>-<side>-<viewport>.png`; the paths are in `viewports.<vp>.sides.<side>.shot` |
| Several elements, several pages? | ONE call, never a shell loop: repeat `--select <css>` to read every element on the same load (`viewports.<vp>.elements[]`, one report per selector with its `target`; `element` stays the first; `--screenshot` adds `-2`, `-3`… per extra selector), and repeat `--page <path>` to read several pages over one browser (one short answer, one `--json` line and one full-result file per page; the exit is 1 if any page differs, else 2 if any could not be judged, else 0). Measured on a 3.7 MB page: five `--select` in a loop 21.6 s, in one call 4.2 s, the same findings byte for byte |

Sides: `--cand`, `--prod`, or `--golden <dir>` for prod. A recording holds each page's post-scroll
HTML, console and network, so `--links --images --text --console --requests` read prod from it and the
production site is not hit; the output says `from: golden` and when it was recorded. A recording holds no
geometry: `--sections`, `--select`, `--text-anchor` and `--click` need `--prod` live (exit 2 otherwise).
With `--golden` the scroll defaults to `full`, because the recording was walked to the end and a
shallower cand would list everything below as missing. `--scroll none|depth:<n>|full` overrides (default:
the gate's depth, 4 viewports).

Steps: `--click` alone is still the click question above; with any read flag, or repeated, it is a step.
The reads (`--links`, `--text`, `--requests`, `--select`...) see the page AS THE SEQUENCE LEFT IT, and
requests and console messages are those of the whole load plus the sequence. A navigation a step caused
is recorded in `sides.<side>.steps.navigations` (`atStep`, `from`, `to`); `sequence` echoes the steps.
If a step fails on one side (target not found within 5 s, not clickable...), that side is **not judged**:
`sides.<side>.unreadable` names the step and the error, every read is `inconclusive`, and with nothing
comparable the exit is 2: "could not compare", never a pass. A sequence needs `--prod` live (a recording
holds no interactions). Steps only prepare the page: ask for at least one read.

Honesty: every mode prints what it read (`read: {prod, cand}`). A selector or `--within` that matches
nothing, a side that did not answer, zero items on both sides, and an empty diff on a page that appends on
scroll are `inconclusive`, never `match`; a diff on such a page is reported with a `caveat`. `--allow-missing`
turns "matched nothing" into a finding. One side only reads (`compared: false`).
Exit 0 read and nothing differs, 1 differs, 2 could not read or compare.

Output: a short answer by default, under 3,000 characters (a normal two-viewport read is well under
2,500). First line `<answer>: probe <page> · exit <n> · <summary>`, with the answers of
[One answer shape](#one-answer-shape); then the sources; then per viewport each side's status and page
height, each mode that differs or was read one-sided with its counts and up to 5 entries (`… N more`
when there are more), and the modes that match as one `equal:` count. Every read that could not be judged
(`! <viewport> <mode> inconclusive: <reason>`, and unreadable or failed sides) comes before the viewports, so it
is never below a list of equal ones; when something differs, that comes first and these close the answer (up to 5).
`--console` lists only the
messages NEW on cand, with a count per class (`newByClass` in the JSON). The full result is always
written to `$TMPDIR/parity-out/probe-<time>-<id>.json`, named on the last line; `--json` (or
`--pretty`) prints it instead, in the shape above.

Timings, measured against a local production build with a recording as prod (one storefront, both
viewports): cand alone at the gate's depth ~4 s per call; links/images/text/console with prod from the
recording ~7-8 s on a home page; ~23 s on a listing walked to the end with `--scroll full` (a feed: the
`--golden` default; use `--scroll depth:4` for ~4 s when you only care about the first screens).
A cold dev server answers its first request late: warm it first (probe does not prime).


## `parity buy` — does the buy button still reach the cart

```
parity buy --cand <preview> --base <the site without the change> [--page /shoes] [--product /shoe/p]
           [--viewports mobile,desktop] [--json]
```

Clicks what a visitor clicks, in an anonymous session per side and viewport, with no model: the buy button of
`--page`'s shelf, then the product page's, and waits for the SKU to be added to the cart. That is a cart request the
server accepted, or a navigation to the platform's add-to-cart link with a SKU in it (`CART_ADAPTERS` in
`src/engine/platforms/`). Give `--page`, `--product` or both; with both, `--product` is walked when the page has no
shelf button. The button is found by `buyButton` (`.parityrc.json` can override it) or by its whole label, and only
one that is on top at its own centre after an instant scroll is clicked: a closed drawer's, an inert one and a
carousel's hidden slide match "buy" and come first. A size is chosen when the store asks for one.

It stops at the cart. No document of the cart or the checkout is loaded, no form is filled, and no order is possible;
every answer says `checkoutWalked: false` and, in words, that the checkout was not walked.

| Exit | Verdict | When |
| --- | --- | --- |
| 0 | `ok` | the candidate adds to the cart as the base does, or the base's button was clicked and did nothing |
| 1 | `changes` | the base adds and the candidate, tried twice, does not (viewport, step and element are named); or its shelf lost its button |
| 2 | `inconclusive` | neither side adds, no button, out of stock, a page did not load, another way to the cart, another SKU of the same product, an error of the site's own scripts that only the candidate throws. Never a pass |

A cart kept only in the browser, or written through a server function whose address says nothing of a cart, is not
recognised: that is `inconclusive`, not a failure.

## One home per datum

A migration's data lives in exactly one place and is read through exactly one command. The registry is
`src/migrate/state-layout.ts`: every top-level `migration.json` key and every `.parity/` file or directory,
with who writes it, the `parity` command that reads it, and where it must not be copied. Four things are
rendered from it: `parity doctor`, `parity state get`, the plugin's write guard
(`hooks/state-layout-guard.mjs`, which denies an agent write that introduces an unregistered top-level key
and names where the data lives) and the orchestrator's table
(`skills/migration-orchestrator/state-layout.md`). `bun run sync-state-layout` regenerates the last two; a test
fails on drift.

- `parity state get <key> --dir <target>/.parity --json` returns the one key asked for. Append-only data
  (`events.jsonl`, `llm-usage.jsonl`, `jobs/`) is marked in the registry and never read whole:
  `parity state get events.jsonl --type phase-change --since 6h --limit 20 --json`.
- The write guard denies when it can see the resulting file (Write content, or an Edit applied to the file on
  disk) and only warns when it cannot; a legacy key already on disk is left alone, so a stale state can still be
  updated and cleaned up by the owner (`attic/` is where leftovers go).
- Adding a key is deliberate: register it (owner, reader), then `bun run sync-state-layout`.
- **Write with `parity state set|merge`, not with the shell.** The Write/Edit guard cannot see
  `jq '…' migration.json > tmp && mv tmp migration.json` or a `python3` dump, which is how the file is mostly
  written in practice. The writer refuses an unregistered key (naming its home), is atomic and logs
  `state-set {key}`. A PreToolUse+PostToolUse `Bash` hook (`hooks/state-stray-key.mjs`) is the net for what
  still goes through the shell: it only acts on commands that mention `migration.json`, snapshots the keys
  before, compares after, and when a key outside the registry appeared it cannot deny (the command already
  ran) but it warns the agent with the key's home and logs `state-stray-key {key}` for the doctor and the hub.

## `parity inventory --prod` — every route and section of the store

`parity inventory --prod <url> [--dir .parity] [--json]` (no `--kind`) answers "what is there to migrate"
before any triage (#1066). Deterministic and model-free: plain GETs of the server HTML, no browser.

- **Routes**, each with where it was found (`found: sitemap | nav | crawl | platform`), its HTTP status when
  it was requested, its redirect target and why it was not read. Sources: every child of every sitemap index
  (robots.txt's `Sitemap:` lines and `/sitemap.xml`); header and footer links (`nav`) and body links (`crawl`)
  of the home and of every page read; what a platform adapter declares (`engine/platforms`, `routes`).
  Routes outside `routes.json` are counted (`outOfScope`), never read.
- **Kind**: for a page read, what the platform's markup says it is (VTEX IO's page id: `store.product`,
  `store.search#…`, `store.custom#…`), else the shape of its URL; a route never read has only its URL.
  `kindFrom: page | url` on each route says which.
- **Templates**: a page kind plus the ordered sections it renders. The content of a page
  (which product, which price) never enters it, and neither does a section the markup renders for one
  viewport only (`md:hidden`, `responsive-layout.mobile`): two product pages are one template, and a
  phone-only banner is in `viewportOnly`, not a second template. Pages are read in two waves: the home, then
  up to `--sample` per kind (default 5; landing and content pages up to 40) plus every route only a link names
  (its status is the point), then the same again over what the first wave linked to. Each template keeps
  `count` (pages read as it), `examples`, `members` and `of: {routes, read}`, the sample it was judged from.
- **Sections**: a platform adapter's names when the page carries them (VTEX IO: the block id, e.g.
  `flex-layout.row#hero`, the declared `block` and `app: {vendor, name, major, origin}`; deco:
  `data-manifest-key`), else the page's landmarks and the rows of its main area, named by `data-section` /
  `data-component`, a digit-free id, or the first non-utility class with its hash off. `repeats` is in how
  many templates a section is. On VTEX IO the header and footer are the blocks in the page's `$before_` /
  `$after_` slots, and `app` comes from the block's `component` (its `block` id names the theme that declares
  it). IO serves the rows of one device only, and this reads as a desktop: a phone-only row nested or at the
  top of a page is not listed.
- **Apps**: one row per `vendor.name@major`, `origin` `native` / `own` (the store's account) /
  `third-party`, `sections` (where it is used, nested blocks included: a section id, or a platform slot such as
  `$after_pixels` for a tag manager), `templates`, `pages` (the first five read that show it), `evidence` (the
  block that names it, the script or address it loads) and `hosts` (`{host, kind: script | endpoint, url}`: each
  `<script src>` and each absolute address inside an inline script, off the store's registrable domain and off
  the platform's own CDN). A host whose name carries an app's vendor joins that app; any other is a
  `third-party` app of its own, named by its registrable domain and with no `major` (a tag, a chat with no
  block). `appsRead: {state: read | not-read, why?}` says whether a block tree was in any page read:
  `not-read` is **not** "no apps", and the text says `block tree NOT READ`. `decision` stays `null` in the file:
  decisions are below.
- **App decisions** (#1067): `reuse` (the new site calls the same service), `port` (rebuild it) or `leave-out`
  (needs a reason). Recorded like a coverage waiver, a `decision` event plus a `state.decisions` entry with
  `surface: "app"`, `app`, `decision`, `why`, `delegated`; the answer to the apps question counts too. A
  decision nobody recorded is a **suggestion**, computed on read and shown as one: native = the target's own
  section (named, on a FastStore target) or `port`; a third party with a script or endpoint = `reuse` with
  `how` (the script or endpoint production loads, public ids included); own = `port`. The hub never suggests
  `leave-out`. An app nothing classifies (a third party with no host seen) is undecided: the hub's inventory
  step parks ONE question for the store listing them (`q-inventory-apps-<n>`, answered with one word for all or
  `<app>=<decision>: <reason>` per line), or, under `autonomy.decisions: "delegated"`, decides `port` and records
  it `delegated: true`. A delegated `leave-out` is refused. The text and `--json` (`apps`) list each app with
  its decision and who made it (`owner`, `delegated`, `suggested`, or undecided). A porter's brief for a
  component from an app names it and its decision: `reuse` is integrated from its script or endpoint, never
  copied from its rendered markup.
- **Attention**: `landing` (no storefront kind), `orphan` (a landing or content page in the sitemap that none
  of the pages read links to; products and categories are not judged, since this reads one level of
  listings), `unlisted` (linked, not in the sitemap), `redirect`, `error` (4xx/5xx or a soft 404, with who
  links to it), `home-copy` (an unknown or malformed address that answers 200 with the home:
  no template, and no other item for it), `not-read` (a block page, a bot challenge, no answer, robots.txt, a
  page whose server HTML holds no section or only one anonymous wrapper, or the platform's own page: `/checkout`, `/login`, `/account`
  are not requested). None of these is an empty page or a template. A route that redirects and is an orphan is
  one `redirect` item. The text output shows each type with its count and three examples; `--json` and
  `inventory.json` keep every item.
- **Bounds**: `--max-time <s>` (600), `--concurrency <n>` (2, at most 4), `--delay <ms>` between one worker's
  requests (500; robots.txt's crawl-delay when longer, up to 10 s), `--max-pages <n>` (200). A bound that
  stops it makes it `partial: {reason, left}`; never a complete inventory with fewer routes.

Exit 0 complete, 1 partial, 2 nothing read, the structure of most pages that answered not recognised, or bad
input (nothing is written then: an empty inventory is not "nothing to migrate").

`parity inventory --progress [--dir .parity] [--json]` reads `inventory.json` and the plan: per template, its
sections against the plan's rows (a row matches by `name`, `liveType`, `liveName` or `aliases` against the
section's id, component or block). `partial`, `done`, `as-is`, `upgrade` (or a measured `pass`) is migrated;
`skipped` and `vanished` are **left out**, listed beside with the row's reason and never counted as migrated,
so a decision cannot raise the number; a section with no row is pending and listed under `unplanned`. The
denominator is every section of the template. The store figure is the mean of the templates, **each template
once**; a figure by routes is not given (the routes of a kind are sampled, and the product template's
thousands of routes would make the store's number the product page's). Each template carries the newest
parity score of a plan page standing for it, or "not measured". A template no plan page stands for is
listed under `uncovered`: an open item. Plan rows naming no section the inventory saw are `stale`. No
inventory or no plan prints "not measured" and exits 2, never 0% or 100%.

A section whose app is `leave-out` is **left out** too (`status: "app left out"`, the app's reason), and only a
section the app ships itself: an app nested in a row other apps share leaves nothing out. Its score is read
without the findings that name the section (a critical one still counts), and the template says so in
`notCovered: [{section, app, why}]` and in the text (`does not cover: footer#main (app acme.footer@1.x: …)`).
`parity run` does the same: the left-out sections are accepted like an `as-is` row (out of the headline, in
`rawScore`), the report carries `notCovered` (additive) and the score line is followed by the same
`does not cover:` line.

## `parity inventory --kind` — what is on the page, not what it costs

`parity inventory --kind plp|pdp --cand <url> --prod <url> --page <path>[,<path>...]` reads the
HTML of each page (lean capture, the `probe` harness: fixed-depth scroll, both viewports by
default) and prints one compact block per page x viewport x side; `--json` prints the same as JSON.
With both sides it lists what differs **structurally**. It exists because a throwaway script that
counted `article` or `[class*=product-card]` saw 0 cards on a candidate whose card is a `div.card`
and scored a healthy page 7 (#483).

- **Cards are found by what they are**: a repeated block (largest sibling set) holding an image, a
  link to one product and some text, outside header/nav/footer/aside. Per card: key (a
  `data-product-id` / `data-sku` / `data-id`, else the href path), price, installment, badge, swatches,
  image. Other repeated groups (shelves, carousels) are counted in `otherGroups`, not as cards.
- **PLP also reads**: h1, breadcrumb, images above the first card (the campaign banner), SEO text,
  facet groups (name, option count), sort options, pagination mode (`pager`, `load-more`,
  `none-detected`; infinite scroll looks like the last).
- **`run`'s visual module defers to it on a different catalog (#482)**: a listing pair (any path
  except `/`) that shares under 10% of its product keys, with at least 4 cards a side, is not
  pixel-judged: the page is `failed` (could not tell, never a pass) and one low inconclusive
  `visual:catalog-differs:<page>` issue points here and at `parity section --box-tree`. Fewer than 4
  cards, or a mostly shared catalog, still compares. Product pages on different products are
  covered by the `paths-differ` caveat, not by this rule.
- **PDP reads**: h1, gallery images, price, installments, variant selectors (selects, radio groups,
  swatch groups), buy CTAs, shipping simulation, rating.
- **Only judged when the read can support it**: a card-count gap is `inconclusive` unless both
  sides read the whole grid (`--scroll full`, or a pager page) and the gap exceeds max(2, 10%); a
  localhost candidate renders its grid client-side, so it is never flagged without `--scroll full`.
  Variant groups are matched by role inferred from their option labels (size, color, voltage,
  other), never by the platform's class or name. A non-2xx or soft-404 page (not-found title/h1, or
  a noindex not-found template) is unreadable. Script/style/noscript text is ignored. `--scroll`
  is `probe`'s (`none`, `full`, `depth:<viewports>`; anything else exits 2 `bad_scroll`); reads run
  two at a time.
- **Judged**: card count; a feature on a share of cards that moved by more than a quarter (cand
  cards without installments); facet groups, sort options, banner, breadcrumb, h1, SEO text,
  shipping, variants, buy CTAs present on prod and absent on cand (severity `high`); pagination mode.
  **Not judged**: prices, product identity, option counts, which products a sort puts first.
  `--ordered` adds card order by key, for catalogs that are the same.
- `--page a,b,c` samples several pages: banners are per-category CMS content, one pair proves nothing.
- Exit 0 read and nothing differs, 1 differs, 2 could not read or compare. A side that did not
  answer, or that holds **no card** (PLP) or no title, price or buy button (PDP), is `inconclusive`,
  never clean. One side only reads (no diff). There is no `--golden`: HTML only, but a live prod read.

## `parity design` — a Figma file as the design source

Reads a `.fig` (Figma: File > Save local copy) with no Figma account or API, and judges a
candidate page against a frame. Full reference: [`design.md`](./design.md).

```
parity design import <file.fig> [--dir .parity] [--remote-publish]   # -> .parity/design/source.fig + index.json
parity design pages | tokens                                         # [--dir --file --remote --json]
parity design inspect <node>                  # resolved tree: the values Figma draws (local only)
parity design search <query> [--type TEXT|FRAME|SYMBOL|INSTANCE] [--under <node>]
parity design render <node> [--layer <name>] [--scale 2] [--out f.png]
parity design assets [--out dir] [--node <id>] [--only icons,images,fonts]   # exit 2 when nothing exported
parity design plan [--dir .parity] [--target <name>] [--path /route] [--force]   # migration-plan.json from the design (no live URL needed)
parity design changes [--dir .parity] [--prev old.fig] [--frame <node>...] [--json]   # what a newer import changed; exit 0 none / 1 changes / 2 nothing compared
parity plan add-component <Name> --page <path> [--design-node <file>#<node> --selector <css>]   # a section the design plan does not list
parity design diff --frame <node> --cand <url> [--selector css] [--viewport WxH] [--scale 2] [--out-dir d]
```

`diff` exits 0 `identical`, 1 `differs`, 2 `inconclusive` (capture failed, sizes differ beyond
2 device px, an empty image): never a pass for a comparison that did not happen. It is
edge-tolerant, so antialiasing differences between Figma's renderer and Chrome's do not count,
while a moved element, a wrong colour or a missing glyph do. Artifacts land in
`parity-output/design/<frame>/` (`design.png`, `cand.png`, `approve.png` heatmap, `result.json`).
`--remote` (or `PARITY_DESIGN_REMOTE=1`) with `--file <hosted id>` reads the hosted server
(`PARITY_FIGMA_MCP_URL`, `PARITY_FIGMA_MCP_TOKEN`, or `~/.parity-figma.env`).

## `parity milestones` — what ships first

`scope.milestones` in the intake (`[{id, name, pages, flows, target?}]`, additive) is the owner's
priority list. In standalone QA (no `migration.json`), `qa.json` `milestones` (same shape, written by
`parity qa milestone`) come first; with no plan they resolve against `qa.json`'s pages, so a page
kind stays `missing`. `pages` entries are paths (`/cart`) or page kinds (`home`, `plp`, `pdp`,
`cart`, `checkout`, resolved against `migration-plan.json`; a kind can match several pages).
Absent, the default is one milestone `purchase` ("Fluxo de compra"): kinds home, plp, pdp,
cart, checkout and flows `purchase-journey`, `checkout` (judged up to `select-payment`).
`parity milestones [--dir] [--json]` prints each milestone with `resolved` page paths and
`missing` entries (a kind with no plan page, e.g. a checkout the crawl cannot reach): kept and
listed, never dropped. The orchestrator records the result as `state.milestones` plus
`state.activeMilestone`, works the active milestone first, and closes it when
`parity readiness --milestone <id>` passes or the owner accepts. `intake gaps` lists
`milestones` as an item; the wizard shows the default pre-filled. Progress per milestone is
`measureMilestone` in `src/migrate/progress.ts` (component ruler over its pages + share of
its flows passing on the candidate).

A milestone may carry `target` (0–100, in the intake and in `state.milestones`): the visual score its
pages must reach **together**, with behaviour and SEO at 100 (see "A page's score" in `reports.md`). Without it nothing changes. With it, each milestone in
`--json` (and in the hub's `/api/milestones` and MCP `MILESTONES`) gains `attainment`:
`pages: [{path, score, said?, runId, atTarget}]` (`said`: the groups in words), `complete: {atTarget, total, measured, pct}` and
`done`. A page's score is its latest record (`src/migrate/page-score.ts`): the newest paired
run against the plan's prod that compared it on both sides on every viewport it measured,
scored by group with the run's own formula over that page's findings (a live critical holds its group at 79);
`score` is the average of the groups and decides nothing.
A `--pages` re-measure counts. **A page no run compared is `score: null` and not at target**,
never a pass for having no findings; a newest measurement that did not finish (no verdict,
inconclusive) is `null` too, an older run's number does not stand in. `attainment.together` is `{runId, atTarget, total}` for the newest run that compared EVERY page
(`runId: null` when none did): per-page readings can come from different rounds, and a shared
component may have regressed a page nobody re-measured. `done` is true only when
every page is at target, `together` is a run with every page at target, nothing in `missing` and the milestone is not empty. A `target` that
is not a number from 0 to 100 is reported as `targetInvalid: true` (never done). The
orchestrator and the go-live gate read `done` instead of judging the score themselves.

## `parity coverage` — what the score was measured over

The score says how close the candidate is on what was compared; `parity coverage [--dir .parity]
[--output <dir>] [--json]` says what was not (#770). Derived on every call, never stored, from
`migration-plan.json`, `site-index.json` and every run report whose prod host matches the plan's.
Reports are found under `<output>/runs/<id>/report.json` and anywhere under `<dir>/runs/` (the
orchestrator's per-round dirs: `.parity/runs/<round>/runs/<id>/`, one level deeper, or flat
`.parity/runs/<id>/`), each run id once; the output says how many came from where. A sweep / e2e
report measured one site, so it counts only when its `url` is the plan's prod, and only as one side
(`partial`, never `covered`). A report killed before its verdict still counts what it captured.

- **pages** — the plan's pages. A template page counts through any of its `samples`.
- **routes** — every path the `parity site index` crawl queued, literally (absent without an index).
- **components** — plan components, through the pages that list them.

Each entry is `covered` (one run captured it on both sides on every viewport that run measured),
`partial` (one side, some viewports, or a side whose page never answered) or `unseen`. Sides are
paired within a run, never across runs. The text output lists the plan pages not yet covered and the
site-index routes never compared: the next work queue. Exit 0 when the plan pages (or, with no plan,
the routes) are all covered, 1 otherwise, 2 when there is no inventory at all or no report of this
prod was read: "nothing compared", never 100%. The hub overview carries the counts as `coverage`, with the latest score beside them.

A `partial` row carries `gap`: `{side}` when the closest run captured one side only, `{viewports}`
when it lacked both sides on those viewports. The go-live readiness item `coverage` is built on this
(#810, [hub.md](hub.md)).

**`parity coverage waive <path> --reason <why> [--delegated] [--dir .parity]`** — an uncovered plan
page stops blocking go-live. Recorded like a delegated `as-is`: a `decision` event and a
`state.decisions` entry `{date, surface: "coverage", decision: "waive", page, why, delegated,
reversible: true, by}`. Waivers are read back from both, so an orchestrator rewriting
`migration.json` whole does not drop one. A waived page is counted in `pages.waived` (and no longer in
`partial`/`unseen`) and listed apart, never as covered; the command's own exit code still judges
coverage only. `--delegated` (or a `PARITY_AGENT` in the environment) marks an agent: refused unless
`migration.json` has `autonomy.decisions: "delegated"`, and recorded `delegated: true`. Exit 0
waived, 1 refused (no reason, not a plan page, no grant).

## `parity intake` — the answers up front

`.parity/intake.json` (in the target repo, beside `migration.json`) holds what `discovery`
would otherwise ask in chat: site, source, target, scope, budget, autonomy, test accounts.
A UI wizard or `parity migrate new` writes it; discovery reads it first and asks only
what is missing (`skills/migration-orchestrator/phases/discovery.md`, "Read the intake first").

Only `site.prodUrl` is required (unless `source.design` is set, see below), and nothing has a default: an absent field means "not
answered". `autonomy.confirmedBy` (`{who, at}`, written by the UI or launcher once a
person confirmed the contract summary) replaces the contract message; without it
discovery sends the message with the answered lines shown as settled. The source gate is
never replaced: no `source.repo`/`source.dir`/`source.codeAccess` still asks that one line.

```
parity intake validate <file> [--json]   # exit 1 + path: message lines when invalid
parity intake schema                     # JSON Schema (draft 2020-12) for a wizard to render
parity intake targets                    # [{id, label, platformLogin}] - the registered targets
parity intake gaps <file>                # {confirmed, answered, defaulted, ask, notApplicable, sendContract}
parity intake detect --url <prodUrl> [--dir <checkout>] [--target <id>] [--json]
```

`targets` collapses aliases (`faststore` is `faststore-v4`); `platformLogin: true` means the
target keeps the commerce platform's own login/checkout, so a prod login that stays
`platform` is expected there.

`kind` is the migration type and the wizard branches on it: `framework` (deco Fresh to deco
TanStack, with code), `storefront-replatform` (a hosted storefront such as VTEX IO Store
Framework to FastStore or deco TanStack, often with no code access), `commerce-backend-swap`
(keep the storefront, swap the commerce platform; `target.commerce` is never defaulted) and
`new-site`, plus `framework-upgrade`: a deco TanStack site moves to a newer `@decocms/blocks` major in
place (`source.framework: {name: "deco-tanstack", from: 7, to: 8}`). Only that kind carries
`upgrade: {vtexInvoke: "keep"|"v8", content: "hosted"|"bundled"}`; `gaps` lists `upgrade-vtex-invoke` and
`upgrade-content` for it alone (never for another kind), and a confirmed contract defaults them to `v8` /
`hosted`. `source.codeAccess` is `repo` (give `source.repo`) or `none`: with `none` discovery
does not look for a repo and uses the live-capture path (`parity capture`); a repo next to
`none` is invalid.

`source.design` (`{file, frames?, mode?, remote?}`) makes a Figma file the source. It answers `source`
(there is no repo to ask for), and makes `site.prodUrl` optional: a new site from a design has no
legacy site, so with `mode: "new-site"` `gaps` lists `prod-url` under `notApplicable` instead of asking
(`mode: "redesign"` still has one, and still asks for it). With no mode stated, `gaps` asks
`design-mode` (never defaulted, even on a confirmed contract: it decides whether there is a prod) and
keeps `prod-url` open until the mode is `new-site`. `file` is the absolute path of the staged `.fig`; `parity migrate
new` copies it to `<target>/.parity/design/source.fig` and runs `parity design import` in process, and the
intake it writes points at that copy. With no `prodUrl` the slug comes from `site.brand` (or `--name`).
The migration then reads the design through the `figma` source ([`design.md`](./design.md)).

`detect` researches the live site with GETs only (home, `/login`, `/account`, `/checkout`,
`sitemap.xml`) and reports, each with its evidence under `evidence.<field>`: `platform`
(`vtex-io | deco-fresh | deco-tanstack | faststore | wake | shopify | unknown`), `commerce`,
`vtexAccount` / `decoSite` when a public asset host or header shows them, `login` (the same
`classifyLoginMode` as `login-flow`, fed with what a static fetch sees) and `checkout`
(`platform | unknown | none`: only a platform signal says platform), the sitemap (size of the
first sitemap, child count, page kinds), and `suggestedKind`, source playbook and target
(`alternativeTargets` for a VTEX IO site). A VTEX IO site also gets `faststore`: which FastStore
target to take and why (`recommendFastStoreTarget`, `src/intake/recommend.ts`). Access to the store's
VTEX configuration decides it: `faststore-v4` renders from the client's account, `faststore-deco-file`
with nothing but the live site, so with that access not stated, or denied, it is `faststore-deco-file`.
`other` is the one not recommended, with what choosing it takes. The hub's `GET /api/intake/detect`
takes what the person said as `repo=yes|none` and `config=yes|none`. `unknown` means the signals do not say. A login that
mounts client-side reads `unknown`, not `site-code`, and a VTEX backend with no storefront
marker is not called VTEX IO. A page cannot show the `@decocms/blocks` major, so a site on
`deco-tanstack` gets `commerce-backend-swap` and no target unless `--dir` (a checkout, read by
`detectDecoTanstackMajor`) supplies it: major < 8 with the `tanstack-deco` target is `framework-upgrade`
(7 to 8); major 8 with that target has nothing to upgrade (the note says so); with another `--target`
it is a normal port (`storefront-replatform`) from the `deco-tanstack` source, any major.

The `deco-tanstack` source (`src/migrate/sources/deco-tanstack.ts`) matches a `package.json` depending on
`@decocms/blocks`, `@decocms/tanstack` or `@decocms/start` (the resolved `node_modules` version beats the
range). Inventory differs by major: v7 reads `.deco/blocks`, `src/sections` and the generated `*.gen.ts`;
v8 reads `.deco/index.ts`, `.deco/blocks`, `src/server/*.functions.ts` and `src/sections`.
`candidateMajor(targetDir)` reads `.deco/schema.gen.json` `blocksMajor` first, then `package.json`. The
`tanstack-deco` target declares `frameworkMajor: 8` and pins the v8 packages in `DECO_V8_VERSIONS`
(`src/migrate/targets/index.ts`).

For a hub that mounts the wizard backend, `src/server/intake-routes.ts` exposes the same
over `GET /api/intake/{schema,targets,detect?url=}` and `POST /api/intake/validate`
(transport-agnostic `intakeApi`; the hub supplies auth).

Brand autocomplete is not implemented here: `src/intake/site-directory.ts` types two providers
for the hub to implement. `fleet`: deco's control plane `SITE_LIST` / `SITE_FLEET_LIST`, queried
with the operator's login. `web`: for a brand outside the fleet, a web lookup of the domain
(needs a search key, so it is the hub's). A typed URL or hostname needs no lookup
(`domainFromInput`), and `searchSites` merges the providers, fleet first, one entry per host.

### Starting a migration from an intake

```
parity migrate new --intake <file> [--root ~/migrations] [--name <slug>] [--plugin-dir <dir>] [--confirm-as <who>] [--dry-run]
```

Creates `<root>/<slug>/{source,target}` (slug: `--name`, else the brand, else the prod host),
clones `source.repo` into `source/` and makes it read-only (`remote set-url --push origin no_push`,
as on the migration machine), clones `target.repo` into `target/` (no target repo yet: an empty
git tree, and `repo-setup` creates the remote), writes `target/.parity/intake.json` (with
`source.dir` / `target.dir` filled in), and starts the tmux session `migration-<slug>` in
`target/` running `claude --model opus --permission-mode auto --add-dir <root>/<slug> --add-dir <plugin dir>`.
Once the pane shows a verified idle prompt (same rule as `parity task add`'s wake: never typed
into a dialog or a busy screen) it types `/parity:migrate`; if the pane never goes idle the
session stays up and the command says why, so you can type it yourself.

It refuses when `<root>/<slug>` or the tmux session exists. `--dry-run` prints the plan and
changes nothing. `--confirm-as <who>` stamps `autonomy.confirmedBy` (`who` and now): pass it
only when a person has confirmed the contract summary; without it discovery still sends the
contract message. The hub calls `launchMigration()` from `src/intake/launch.ts` directly; it is
a privileged action (it clones, writes and starts a process), so the hub must gate it.

## `parity vitals --memory`

Also reads browser memory per page and viewport, on each side, into `report.json` as the capture's `memory`
(`src/engine/memory.ts`, #1069). Off by default: each page then loads at least 5 more times.

- Each reading is a fresh browser context. The page loads and settles; the Chrome DevTools Protocol forces a garbage
  collection (`HeapProfiler.collectGarbage`), then reads the JS heap (`Runtime.getHeapUsage`), DOM nodes and event
  listeners (`Memory.getDOMCounters`): `settled`.
- Then it leaves and comes back in the same document: a click on a real same-site link (to another measured page when
  one is linked), then `history.back()`. One warm-up cycle, then 3 cycles, then a second reading: `growth`. A real leak
  grows here. A page whose links load a new document, or with no link to leave by, has `growth: null` and says so in
  `reason`: never a zero.
- `readings`: at least 5, or `--runs` when higher. Each metric is a median and a spread (max − min). With fewer than
  2 readings (a page that failed to load, or loaded once), `settled` and `growth` are null and `reason` says why: it
  is inconclusive, never a zero.
- Comparing two readings: a difference counts only when the bands (median ± spread) do not overlap, i.e. beyond the
  two spreads added, and beyond a floor (256 KB of heap, 50 nodes, 5 listeners; provisional, `MEMORY_FLOOR`). Inside
  that, it is no change. Beyond the larger spread alone is not enough: two loads of one noisy page, three readings
  each, land in disjoint ranges about one time in ten; five readings and the overlap rule bring it under one in a
  thousand.
- Ignored with `--psi`: PageSpeed Insights reports no memory.
- Not measured: the server's (worker's) memory. Nothing in parity or in the targets' local tooling reads it; see
  the optimize run's section of docs/hub.md.

## `parity vitals --psi`

Reads the public PageSpeed Insights API (`runPagespeed`) instead of running Lighthouse
locally, because local Lighthouse can read 96-98 where PSI reads 76-90 on the same page.
Set `PARITY_PSI_KEY` for a higher quota (the key is sent as a query parameter and never
printed; without it the keyless quota applies). `--viewports` selects the PSI strategy
(`mobile`, `desktop`), `--runs N` takes the per-metric median of N PSI runs.

- Lab metrics land in the existing vitals shape: LCP, CLS, FCP, TTFB, TBT, plus `si`
  (Speed Index), with `source: "psi"`. CrUX field data, when PSI has it for the URL, is
  attached as `field` (`lcp`, `cls`, `fcp`, `ttfb`, `inp`, `category`).
- Both URLs must be public. A `localhost` `--prod` or `--cand` is refused (exit 2): PSI
  fetches from Google's servers and cannot reach it.
- Each PSI attempt times out after 90 s (one retry, then the side is unread). 429 and 5xx
  answers are retried with exponential backoff (longer without a key), honouring
  `Retry-After` up to 120 s. A deterministic Lighthouse failure (`FAILED_DOCUMENT_REQUEST`,
  `DNS_FAILURE`, ...) is not retried and PSI's message lands in the issue. A side whose page
  redirected to another site (prod, a login, a consent wall) is unread too. A page PSI cannot
  read on either side is withheld as `inconclusive` per `path::viewport`, never counted as a
  pass; if no page was read at all the command exits 2 and writes no report.
- Each requested viewport is judged: `web-vitals-mobile` and/or `web-vitals-desktop`.
  `--runs` must be an integer >= 1; an even N takes the lower median.
- Cache coverage and the agentic-navigation check need a browser and are skipped.

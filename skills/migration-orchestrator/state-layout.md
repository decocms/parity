<!-- generated from packages/parity/src/migrate/state-layout.ts by `bun run sync-state-layout`; do not edit -->
# One home per datum

Every piece of migration data has ONE place it is written and ONE command that reads it. Read it with the
command, never by opening the JSON, and never paste its value into a prompt: a pasted value is a frozen
copy. Dispatch passes the command (`parity state get <key> --json`), the agent runs it. A key that is not
in this table is refused by the write guard; `parity doctor` lists strays.

Write migration.json ONLY with `parity state set <key> --json '<value>'` (or `--file -`), or
`parity state merge --json '{"phase":"fix","round":2}'` for scalars and objects (one write; it refuses a
list), and `parity state append queue|decisions --json '<items>'` for lists (older entries stay). It
accepts a registered key only, is atomic and logs `state-set`. Never `jq … > tmp && mv`, `python3 json.dump` or
`sed -i` on the file: those bypass the guard, and a key that still slips in is reported afterwards as a
`state-stray-key` event.

Cost: `migration.json` is ~200 KB and `events.jsonl` grows past a megabyte on a real run. Read ONE key
(`parity state get <key>`) and filter events (`--type`, `--since`, `--limit`); a `⚠ grows` entry is never
read whole — not with `cat`, not with the Read tool.

## `.parity/migration.json` keys

| data | read it with | written by | never copy it into |
| --- | --- | --- | --- |
| `phase` | `parity state get phase --json` | orchestrator (every phase change also emits `phase-change`) |  |
| `round` | `parity state get round --json` | orchestrator, triage→fix→parity loop; summaries live in rounds/ | round0/round3/… keys — per-round summaries are rounds/<n>.md only |
| `stage` | `parity state get stage --json` | orchestrator; seeded from the intake's scope.stage |  |
| `currentPage` | `parity state get currentPage --json` | orchestrator, or `parity loop run`; ONE path, the page being closed |  |
| `source` | `parity state get source --json` | discovery (scout); source.snapshot is written once and never overwritten; reconciledTo advances |  |
| `target` | `parity state get target --json` | discovery / repo-setup / workflows |  |
| `platform` | `parity state get platform --json` | discovery; the target name as typed (read by `parity run` for login-flow); also target.name |  |
| `conventions` | `parity state get conventions --json` | scout find-conventions; conventions.packageManager by repo-setup |  |
| `cms` | `parity state get cms --json` | content phase |  |
| `catalog` | `parity state get catalog --json` | catalog phase (`catalog.job.pid` is read by the autonomy loop) |  |
| `autonomy` | `parity state get autonomy --json` | discovery, ONLY from the user's reply to the run contract |  |
| `framework` | `parity state get framework --json` | framework-upgrade phase |  |
| `siteProfile` | `parity state get siteProfile --json` | discovery, once; read by `parity run`, `sweep`, `benchmark` and the plan capture |  |
| `kind` | `parity state get kind --json` | discovery, from the intake or the fingerprint |  |
| `intake` | `parity state get intake --json` | discovery: a POINTER {path, confirmedBy} to .parity/intake.json | the intake's content — it lives in .parity/intake.json only |
| `provenance` | `parity state get provenance --json` | discovery; where each contract answer came from |  |
| `accounts` | `parity state get accounts --json` | discovery, from the intake |  |
| `pagePairs` | `parity state get pagePairs --json` | catalog phase; prod→cand path pairs |  |
| `decisions` | `parity state get decisions --json` | `parity coverage waive` (coverage waivers), /parity:decide and the orchestrator (owner decisions) |  |
| `coverage` | `parity state get coverage --json` | the owner or orchestrator; {minRoutes} |  |
| `board` | `parity state get board --json` | discovery |  |
| `scope` | `parity state get scope --json` | orchestrator; parallel-owner file globs {include, exclude} for `reviewer`, NOT the route scope | the route allow-list — that is routes.json only |
| `milestones` | `parity milestones --json` | orchestrator, from `parity milestones --json` | intake.json scope.milestones is the seed only; read the resolved list with the command |
| `activeMilestone` | `parity state get activeMilestone --json` | orchestrator, or `parity loop run`; changes emit `milestone-change` |  |
| `perf` | `parity state get perf --json` | parity phase, once |  |
| `budget` | `parity budget --json` | orchestrator; `fixRounds` is raised on the owner's request |  |
| `agentTools` | `parity state get agentTools --json` | the owner; `true` gives every second porter and fixer the typed tools (src/hub/agent-tools.ts), to compare the two groups in `parity tools`. Absent = off |  |
| `gates` | `parity state get gates --json` | orchestrator, per-PR gate outcomes (code also reads keys that start with `gates`) |  |
| `stack` | `parity state get stack --json` | orchestrator, stack mode only |  |
| `queue` | `parity queue show` | orchestrator (triage/fix); PR links and PR-derived status are in queue-sync.json | pr/prState/mergedAt on the card — queue-sync.json owns them |
| `qa` | `parity state get qa --json` | discovery; {fixMode} |  |
| `parity` | `parity readiness --json` | parity phase; {lastScore, target, reportPath} |  |
| `pagesClosed` | `parity state get pagesClosed --json` | orchestrator; read by `plan reconcile` and the hub as evidence |  |
| `golden` | `parity state get golden --json` | `parity golden replace`: a POINTER + metadata of the ONE current prod recording, .parity/golden/ | a goldenXxx / golden-<x> key or dir — a new recording REPLACES the old one, the old files are not kept |
| `chat` | `parity state get chat --json` | `parity hub` only (src/hub/chat-bot.ts `writeChatConfig`); {thread: {main, id}, mention: [handles], allow: [handles]}: the deco.chat thread of this migration, the people the bot mentions, and who may resume the run from the chat |  |
| `siteIndex` | `parity site index status` | discovery; {pid, log, startedAt} of the background crawl |  |
| `gates…` (any key starting so) | `parity state get <key> --json` | orchestrator, per-PR gate outcomes: `gates` or `gates<…>`; every key starting with `gates` is read by `parity route` and the hub | |

## Files and directories under `.parity/`

| data | read it with | written by | never copy it into |
| --- | --- | --- | --- |
| `migration.json` | `parity state get <key> --json` | `parity state set|merge` (the one writer for agents) and `parity coverage waive` |  |
| `golden/` | `parity state get golden --json` | `parity golden replace` (a `parity run --record` of prod, moved in; ~300 MB, never committed) | golden-<x>/, golden-<x>-v2/ … — one dir; a new recording replaces it and leaves a `golden-replaced` event |
| `migration-plan.json` | `parity plan status --json` | `parity plan *`, `capture`, `design`; the only committed artifact | migration-plan.local.json, a `plan` key in migration.json — merge with `parity plan merge` |
| `plan-redo-reading.json` | — (not read by agents) | `parity plan redo` (src/migrate/plan-redo.ts): the declared sections its last preview read from the recording, kept for the apply and read again whenever the recording, the plan's pages, the capture or the route list changed |  |
| `intake.json` | `parity state get intake.json --json` | `parity migrate new` / the intake wizard | the `intake` key of migration.json, which is a pointer only |
| `qa.json` | `parity qa show --json` | `parity qa init`, `parity qa attest` and `parity qa milestone`: the contract of a standalone QA (a dir with no migration.json) | intake.json — a QA contract is never an intake block, so discovery cannot read it as a migration |
| `readiness.json` | `parity readiness --dir <dir> --json` | `parity qa run`: a snapshot of the readiness it ended on, plus which steps ran (`parity readiness` re-judges from the runs, never from this file) | the readiness reading itself: nothing decides from this file, it is a record of one `qa run` |
| `routes.json` | `parity routes show --json` | `parity routes set` (logs `routes-changed`) | migration.json scopePages / scope-style route lists |
| `capabilities.json` | `parity capabilities --json` | `parity capabilities set|enable|disable` (logs `capabilities-changed`) | a capabilities key in migration.json |
| `events.jsonl` ⚠ grows | `parity state get events.jsonl --type <type> --since 6h --limit 50 --json` | `parity event`, the hooks |  |
| `steps/` ⚠ grows | — (not read by agents) | the process that runs a dispatch over the Agent SDK (`openSteps`, src/steps/ledger.ts): <dispatchId>.jsonl, every step of one dispatch, redacted; read by the hub through `readSteps` / `readStep`, never committed | events.jsonl — it keeps the milestones of the run, not the steps of an agent |
| `step-progress/` | — (not read by agents) | the hub's setup steps and the `parity` commands they start (src/step-progress.ts): <step>.json, what a running step does now, overwritten in place and removed when it ends | events.jsonl — it has each step's start and end, never its progress |
| `measure-cache/` | — (not read by agents) | `heatmap`, `html` (src/engine/measure-cache.ts): a measurement asked again, kept by the recording's identity, the preview's commit or a short-lived live read, and parity's build; bounded, rebuilt on a miss, safe to delete | golden/ — the cache only keeps what was derived from it, and a new recording never reads an old entry |
| `questions.jsonl` | `parity question list --json` | `parity question add|answer` |  |
| `feedback.jsonl` ⚠ grows | `parity feedback list --json` | `parity feedback record` |  |
| `feedback-filed.json` | `parity feedback list --json` | `parity feedback file` |  |
| `feedback-drafts.md` | — (not read by agents) | `parity feedback file` (drafts only) |  |
| `lessons.json` | `parity lesson list --json` | `parity lesson` |  |
| `llm-usage.jsonl` ⚠ grows | `parity usage --json` | the llm layer |  |
| `skill-gaps.jsonl` ⚠ grows | `parity knowledge gaps --json` | `parity knowledge gap` |  |
| `notify.json` | — (not read by agents) | the owner |  |
| `notify.log` ⚠ grows | — (not read by agents) | `parity watch` notifier |  |
| `workers.json` | `parity workers status` | `parity workers up|down` |  |
| `watch.json` | `parity watch status` | `parity watch` |  |
| `watch-restart.lock` | — (not read by agents) | `parity watch` |  |
| `frozen` | — (not read by agents) | the owner (a manual flag file `parity watch` honours) |  |
| `paused.json` | `parity loop state --json` | the on-limit hook |  |
| `loop.json` | `parity loop state --json` | the autonomy-loop Stop hook — never edit |  |
| `run-loop.lock` | — (not read by agents) | `parity loop run --run` (src/hub/run-loop.ts): the run's lease, held while that process lives |  |
| `porting.lock` | — (not read by agents) | the hub's porting loop (src/hub/porting.ts): its lease, held while that process lives |  |
| `pane.json` | — (not read by agents) | the autonomy-loop hook |  |
| `drift-now.lock` | — (not read by agents) | the hub's reading of the source's changes asked by hand (src/hub/drift-now.ts): held while it reads |  |
| `golden-again.lock` | — (not read by agents) | production recorded again as asked in the hub (src/hub/golden-again.ts): held while it records |  |
| `context-restart.lock` | — (not read by agents) | the context-restart hook |  |
| `resume.log` ⚠ grows | — (not read by agents) | the resume spawner |  |
| `inbox.jsonl` ⚠ grows | — (not read by agents) | `parity task` / the hub inbox |  |
| `inbox.cursor` | — (not read by agents) | the inbox hook |  |
| `pr-state.json` | — (not read by agents) | the queue hooks |  |
| `queue-sync.json` | `parity queue show` | `parity queue sync` and the queue hook (overlay for queue[]) | the card status/PR fields of migration.json queue[] |
| `queue-sync.lock` | — (not read by agents) | the queue hooks |  |
| `queue-sync.write.lock` | — (not read by agents) | the queue hooks |  |
| `gate-baseline.json` | `parity gate --json` | `parity gate --update-baseline` |  |
| `site-index.json` | `parity site index status` | `parity site index` |  |
| `inventory.json` | `parity inventory --progress --json` | `parity inventory --prod` (the hub's `inventory` step): routes, templates, sections, apps |  |
| `site-index.lock` | — (not read by agents) | `parity site index` |  |
| `report-brand.json` | — (not read by agents) | `parity report` (cache) |  |
| `cms-sweep-plan.json` | `parity plan audit --json` | unknown writer; read by `parity plan audit` |  |
| `source-project.json` | `parity plan audit --json` | `parity plan audit`, `design` |  |
| `content-open.json` | `parity state get content-open.json --json` | the hub's content step on a live-only run into decofiles (src/hub/content-decofiles.ts): what the live site showed that the run cannot know or did not place, each with the page and block it was seen at |  |
| `page-index.json` | `parity plan audit --json` | `parity plan audit` |  |
| `audit-run.json` | `parity plan audit --json` | `parity plan audit` |  |
| `framework-upgrade-report.md` | — (not read by agents) | framework-upgrade phase (agent prose report) |  |
| `pages.txt` | — (not read by agents) | parity-validation skill; passed to `--pages-file` |  |
| `rounds/` | `parity state get events.jsonl --type round-summary --limit 5 --json` | orchestrator; <n>.md one summary per round (also emitted as `round-summary` events) | round0/round3/… keys of migration.json |
| `rounds/handover.md` | `parity state get rounds/handover.md` | orchestrator, when a context restart is requested; what the next context resumes from |  |
| `qa/` | — (not read by agents) | triager, hunter, orchestrator hand-off artifacts (triage-*.json, pages-*.json, sweep-r*.json, evidence): read only the path a report hands back |  |
| `hunt/` | — (not read by agents) | hunter agent hand-off artifacts (known.json, coverage.json, round-*.json, evidence): read only the path a report hands back |  |
| `cards/` ⚠ grows | `parity card ls` | `parity card` |  |
| `card-packs/` ⚠ grows | — (not read by agents) | the page loop (src/hub/card-pack.ts): <card>/, the diff, pages and measurements a card's next agent starts from; dropped when the card is done. Read only the path a brief hands you | cards/ — it keeps a card's thread |
| `runs/` | `parity summary --json` | `parity run --output .parity/runs` |  |
| `briefs/` | — (not read by agents) | `briefer`: <section>.md, one brief per section; `porter`/`fixer` read only the path their dispatch hands them |  |
| `migrate/` | — (not read by agents) | `parity capture --out <target>/.parity/migrate`: <host>/ capture output; bring its plan in with `parity plan merge`, then read it with `parity plan status --json` |  |
| `spill/` ⚠ grows | — (not read by agents) | the output-spill hook |  |
| `jobs/` ⚠ grows | — (not read by agents) | runner (<name>.log/.pid) and the cockpit; background jobs — pid and log files live here, never loose in .parity/ |  |
| `tasks/` ⚠ grows | — (not read by agents) | the cockpit task launcher |  |
| `worktrees/` | — (not read by agents) | fixer/porter `git worktree add`; reaped by `parity capacity` |  |
| `design/` | `parity design pages` | `parity design` |  |
| `catalog/` | — (not read by agents) | `parity catalog` |  |
| `hub-shots/` | — (not read by agents) | `parity hub` |  |
| `readings/` | — (not read by agents) | `parity hub` (Medir agora): runs an admin asked for by hand; a reading, never the round's, so no score reader looks here |  |
| `blocks-ref/` | — (not read by agents) | framework-upgrade phase (shallow clone) |  |
| `attic/` | — (not read by agents) | the owner moves leftovers here; the doctor ignores it |  |

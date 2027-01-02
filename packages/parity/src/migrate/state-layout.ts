/**
 * Where every piece of a migration's data lives, and how it is read. The ONE registry: the
 * `parity doctor` check, `parity state get`, the plugin's write guard (`hooks/state-layout-guard.mjs`,
 * which reads the generated `hooks/lib/state-layout.json`) and the orchestrator's "one home per
 * datum" table (`skills/migration-orchestrator/state-layout.md`) are all rendered from this file.
 *
 * Why it exists: `migration.json` is free-form and nothing refused a new key, so agents grew copies
 * no code reads (`scopePages` beside `routes.json`, an `intake` copy beside `intake.json`,
 * `round0..N` beside `rounds/`), and some drifted from the real source. An agent that reads the copy
 * decides on wrong data. The fix is one home per datum AND one reader per datum: `read` is always a
 * `parity` command, never a path, so every agent reads the same data the same way.
 *
 * Built from the code and the skills, not from taste: every `key` below is read or written by a
 * file named in its `owner`/`note`, or documented in `skills/migration-orchestrator/SKILL.md`
 * ("State schema"). A key an agent invents is NOT added here — it is flagged by the doctor and
 * denied by the hook, with the place the datum belongs when there is one (`MISPLACED`).
 *
 * Adding a key is a deliberate act: add it here (owner, reader), then `bun run sync-state-layout`.
 */

export interface LayoutItem {
  /** A top-level `migration.json` key, or an entry directly under `.parity/` (dirs end in `/`). */
  name: string;
  kind: "key" | "file" | "dir";
  /** Who writes it: the command or phase that is the only sanctioned writer. */
  owner: string;
  /**
   * How an agent READS it: a `parity` command. `null` only with `internal`: a lock, a cursor or a
   * log that a hook or daemon owns and no agent should read.
   */
  read: string | null;
  internal?: true;
  /**
   * Only ever grows (an event log, a usage ledger, job logs): reading it whole costs tens of
   * thousands of tokens for one field. Read it through the command with a filter or a limit.
   */
  neverReadWhole?: true;
  /** Where the same data must NOT be copied (this item is its single home). */
  noDuplicate?: string;
  /** Sub-keys a pointer-style key may carry; anything else is a copy of the real file. */
  pointerOnly?: string[];
}

const STATE_GET = (k: string) => `parity state get ${k} --json`;

// ---------------------------------------------------------------------------------------------
// migration.json — top-level keys
// ---------------------------------------------------------------------------------------------

const key = (
  name: string,
  owner: string,
  read: string = STATE_GET(name),
  extra: Partial<LayoutItem> = {},
): LayoutItem => ({ name, kind: "key", owner, read, ...extra });

/**
 * Keys that are registered by PATTERN, not by name. The code reads every top-level key that starts
 * with `gates` (route.ts findGate, hub/card.ts, hub/loop.ts, previews.ts), and real migrations carry
 * per-PR ones, so denying them would break a reader the code itself ships; the registry lists the
 * family instead of a single name.
 */
const KEY_PATTERNS: readonly { pattern: string; owner: string }[] = [
  { pattern: "^gates", owner: "orchestrator, per-PR gate outcomes: `gates` or `gates<…>`; every key starting with `gates` is read by `parity route` and the hub" },
];
export const isRegisteredKey = (name: string): boolean =>
  STATE_KEY_NAMES.includes(name) || KEY_PATTERNS.some((p) => new RegExp(p.pattern).test(name));

export const STATE_KEYS: readonly LayoutItem[] = [
  key("phase", "orchestrator (every phase change also emits `phase-change`)"),
  key("round", "orchestrator, triage→fix→parity loop; summaries live in rounds/", STATE_GET("round"), {
    noDuplicate: "round0/round3/… keys — per-round summaries are rounds/<n>.md only",
  }),
  key("stage", "orchestrator; seeded from the intake's scope.stage"),
  key("currentPage", "orchestrator, or `parity loop run`; ONE path, the page being closed"),
  key("source", "discovery (scout); source.snapshot is written once and never overwritten; reconciledTo advances"),
  key("target", "discovery / repo-setup / workflows"),
  key("platform", "discovery; the target name as typed (read by `parity run` for login-flow); also target.name"),
  key("conventions", "scout find-conventions; conventions.packageManager by repo-setup"),
  key("cms", "content phase"),
  key("catalog", "catalog phase (`catalog.job.pid` is read by the autonomy loop)"),
  key("autonomy", "discovery, ONLY from the user's reply to the run contract"),
  key("framework", "framework-upgrade phase"),
  key("siteProfile", "discovery, once; read by `parity run`, `sweep`, `benchmark` and the plan capture"),
  key("kind", "discovery, from the intake or the fingerprint"),
  key("intake", "discovery: a POINTER {path, confirmedBy} to .parity/intake.json", STATE_GET("intake"), {
    noDuplicate: "the intake's content — it lives in .parity/intake.json only",
    pointerOnly: ["path", "confirmedBy"],
  }),
  key("provenance", "discovery; where each contract answer came from"),
  key("accounts", "discovery, from the intake"),
  key("pagePairs", "catalog phase; prod→cand path pairs"),
  key("decisions", "`parity coverage waive` (coverage waivers), /parity:decide and the orchestrator (owner decisions)"),
  key("coverage", "the owner or orchestrator; {minRoutes}"),
  key("board", "discovery"),
  key("scope", "orchestrator; parallel-owner file globs {include, exclude} for `reviewer`, NOT the route scope", STATE_GET("scope"), {
    noDuplicate: "the route allow-list — that is routes.json only",
  }),
  key("milestones", "orchestrator, from `parity milestones --json`", "parity milestones --json", {
    noDuplicate: "intake.json scope.milestones is the seed only; read the resolved list with the command",
  }),
  key("activeMilestone", "orchestrator, or `parity loop run`; changes emit `milestone-change`"),
  key("perf", "parity phase, once"),
  key("budget", "orchestrator; `fixRounds` is raised on the owner's request", "parity budget --json"),
  key("agentTools", "the owner; `true` gives every second porter and fixer the typed tools (src/hub/agent-tools.ts), to compare the two groups in `parity tools`. Absent = off"),
  key("gates", "orchestrator, per-PR gate outcomes (code also reads keys that start with `gates`)"),
  key("stack", "orchestrator, stack mode only"),
  key("queue", "orchestrator (triage/fix); PR links and PR-derived status are in queue-sync.json", "parity queue show", {
    noDuplicate: "pr/prState/mergedAt on the card — queue-sync.json owns them",
  }),
  key("qa", "discovery; {fixMode}"),
  key("parity", "parity phase; {lastScore, target, reportPath}", "parity readiness --json"),
  key("pagesClosed", "orchestrator; read by `plan reconcile` and the hub as evidence"),
  key("golden", "`parity golden replace`: a POINTER + metadata of the ONE current prod recording, .parity/golden/", STATE_GET("golden"), {
    noDuplicate: "a goldenXxx / golden-<x> key or dir — a new recording REPLACES the old one, the old files are not kept",
    pointerOnly: ["path", "recordedAt", "prodUrl", "candUrl", "score", "pages", "ab", "replacedAt"],
  }),
  key("chat", "`parity hub` only (src/hub/chat-bot.ts `writeChatConfig`); {thread: {main, id}, mention: [handles], allow: [handles]}: the deco.chat thread of this migration, the people the bot mentions, and who may resume the run from the chat", STATE_GET("chat"), {
    pointerOnly: ["thread", "mention", "allow"],
  }),
  key("siteIndex", "discovery; {pid, log, startedAt} of the background crawl", "parity site index status"),
];

// ---------------------------------------------------------------------------------------------
// .parity/ — files and directories
// ---------------------------------------------------------------------------------------------

const file = (
  name: string,
  owner: string,
  read: string | null,
  extra: Partial<LayoutItem> = {},
): LayoutItem => ({ name, kind: name.endsWith("/") ? "dir" : "file", owner, read, ...extra });
const internal = (name: string, owner: string, extra: Partial<LayoutItem> = {}): LayoutItem =>
  file(name, owner, null, { internal: true, ...extra });

export const PARITY_ENTRIES: readonly LayoutItem[] = [
  file("migration.json", "`parity state set|merge` (the one writer for agents) and `parity coverage waive`", "parity state get <key> --json"),
  file("golden/", "`parity golden replace` (a `parity run --record` of prod, moved in; ~300 MB, never committed)", "parity state get golden --json", {
    noDuplicate: "golden-<x>/, golden-<x>-v2/ … — one dir; a new recording replaces it and leaves a `golden-replaced` event",
  }),
  file("migration-plan.json", "`parity plan *`, `capture`, `design`; the only committed artifact", "parity plan status --json", {
    noDuplicate: "migration-plan.local.json, a `plan` key in migration.json — merge with `parity plan merge`",
  }),
  internal("plan-redo-reading.json", "`parity plan redo` (src/migrate/plan-redo.ts): the declared sections its last preview read from the recording, kept for the apply and read again whenever the recording, the plan's pages, the capture or the route list changed"),
  file("intake.json", "`parity migrate new` / the intake wizard", "parity state get intake.json --json", {
    noDuplicate: "the `intake` key of migration.json, which is a pointer only",
  }),
  file("qa.json", "`parity qa init`, `parity qa attest` and `parity qa milestone`: the contract of a standalone QA (a dir with no migration.json)", "parity qa show --json", {
    noDuplicate: "intake.json — a QA contract is never an intake block, so discovery cannot read it as a migration",
  }),
  file("readiness.json", "`parity qa run`: a snapshot of the readiness it ended on, plus which steps ran (`parity readiness` re-judges from the runs, never from this file)", "parity readiness --dir <dir> --json", {
    noDuplicate: "the readiness reading itself: nothing decides from this file, it is a record of one `qa run`",
  }),
  file("routes.json", "`parity routes set` (logs `routes-changed`)", "parity routes show --json", {
    noDuplicate: "migration.json scopePages / scope-style route lists",
  }),
  file("capabilities.json", "`parity capabilities set|enable|disable` (logs `capabilities-changed`)", "parity capabilities --json", {
    noDuplicate: "a capabilities key in migration.json",
  }),
  file("events.jsonl", "`parity event`, the hooks", "parity state get events.jsonl --type <type> --since 6h --limit 50 --json", { neverReadWhole: true }),
  internal("steps/", "the process that runs a dispatch over the Agent SDK (`openSteps`, src/steps/ledger.ts): <dispatchId>.jsonl, every step of one dispatch, redacted; read by the hub through `readSteps` / `readStep`, never committed", {
    neverReadWhole: true,
    noDuplicate: "events.jsonl — it keeps the milestones of the run, not the steps of an agent",
  }),
  internal("step-progress/", "the hub's setup steps and the `parity` commands they start (src/step-progress.ts): <step>.json, what a running step does now, overwritten in place and removed when it ends", {
    noDuplicate: "events.jsonl — it has each step's start and end, never its progress",
  }),
  internal("measure-cache/", "`heatmap`, `html` (src/engine/measure-cache.ts): a measurement asked again, kept by the recording's identity, the preview's commit or a short-lived live read, and parity's build; bounded, rebuilt on a miss, safe to delete", {
    noDuplicate: "golden/ — the cache only keeps what was derived from it, and a new recording never reads an old entry",
  }),
  file("questions.jsonl", "`parity question add|answer`", "parity question list --json"),
  file("feedback.jsonl", "`parity feedback record`", "parity feedback list --json", { neverReadWhole: true }),
  file("feedback-filed.json", "`parity feedback file`", "parity feedback list --json"),
  internal("feedback-drafts.md", "`parity feedback file` (drafts only)"),
  file("lessons.json", "`parity lesson`", "parity lesson list --json"),
  file("llm-usage.jsonl", "the llm layer", "parity usage --json", { neverReadWhole: true }),
  file("skill-gaps.jsonl", "`parity knowledge gap`", "parity knowledge gaps --json", { neverReadWhole: true }),
  file("notify.json", "the owner", null, { internal: true }),
  internal("notify.log", "`parity watch` notifier", { neverReadWhole: true }),
  file("workers.json", "`parity workers up|down`", "parity workers status"),
  file("watch.json", "`parity watch`", "parity watch status"),
  internal("watch-restart.lock", "`parity watch`"),
  internal("frozen", "the owner (a manual flag file `parity watch` honours)"),
  file("paused.json", "the on-limit hook", "parity loop state --json"),
  file("loop.json", "the autonomy-loop Stop hook — never edit", "parity loop state --json"),
  internal("run-loop.lock", "`parity loop run --run` (src/hub/run-loop.ts): the run's lease, held while that process lives"),
  internal("porting.lock", "the hub's porting loop (src/hub/porting.ts): its lease, held while that process lives"),
  internal("pane.json", "the autonomy-loop hook"),
  internal("drift-now.lock", "the hub's reading of the source's changes asked by hand (src/hub/drift-now.ts): held while it reads"),
  internal("golden-again.lock", "production recorded again as asked in the hub (src/hub/golden-again.ts): held while it records"),
  internal("context-restart.lock", "the context-restart hook"),
  internal("resume.log", "the resume spawner", { neverReadWhole: true }),
  internal("inbox.jsonl", "`parity task` / the hub inbox", { neverReadWhole: true }),
  internal("inbox.cursor", "the inbox hook"),
  internal("pr-state.json", "the queue hooks"),
  file("queue-sync.json", "`parity queue sync` and the queue hook (overlay for queue[])", "parity queue show", {
    noDuplicate: "the card status/PR fields of migration.json queue[]",
  }),
  internal("queue-sync.lock", "the queue hooks"),
  internal("queue-sync.write.lock", "the queue hooks"),
  file("gate-baseline.json", "`parity gate --update-baseline`", "parity gate --json"),
  file("site-index.json", "`parity site index`", "parity site index status"),
  file("inventory.json", "`parity inventory --prod` (the hub's `inventory` step): routes, templates, sections, apps", "parity inventory --progress --json"),
  internal("site-index.lock", "`parity site index`"),
  internal("report-brand.json", "`parity report` (cache)"),
  file("cms-sweep-plan.json", "unknown writer; read by `parity plan audit`", "parity plan audit --json"),
  file("source-project.json", "`parity plan audit`, `design`", "parity plan audit --json"),
  file("content-open.json", "the hub's content step on a live-only run into decofiles (src/hub/content-decofiles.ts): what the live site showed that the run cannot know or did not place, each with the page and block it was seen at", "parity state get content-open.json --json"),
  file("page-index.json", "`parity plan audit`", "parity plan audit --json"),
  file("audit-run.json", "`parity plan audit`", "parity plan audit --json"),
  file("framework-upgrade-report.md", "framework-upgrade phase (agent prose report)", null, { internal: true }),
  file("pages.txt", "parity-validation skill; passed to `--pages-file`", null, { internal: true }),
  file("rounds/", "orchestrator; <n>.md one summary per round (also emitted as `round-summary` events)", "parity state get events.jsonl --type round-summary --limit 5 --json", {
    noDuplicate: "round0/round3/… keys of migration.json",
  }),
  file("rounds/handover.md", "orchestrator, when a context restart is requested; what the next context resumes from", "parity state get rounds/handover.md"),
  internal("qa/", "triager, hunter, orchestrator hand-off artifacts (triage-*.json, pages-*.json, sweep-r*.json, evidence): read only the path a report hands back"),
  internal("hunt/", "hunter agent hand-off artifacts (known.json, coverage.json, round-*.json, evidence): read only the path a report hands back"),
  file("cards/", "`parity card`", "parity card ls", { neverReadWhole: true }),
  internal("card-packs/", "the page loop (src/hub/card-pack.ts): <card>/, the diff, pages and measurements a card's next agent starts from; dropped when the card is done. Read only the path a brief hands you", {
    neverReadWhole: true,
    noDuplicate: "cards/ — it keeps a card's thread",
  }),
  file("runs/", "`parity run --output .parity/runs`", "parity summary --json"),
  internal("briefs/", "`briefer`: <section>.md, one brief per section; `porter`/`fixer` read only the path their dispatch hands them"),
  internal("migrate/", "`parity capture --out <target>/.parity/migrate`: <host>/ capture output; bring its plan in with `parity plan merge`, then read it with `parity plan status --json`"),
  internal("spill/", "the output-spill hook", { neverReadWhole: true }),
  internal("jobs/", "runner (<name>.log/.pid) and the cockpit; background jobs — pid and log files live here, never loose in .parity/", { neverReadWhole: true }),
  internal("tasks/", "the cockpit task launcher", { neverReadWhole: true }),
  internal("worktrees/", "fixer/porter `git worktree add`; reaped by `parity capacity`"),
  file("design/", "`parity design`", "parity design pages"),
  internal("catalog/", "`parity catalog`"),
  internal("hub-shots/", "`parity hub`"),
  internal("readings/", "`parity hub` (Medir agora): runs an admin asked for by hand; a reading, never the round's, so no score reader looks here"),
  internal("blocks-ref/", "framework-upgrade phase (shallow clone)"),
  internal("attic/", "the owner moves leftovers here; the doctor ignores it"),
];

/** Entries named by a pattern rather than by name. */
export const PATTERN_ENTRIES: readonly RegExp[] = [
  /^source-drift-[0-9a-f]{7,40}\.md$/, // source-drift round report (source-drift phase)
];

// ---------------------------------------------------------------------------------------------
// Where a known-wrong copy belongs
// ---------------------------------------------------------------------------------------------

/** Named because `parity readiness --cutover` also looks for it: notes left here were never judged. */
export const GO_LIVE_NOTES = { pattern: "^go-?live-?(notes?|checklist)$", home: "the `cutover` section of qa/checklist.json (`parity qa checklist add <id> --section cutover --label <what to verify>`, gated by `parity readiness --cutover`)" };

/**
 * Hints for the names agents actually invented, matched case-insensitively against a top-level
 * `migration.json` key or an entry of `.parity/`. First match wins. Plain regex sources so the hook
 * (plain JS, no build) gets the same rules from the generated JSON.
 */
export const MISPLACED: readonly { pattern: string; home: string }[] = [
  { pattern: "^scope[A-Z_-]", home: "routes.json (`parity routes set`, read with `parity routes show --json`)" },
  { pattern: "^round\\d+$", home: "rounds/<n>.md; the current round number is state.round" },
  { pattern: "^golden", home: "`.parity/golden/` (the ONE current recording) and the `golden` state key; record to a scratch dir and run `parity golden replace <dir>` — the previous recording is dropped, not versioned" },
  { pattern: "^phaseLog$", home: "events.jsonl (`parity event phase-change`, read with `parity timeline --json`)" },
  { pattern: "^deferred$", home: "queue[] cards with status `deferred` (`parity queue show`)" },
  { pattern: "^productionUrl$", home: "`target.productionUrl` (NOT source.prodUrl: that is the prod side of every `parity run`)" },
  { pattern: "^migration-plan.+\\.json$", home: "migration-plan.json (merge with `parity plan merge`)" },
  { pattern: "\\.local\\.json$", home: "the file it shadows (the registered one is the only copy)" },
  { pattern: "\\.(pid|log)$", home: "jobs/<name>.pid / jobs/<name>.log" },
  GO_LIVE_NOTES,
  { pattern: "^routing-?conflicts?$", home: "a parked question (`parity question add`), then `state.decisions` once the owner answers (`parity state append decisions`)" },
  { pattern: "^lock-?files?(-?rules?)?$", home: "`conventions.rules`, which porter and fixer receive verbatim" },
];

export function misplacedHome(name: string): string | null {
  return MISPLACED.find((m) => new RegExp(m.pattern, "i").test(name))?.home ?? null;
}

export const STATE_KEY_NAMES: readonly string[] = STATE_KEYS.map((k) => k.name);

/** Files the `parity state get` command can read besides migration.json keys. */
export const STATE_GET_FILES: readonly string[] = PARITY_ENTRIES.filter(
  (e) => e.read?.startsWith("parity state get ") && e.name !== "migration.json",
).map((e) => e.name);

// ---------------------------------------------------------------------------------------------
// Renderings shared by the generator script, the hook and the tests
// ---------------------------------------------------------------------------------------------

/** What the write guard needs: plain JSON, no functions. */
export function layoutJson() {
  return {
    generatedFrom: "packages/parity/src/migrate/state-layout.ts — run `bun run sync-state-layout`",
    keys: Object.fromEntries(
      STATE_KEYS.map((k) => [k.name, { pointerOnly: k.pointerOnly ?? null, noDuplicate: k.noDuplicate ?? null }]),
    ),
    keyPatterns: KEY_PATTERNS.map((p) => p.pattern),
    misplaced: MISPLACED,
  };
}

/** The orchestrator's "one home per datum" table. */
export function renderLayoutTable(): string {
  const row = (i: LayoutItem) =>
    `| \`${i.name}\`${i.neverReadWhole ? " ⚠ grows" : ""} | ${i.read ? `\`${i.read}\`` : "— (not read by agents)"} | ${i.owner} | ${i.noDuplicate ?? ""} |`;
  const head = "| data | read it with | written by | never copy it into |\n| --- | --- | --- | --- |";
  return [
    "<!-- generated from packages/parity/src/migrate/state-layout.ts by `bun run sync-state-layout`; do not edit -->",
    "# One home per datum",
    "",
    "Every piece of migration data has ONE place it is written and ONE command that reads it. Read it with the",
    "command, never by opening the JSON, and never paste its value into a prompt: a pasted value is a frozen",
    "copy. Dispatch passes the command (`parity state get <key> --json`), the agent runs it. A key that is not",
    "in this table is refused by the write guard; `parity doctor` lists strays.",
    "",
    "Write migration.json ONLY with `parity state set <key> --json '<value>'` (or `--file -`), or",
    "`parity state merge --json '{\"phase\":\"fix\",\"round\":2}'` for scalars and objects (one write; it refuses a",
    "list), and `parity state append queue|decisions --json '<items>'` for lists (older entries stay). It",
    "accepts a registered key only, is atomic and logs `state-set`. Never `jq … > tmp && mv`, `python3 json.dump` or",
    "`sed -i` on the file: those bypass the guard, and a key that still slips in is reported afterwards as a",
    "`state-stray-key` event.",
    "",
    "Cost: `migration.json` is ~200 KB and `events.jsonl` grows past a megabyte on a real run. Read ONE key",
    "(`parity state get <key>`) and filter events (`--type`, `--since`, `--limit`); a `⚠ grows` entry is never",
    "read whole — not with `cat`, not with the Read tool.",
    "",
    "## `.parity/migration.json` keys",
    "",
    head,
    ...STATE_KEYS.map(row),
    ...KEY_PATTERNS.map((p) => `| \`${p.pattern.slice(1)}…\` (any key starting so) | \`parity state get <key> --json\` | ${p.owner} | |`),
    "",
    "## Files and directories under `.parity/`",
    "",
    head,
    ...PARITY_ENTRIES.map(row),
    "",
  ].join("\n");
}

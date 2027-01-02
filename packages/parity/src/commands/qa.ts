import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { STUDIO_LOGIN_HINT, type StudioConfig, type ToolCaller, studioConfigFromEnv } from "../board/studio.ts";
import { type FilePlanEntry, type FileResult, type SweepRunInfo, fileSweepCards } from "../board/sweep-cards.ts";
import { emitEvent } from "../events.ts";
import { splitStoreFindings } from "../board/store-findings.ts";
import { loadParityRc } from "../ignore/parser.ts";
import { filingSiteKind } from "../qa/site-kind.ts";
import { turnedOn } from "../scope/capabilities.ts";
import { readJson } from "../hub/data.ts";
import { OVERLAY_FILE } from "../hub/queue-overlay.ts";
import { BOARD_READ_TIMEOUT_MS, syncBoardCards } from "../qa/board-cards.ts";
import { standaloneContext } from "../qa/mode.ts";
import { qaSite } from "../qa/runs.ts";
import type { Issue } from "../types/schema.ts";
import { agentIssues, applyCardReview, countTotals, printStoreSkipped, readCardReview } from "./sweep.ts";

/**
 * What a filing reads when the migration's contract keeps its cards off Studio (`board.destination`, "terminal" by
 * default): the queue in `migration.json` is the board, and its writer (`addCards`) adds the card next. New and
 * closed-then-back findings are told apart as it does, so the stagnation gate counts them the same. null = Studio's.
 * A migration that never recorded a destination still files there when this machine has a login.
 */
function ownQueue(dir: string | undefined, loggedIn: boolean): ((id: string) => "create" | "regression" | "update") | null {
  const state = dir ? readJson<{ board?: { destination?: string }; queue?: unknown }>(join(dir, "migration.json")) : null;
  const to = state?.board?.destination;
  if (!dir || !state || to === "studio" || (!to && loggedIn)) return null;
  const queue = (Array.isArray(state.queue) ? state.queue : []) as Array<{ id?: unknown; status?: unknown }>;
  const seen = readJson<{ cards?: Record<string, { status?: string }> }>(join(dir, OVERLAY_FILE))?.cards ?? {};
  return (id) => {
    const had = queue.filter((c) => c?.id === id || String(c?.id).startsWith(`${id}@r`));
    if (!had.length) return "create";
    return had.every((c) => (seen[String(c.id)]?.status ?? c.status) === "done") ? "regression" : "update";
  };
}

/**
 * `parity qa file` — put any list of findings on the Studio board through the one QA core.
 *
 * The monthly sweep and a migration used to be two QAs: the sweep confirmed, reviewed and filed
 * cards with evidence and a regression test; a migration's triager went straight to
 * `gh issue create`. This verb is the shared filing step for whatever wrote the findings — the
 * triager's survey, the pixel gate's failures, the sweeper — with the same grouping, card-reviewer
 * holds/rewrites (`card-review.json` next to the file), Library evidence, regression-spec section,
 * and update-instead-of-duplicate against the live board. No summary card: these are not a sweep.
 */

export interface QaFileOptions {
  /** JSON file: `Issue[]` or `{ issues: Issue[] }`, as agents write it. */
  issues: string;
  /** The site the findings are about (card links, Library paths). */
  url: string;
  board?: string;
  yes?: boolean;
  allowAutomation?: boolean;
  minSeverity?: string;
  repo?: string;
  json?: boolean;
  /** The migration's `.parity` dir: a real filing (`--yes`) records a `findings-filed` event there. */
  dir?: string;
  /** The round the findings belong to, carried on the event (the stagnation gate reads it). */
  round?: number;
  /** Which finding source this file is (measure, hunt, perf, benchmark, drift…), for the event. */
  source?: string;
  /**
   * `--site commerce|content`: the owner's answer. Without it the kind is read from `qa.json` /
   * `.parityrc.json` / `migration.json` (`filingSiteKind`); a content site files no store cards.
   */
  site?: string;
}

/**
 * The proof gate. A finding is an agent's claim until it carries something a person can re-run or
 * open: an artifact on disk (screenshot, diff, HAR, response body…) or a paste-ready `verify`
 * command. Cited evidence that is not on disk is worse than none — the card would link to nothing
 * while reading as proven — so it holds the finding even when a `verify` is also there. Held
 * findings are returned with the reason and printed; never silently dropped. Pure but for `exists`.
 */
export function proofGate(
  issues: Issue[],
  exists: (p: string) => boolean = existsSync,
): { proven: Issue[]; unproven: { id: string; reason: string }[] } {
  const proven: Issue[] = [];
  const unproven: { id: string; reason: string }[] = [];
  for (const i of issues) {
    const missing = (i.evidence ?? []).filter((e) => !exists(e.path)).map((e) => e.path);
    if (missing.length)
      unproven.push({
        id: i.id,
        reason: `evidence not on disk: ${missing.slice(0, 3).join(", ")}`,
      });
    else if (!i.evidence?.length && !i.verify?.trim())
      unproven.push({
        id: i.id,
        reason: "no artifact and no verify command: an assertion, not a finding",
      });
    else proven.push(i);
  }
  return { proven, unproven };
}

const SEVERITIES = ["critical", "high", "medium", "low"] as const;

export async function qaFileCommand(opts: QaFileOptions): Promise<number> {
  if ((opts.board ?? "studio") !== "studio") {
    console.error(chalk.red(`--board ${opts.board}: only "studio" is supported`));
    return 2;
  }
  const minSeverity = (opts.minSeverity ?? "medium") as (typeof SEVERITIES)[number];
  if (!SEVERITIES.includes(minSeverity)) {
    console.error(chalk.red(`--min-severity ${opts.minSeverity}: use ${SEVERITIES.join("|")}`));
    return 2;
  }
  if (!existsSync(opts.issues)) {
    console.error(chalk.red(`${opts.issues}: not found`));
    return 2;
  }
  const raw = JSON.parse(readFileSync(opts.issues, "utf8"));
  const parsed = agentIssues.safeParse(Array.isArray(raw) ? raw : raw?.issues);
  if (!parsed.success) {
    console.error(chalk.red(`${opts.issues}: ${parsed.error.message}`));
    return 2;
  }
  const dir = dirname(opts.issues);
  const review = readCardReview(dir);
  for (const i of [...parsed.data, ...review.issues])
    for (const e of i.evidence ?? []) if (!e.path.startsWith("/")) e.path = join(dir, e.path);
  const reviewed = applyCardReview(parsed.data, review);
  const held = reviewed.held;
  // No report here, so no recorded kind: only an answer (flag, qa.json, .parityrc.json, the
  // migration's siteProfile) filters. Before the proof gate, so a store finding on a content site is
  // listed as not filed for what it is, not as unproven.
  const kind = filingSiteKind({ flag: opts.site, flagName: "--site", dir: opts.dir, rcProfile: loadParityRc().profile });
  if (!kind.ok) {
    console.error(chalk.red(kind.error));
    return 2;
  }
  const { keep, skipped: storeSkipped, note: kindNote } = splitStoreFindings(reviewed.issues, kind.site, "--site", turnedOn(opts.dir ?? ".parity"));
  // After the review: a reviewer rewrite can add the evidence an agent's draft lacked.
  const { proven: issues, unproven } = proofGate(keep);

  const cfg = studioConfigFromEnv();
  const inQueue = ownQueue(opts.dir, !!cfg);
  if (!cfg && !inQueue) {
    console.error(chalk.red(`Studio not configured — ${STUDIO_LOGIN_HINT}`));
    return 2;
  }
  const info: SweepRunInfo = {
    runId: basename(opts.issues).replace(/\.json$/, ""),
    source: "parity qa",
    url: opts.url,
    timestamp: new Date().toISOString(),
    totals: countTotals(issues),
    unverified: [...held, ...unproven.map((u) => `unproven ${u.id}: ${u.reason}`)],
    trend: null,
    flows: [],
  };
  try {
    // `addCards` takes every proven finding the reviewer does not hold, whatever its severity: so does this.
    const entries: FilePlanEntry[] = inQueue
      ? issues
          .filter((i) => !review.hold.has(i.id))
          .map((issue) => ({ action: inQueue(issue.id), title: issue.summary, issue }))
      : [];
    const count = (a: FilePlanEntry["action"]) => entries.filter((e) => e.action === a).length;
    const result: FileResult = inQueue
      ? { created: count("create"), updated: count("update"), regressions: count("regression"), skipped: issues.length - entries.length, entries }
      : await fileSweepCards(issues, info, cfg as StudioConfig, {
      minSeverity,
      repo: opts.repo,
      dryRun: !opts.yes,
      allowAutomation: opts.allowAutomation,
      hold: new Set(review.hold.keys()),
      summary: false,
    });
    // `created` and `regressions` are the findings the board had never seen (or had closed): the
    // board is the memory across rounds and sources, so they are the round's new findings.
    if (opts.yes && opts.dir)
      emitEvent(opts.dir, "findings-filed", {
        ...(Number.isInteger(opts.round) ? { round: opts.round } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        file: opts.issues,
        created: result.created,
        regressions: result.regressions,
        updated: result.updated,
        unproven: unproven.length,
      });
    if (opts.json) {
      console.log(
        JSON.stringify({
          dryRun: !opts.yes,
          board: inQueue ? "queue" : "studio",
          held,
          unproven,
          ...(kind.site ? { siteKind: kind.site } : {}),
          storeFindingsSkipped: storeSkipped,
          ...(kindNote ? { siteKindNote: kindNote } : {}),
          ...result,
          entries: result.entries.map((e) => ({
            action: e.action,
            id: e.issue?.id,
            title: e.title,
            ...(e.body ? { body: e.body } : {}),
            ...(e.warnings ? { warnings: e.warnings } : {}),
          })),
        }),
      );
      return 0;
    }
    console.log(
      chalk.bold(`\n  ${!opts.yes ? "dry run — add --yes to file" : inQueue ? "recorded for the migration's own queue: its contract keeps cards off Studio" : "filed on the Studio board"}`),
    );
    for (const e of result.entries) {
      console.log(`  ${e.action.padEnd(10)} ${e.title}`);
      for (const w of e.warnings ?? []) console.log(chalk.yellow(`             warning: ${w}`));
    }
    for (const h of held) console.log(chalk.dim(`  ${h}`));
    for (const u of unproven) console.log(chalk.yellow(`  unproven   ${u.id} — ${u.reason}`));
    printStoreSkipped(kind.site, storeSkipped, kindNote);
    console.log(
      chalk.dim(
        `  ${result.created} created · ${result.updated} updated · ${result.regressions} regressions · ${unproven.length} unproven (held off the board)${storeSkipped.length ? ` · ${storeSkipped.length} store finding(s) not filed` : ""}`,
      ),
    );
    return 0;
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}

export interface QaCardsSyncOptions {
  dir: string;
  /** Seconds to wait for the board before recording the read as failed. */
  timeout?: number;
  json?: boolean;
}

/**
 * `parity qa cards sync` — read the Studio board for this QA's candidate and write what it saw into
 * `<dir>/queue-sync.json` (`qa/board-cards.ts`), which standalone readiness's `cards` item then reads
 * instead of the newest run's findings. Read-only on the board. Every attempt is recorded, a failed
 * one included: the reader must say "the board could not be read", never fall back in silence.
 * Exit 0 the board was read (an empty board too), 2 it could not be (no qa.json, no candidate, no
 * Studio login, an error or a timeout).
 */
export async function qaCardsSyncCommand(
  opts: QaCardsSyncOptions,
  deps: { cfg?: StudioConfig | null; call?: ToolCaller; now?: () => Date } = {},
): Promise<number> {
  const dir = resolve(opts.dir);
  const out = (o: Record<string, unknown>) => opts.json && console.log(JSON.stringify(o));
  const ctx = standaloneContext(dir);
  if (!ctx || ctx.state === "invalid") {
    const why = existsSync(join(dir, "migration.json"))
      ? `${dir} holds a migration: its cards are migration.json's queue (parity queue sync), not this command's`
      : !ctx
        ? `no qa.json in ${dir} (parity qa init)`
        : `qa.json is invalid: ${ctx.errors.slice(0, 3).join("; ")}`;
    out({ ok: false, error: why });
    if (!opts.json) console.error(chalk.red(why));
    return 2;
  }
  const site = qaSite(ctx.ctx.qa);
  const cfg = deps.cfg === undefined ? studioConfigFromEnv() : deps.cfg;
  const { record, rows } = await syncBoardCards(dir, site, {
    cfg,
    call: deps.call,
    now: deps.now,
    timeoutMs: opts.timeout && opts.timeout > 0 ? opts.timeout * 1000 : BOARD_READ_TIMEOUT_MS,
  });
  const file = join(dir, OVERLAY_FILE);
  const open = rows.filter((r) => r.status !== "done");
  const hot = open.filter((r) => r.severity === "high" || r.severity === "critical");
  out({ ...record, file, open: open.length, openHot: hot.length });
  if (opts.json) return record.ok ? 0 : 2;
  if (!record.ok) {
    console.error(chalk.red(`board not read: ${record.error}${cfg ? "" : ` (${STUDIO_LOGIN_HINT})`}`));
    console.error(chalk.dim(`recorded in ${file}: readiness reads \`cards\` as unknown until a sync succeeds`));
    return 2;
  }
  console.log(
    `board read: ${record.read} card(s), ${record.matched} of ${record.site} (${open.length} open, ${hot.length} high/critical open), ${record.otherHosts} filed under other hosts, ${record.unattributed} with no parity marker (neither is read)`,
  );
  if (!record.filed)
    console.log(
      chalk.yellow(
        `no card of ${record.site} on the board: readiness passes \`cards\` only when the newest run has no high/critical finding, and says so; a high finding must be filed first (parity sweep --board studio --yes, or parity qa file --issues <file> --url ${record.site ? `https://${record.site}` : "<candidate>"} --yes)`,
      ),
    );
  if (record.otherHosts)
    console.log(chalk.dim(`${record.otherHosts} marked card(s) belong to other hosts: findings filed with --url pointing elsewhere (prod, another store) are not this candidate's`));
  console.log(chalk.dim(`written to ${file}`));
  return 0;
}

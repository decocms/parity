import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type StudioConfig, type StudioTask, type ToolCaller, callTool, listTasks } from "../board/studio.ts";
import { issueFingerprint } from "../board/sweep-cards.ts";
import { withWriteLock } from "../hub/dir-lock.ts";
import { OVERLAY_FILE, type Overlay, mergeQueue, readOverlay } from "../hub/queue-overlay.ts";
import { type QueueCard, parseQueueItem } from "../hub/queue.ts";
import type { Issue } from "../types/schema.ts";
import { sameHost, siteKey } from "./contract.ts";
import type { QaSite } from "./runs.ts";

/**
 * The Studio board, read for standalone QA's `cards` item.
 *
 * A standalone QA has no `migration.json` queue, so `cards` used to read the findings of the newest
 * run, labeled provisional: a finding the owner archived as won't-fix, or a card a sweep filed that
 * no paired run reproduces, was invisible to it. `parity qa cards sync` reads the board and writes
 * what it saw into `<dir>/queue-sync.json` as `observed` rows (the overlay `mergeQueue` already
 * accepts with no base queue), plus a `board` record of the read itself.
 *
 * Which cards are this QA's: only the ones carrying the fingerprint marker `parity sweep --board` and
 * `parity qa file` write (`<!-- parity-sweep fp=… host=… -->`) for the candidate's host. A card a
 * person typed has no marker and no host; guessing its site from its words would let another store's
 * card fail (or a missing one pass) this one, so it is counted as `unattributed` and never read.
 *
 * The `board` record is the guard against the failure that matters here: a read that saw nothing
 * must never read as "no open cards". A failed read is written as `ok: false` with its error (and
 * no rows), so readiness says why it cannot judge instead of falling back to an older good read or
 * to the run's findings in silence. An empty board that WAS read is recorded as `ok: true, read: 0`,
 * a real zero for the sync, but the reader still needs proof that anything was ever filed for this
 * site (`filed`): zero cards on a board nobody filed to means "nobody filed", not "nothing open".
 */

/** The `from` of every row this sync writes: a re-sync replaces exactly these, nothing else. */
export const BOARD_FROM = "studio-board";

/** Ceiling on the whole read; `callTool` bounds each call at 120 s, which is long for a readiness input. */
export const BOARD_READ_TIMEOUT_MS = 60_000;

export interface BoardSyncRecord {
  source: "studio";
  /** When the read finished (ISO). Readiness compares it with the newest run of the site. */
  syncedAt: string;
  ok: boolean;
  /** The candidate host the cards were matched against (`siteKey` of qa.json `candUrl`). */
  site?: string;
  /** Items the board returned, every site. */
  read?: number;
  /** Cards of this site (marker host = candidate), any status. */
  matched?: number;
  /** Cards with no marker: not attributable to any site, so not read. */
  unattributed?: number;
  /**
   * Marked cards filed under ANOTHER host (another store, or this site's prod when findings were
   * filed with `--url <prod>`): not read, but counted, so a filing under the wrong host shows up in
   * the sync's summary instead of as "nothing filed".
   */
  otherHosts?: number;
  /** A marked card or a sweep summary card of this site exists: something was filed here. */
  filed?: boolean;
  /** Why the read failed (`ok: false`), cut to `ERROR_MAX` chars with markup stripped. */
  error?: string;
}

/** An HTTP error body (a gateway's HTML 502 page) must not land raw in a file a person reads. */
const ERROR_MAX = 240;
export function shortError(message: string): string {
  const flat = message
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > ERROR_MAX ? `${flat.slice(0, ERROR_MAX - 1)}…` : flat;
}

const MARKER = /<!--\s*parity-sweep fp=([0-9a-f]+) host=(\S+?)\s*-->/;
/** The finding id `filedCardBody` writes next to the marker (cards filed before it carry none). */
const FINDING_ID = /<!--\s*parity-finding id=(\S+?)\s*-->/;
/**
 * The run a card was filed from: the body's footer, `_<source> <runId> · <YYYY-MM-DD>_` (capBody in
 * board/sweep-cards.ts). A finding id is check + page, not a defect (`vitals:/::mobile` names every
 * vitals finding of that page, ever), so the id ties a card to a finding only within one run.
 */
const FOOTER_RUN = /^_.+ (\S+) · \d{4}-\d{2}-\d{2}_\s*$/m;
/** `summaryCardTitle` in board/sweep-cards.ts: one per host-month, filed even when the sweep found nothing. */
const SUMMARY = /^\[QA\] Sweep (\S+) \d{4}-\d{2}$/;
const SEVERITY = /^Severidade:\s*(critical|high|medium|low)\b/m;
const PAGE = /^Página:\s*(\S+)/m;
/** A card's own priority, when its body names no severity (a card a person retyped). */
const PRIORITY: Record<string, string> = { urgent: "critical", high: "high", medium: "medium", low: "low" };
/**
 * Lanes a card is finished in, as `board/sweep-cards.ts` reads them: done or merged is fixed,
 * archived is a decision. Every other lane, including one the board adds later, is open: an unknown
 * lane read as closed would pass a card nobody finished.
 */
const CLOSED = new Set(["done", "merged", "archived"]);

const hostKey = (h: string) => siteKey(`http://${h}`);

/** Board lane -> the queue vocabulary `parseQueueItem` reads (`hub/queue.ts`). */
function queueStatus(lane: string): string {
  if (CLOSED.has(lane)) return "done";
  if (lane === "triage" || lane === "todo") return "todo";
  if (lane === "in_progress") return "in_progress";
  return "in_review";
}

function pathOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/**
 * The rows of this site's cards, and what else the board held. Pure, exported for the test.
 * `severity` is always set: an absent one would let `parseQueueItem` guess it from the title's
 * words ("high CLS"), and a card whose severity nobody wrote must read as unknown, not as low.
 */
export function boardRows(
  items: StudioTask[],
  site: QaSite,
): { rows: Array<Record<string, unknown>>; unattributed: number; otherHosts: number; filed: boolean } {
  const rows: Array<Record<string, unknown>> = [];
  let unattributed = 0;
  let otherHosts = 0;
  let filed = false;
  const ours = (h: string) => sameHost(hostKey(h), site.candHost, site.strict);
  for (const t of items) {
    const summary = SUMMARY.exec(t.title ?? "");
    if (summary) {
      if (ours(summary[1]!)) filed = true;
      continue;
    }
    const m = MARKER.exec(t.description ?? "");
    if (!m) {
      unattributed++;
      continue;
    }
    if (!ours(m[2]!)) {
      otherHosts++;
      continue;
    }
    filed = true;
    const body = t.description ?? "";
    const severity = SEVERITY.exec(body)?.[1] ?? PRIORITY[String(t.priority ?? "").toLowerCase()] ?? "unknown";
    const page = pathOf(PAGE.exec(body)?.[1]);
    const findingId = FINDING_ID.exec(body)?.[1];
    const runId = FOOTER_RUN.exec(body)?.[1];
    // When it entered its lane: for a done/merged card, when the fix was claimed. Readiness weighs
    // that claim against the newest run (closed before a run that still reproduces = regression).
    const since = t.statusSince ?? t.updatedAt ?? undefined;
    rows.push({
      id: t.id,
      title: t.title,
      status: queueStatus(String(t.status)),
      boardStatus: t.status,
      severity,
      ...(page ? { page } : {}),
      ...(t.keySeq != null ? { keySeq: String(t.keySeq) } : {}),
      fp: m[1],
      host: m[2],
      ...(findingId ? { findingId: safeDecode(findingId) } : {}),
      ...(runId ? { runId } : {}),
      ...(CLOSED.has(String(t.status)) && since ? { closedAt: since } : {}),
      from: BOARD_FROM,
    });
  }
  return { rows, unattributed, otherHosts, filed };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

interface RawFile {
  cards?: Overlay;
  board?: BoardSyncRecord;
  [k: string]: unknown;
}

function readFile(dir: string): RawFile {
  try {
    const o = JSON.parse(readFileSync(join(dir, OVERLAY_FILE), "utf8"));
    return o && typeof o === "object" && !Array.isArray(o) ? (o as RawFile) : {};
  } catch {
    return {};
  }
}

/**
 * Replace this sync's rows and record the read, under the overlay's write lock. Rows another writer
 * put there (a migration's queue sync) are kept; every earlier board row goes, so a card deleted
 * from the board leaves the overlay too.
 */
function writeBoard(dir: string, rows: Array<Record<string, unknown>>, board: BoardSyncRecord): void {
  withWriteLock(dir, () => {
    const file = readFile(dir);
    const cards: Overlay = {};
    for (const [id, p] of Object.entries(readOverlay(dir)))
      if ((p.observed as { from?: unknown } | undefined)?.from !== BOARD_FROM) cards[id] = p;
    for (const r of rows) cards[String(r.id)] = { observed: r };
    const path = join(dir, OVERLAY_FILE);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...file, cards, board }, null, 2)}\n`);
    renameSync(tmp, path);
  });
}

export interface BoardSyncDeps {
  cfg: StudioConfig | null;
  call?: ToolCaller;
  now?: () => Date;
  timeoutMs?: number;
}

/** Bound a promise: a board that never answers is a failed read, never a wait without end. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the board did not answer within ${Math.round(ms / 1000)} s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/**
 * Read the board and write `<dir>/queue-sync.json`. Always writes the `board` record, failed or
 * not: the last attempt is what readiness reports. Returns that record and the rows written.
 */
export async function syncBoardCards(
  dir: string,
  site: QaSite,
  deps: BoardSyncDeps,
): Promise<{ record: BoardSyncRecord; rows: Array<Record<string, unknown>> }> {
  const now = deps.now ?? (() => new Date());
  const fail = (error: string) => {
    const record: BoardSyncRecord = {
      source: "studio",
      syncedAt: now().toISOString(),
      ok: false,
      ...(site.candHost ? { site: site.candHost } : {}),
      error: shortError(error),
    };
    writeBoard(dir, [], record);
    return { record, rows: [] };
  };
  if (!site.candHost) return fail("qa.json has no candUrl: no card can be attributed to the candidate");
  if (!deps.cfg) return fail("Studio not configured");
  let items: StudioTask[];
  try {
    items = (await within(listTasks(deps.cfg, deps.call ?? callTool), deps.timeoutMs ?? BOARD_READ_TIMEOUT_MS)).items;
  } catch (e) {
    return fail((e as Error).message);
  }
  const { rows, unattributed, otherHosts, filed } = boardRows(items, site);
  const record: BoardSyncRecord = {
    source: "studio",
    syncedAt: now().toISOString(),
    ok: true,
    site: site.candHost,
    read: items.length,
    matched: rows.length,
    unattributed,
    otherHosts,
    filed,
  };
  writeBoard(dir, rows, record);
  return { record, rows };
}

export interface BoardCard extends QueueCard {
  fp?: string;
  host?: string;
  boardStatus?: string;
  /** The number the board shows (`#471`). */
  keySeq?: string;
  /** The id of the finding the card was filed from (`parity-finding id=`). */
  findingId?: string;
  /** The run the card was (last) filed from, read from the body's footer. */
  runId?: string;
}

/** What the last sync left: its record and this sync's rows as queue cards. Null when no sync ever ran. */
export function readBoardSync(dir: string): { record: BoardSyncRecord; cards: BoardCard[] } | null {
  const file = readFile(dir);
  const b = file.board;
  if (!b || typeof b !== "object" || typeof b.syncedAt !== "string" || typeof b.ok !== "boolean") return null;
  const cards: BoardCard[] = [];
  for (const raw of mergeQueue(undefined, readOverlay(dir))) {
    const o = raw as Record<string, unknown>;
    if (o?.from !== BOARD_FROM) continue;
    const c = parseQueueItem(o);
    if (!c) continue;
    cards.push({
      ...c,
      ...(typeof o.fp === "string" ? { fp: o.fp } : {}),
      ...(typeof o.host === "string" ? { host: o.host } : {}),
      ...(typeof o.boardStatus === "string" ? { boardStatus: o.boardStatus } : {}),
      ...(typeof o.keySeq === "string" ? { keySeq: o.keySeq } : {}),
      ...(typeof o.findingId === "string" ? { findingId: o.findingId } : {}),
      ...(typeof o.runId === "string" ? { runId: o.runId } : {}),
    });
  }
  return { record: b, cards };
}

/**
 * The cards a finding could have been filed as: `selectIssues` drops the page when one defect hit
 * several pages, so the card's fingerprint is either the finding's own or its page-less one. Checked
 * for every host this site's cards were filed under (the apex and the `www.` of one site).
 */
export function findingFingerprints(finding: Record<string, unknown>, hosts: readonly string[]): string[] {
  const issue = finding as unknown as Issue;
  return hosts.flatMap((h) => [issueFingerprint(issue, h), issueFingerprint({ ...issue, page: undefined }, h)]);
}

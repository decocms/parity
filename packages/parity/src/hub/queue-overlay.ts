import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withWriteLock } from "./dir-lock.ts";

/**
 * `.parity/queue-sync.json`: what the queue hook and `parity queue sync` learned from GitHub, kept
 * OUT of `migration.json`. The orchestrator writes the whole state once per dispatch cycle, so a
 * queue patched in that file by someone else is overwritten by the orchestrator's stale copy
 * (32 `card-pr-linked` events, `pr: null` on every one of those cards). Two writers on one file
 * cannot both win; with a file each, neither loses: the hook/sync own this one, the orchestrator
 * owns `migration.json`, and every reader merges the overlay over the queue (`queueOf`).
 *
 * `{ cards: { <card id>: { pr?, status?, prState?, mergedAt?, note? } } }`; `note: null` drops the
 * base note (our closed-without-merge note, once the PR moves on). Mirror of hooks/lib/queue-ops.mjs.
 * Standalone QA writes a top-level `board` record next to `cards` (`qa/board-cards.ts`); every writer
 * here keeps the keys it does not own.
 */
export const OVERLAY_FILE = "queue-sync.json";
export const OVERLAY_FIELDS = ["pr", "status", "prState", "mergedAt", "note"] as const;

export type CardPatch = {
  pr?: string;
  status?: string;
  prState?: string;
  mergedAt?: string;
  note?: string | null;
  /**
   * What `migration.json` held for each patched field when the patch was written (`null` = absent).
   * Recency without a clock: the orchestrator rewrites the whole file each cycle, so its mtime says
   * nothing, but a field whose value now differs from `was` was edited by it AFTER the patch, and
   * that edit wins. A stale copy of the same value changes nothing, so the patch still holds.
   */
  was?: Record<string, unknown>;
  /** PR numbers to drop from the merged `pr` (a wrong link, which a union alone can never remove). */
  prUnlink?: Array<number | string>;
  /**
   * The whole row of a card that has none in `migration.json`: dispatched (agent events carry its id) but
   * never queued. Appended by `mergeQueue` only while the base has no row of that id; once the orchestrator
   * queues it the base row wins and this is ignored, so the board never shows it twice.
   */
  observed?: Record<string, unknown>;
};
export type Overlay = Record<string, CardPatch>;
type Row = Record<string, unknown>;

const isRow = (r: unknown): r is Row => !!r && typeof r === "object" && !Array.isArray(r);
const idOf = (o: Row) => String(o.id ?? o.title ?? o.card ?? "");

export function readOverlay(dir: string): Overlay {
  try {
    const c = (JSON.parse(readFileSync(join(dir, OVERLAY_FILE), "utf8")) as { cards?: unknown }).cards;
    return isRow(c) ? (c as Overlay) : {};
  } catch {
    return {};
  }
}

/** PR lists as comma strings: the base's numbers first, then any of the overlay's it lacks, minus `unlink`. */
function unionPr(base: unknown, extra: unknown, unlink: Array<number | string> = []): string {
  const b = String(base ?? "").trim();
  const add = String(extra ?? "")
    .split(/[\s,;]+/)
    .filter((t) => t && !new RegExp(`(?<!\\d)${t.replace(/\D/g, "") || "x"}(?!\\d)`).test(b));
  const out = (b ? [b, ...add] : add).join(",");
  const drop = unlink.map((n) => String(n).replace(/\D/g, "")).filter(Boolean);
  if (!drop.length) return out;
  return out
    .split(/[\s,;]+/)
    .filter((t) => t && !drop.includes(t.replace(/\D/g, "")))
    .join(",");
}

/** A copy of `queue` with the overlay applied; rows without a patch (and non-rows) pass through untouched. */
export function mergeQueue(queue: unknown, overlay: Overlay): unknown[] {
  const base = Array.isArray(queue) ? queue : [];
  const have = new Set(base.filter(isRow).map((r) => idOf(r).toLowerCase()));
  const extra = Object.entries(overlay).flatMap(([id, p]) =>
    p.observed && !have.has(id.toLowerCase()) ? [{ ...p.observed, id }] : [],
  );
  return [...base, ...extra].map((r) => {
    const p = isRow(r) ? overlay[idOf(r)] : undefined;
    if (!isRow(r)) return r;
    // Always a copy: callers mutate the merged rows, and `diffOverlay` needs the raw ones untouched for `was`.
    const o: Row = { ...r };
    if (!p) return o;
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || k === "was" || k === "prUnlink" || k === "observed") continue;
      // Edited in migration.json since the patch was written: the later word wins, patch or not.
      const edited = p.was && k in p.was && JSON.stringify(r[k] ?? null) !== JSON.stringify(p.was[k] ?? null);
      if (k === "pr") {
        // free text in `pr` is the orchestrator's own and is never extended
        if (String(o.pr ?? "").trim() && !/\d/.test(String(o.pr))) continue;
        if (edited) {
          // A new `pr` from the orchestrator replaces the overlay's link (that is how a wrong one goes).
          o.pr = unionPr(o.pr, "", p.prUnlink);
          continue;
        }
        o.pr = unionPr(o.pr, v, p.prUnlink);
      } else if (edited) continue;
      else if (v === null) delete o[k];
      else o[k] = v;
    }
    return o;
  });
}

/** The queue every reader should use: `migration.json`'s rows with the sync overlay on top. */
export function queueOf(dir: string, state: { queue?: unknown } | null | undefined): unknown[] {
  return mergeQueue(state?.queue, readOverlay(dir));
}

/** Patches that turn `before` into `after` (the same rows, mutated in between), by overlay field. */
export function diffOverlay(before: unknown[], after: unknown[], raw?: unknown): Overlay {
  const out: Overlay = {};
  // `raw` = migration.json's own rows: what each patched field held there, for `was`.
  const rawRows = new Map<string, Row>();
  for (const r of Array.isArray(raw) ? raw : []) if (isRow(r)) rawRows.set(idOf(r), r);
  after.forEach((a, i) => {
    const b = before[i];
    if (!isRow(a) || !isRow(b)) return;
    for (const k of OVERLAY_FIELDS) {
      if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
      const id = idOf(a);
      if (!id) continue;
      out[id] = { ...out[id], [k]: a[k] === undefined ? null : a[k] } as CardPatch;
      const rr = rawRows.get(id);
      if (rr) out[id] = { ...out[id], was: { ...out[id]?.was, [k]: rr[k] ?? null } };
    }
  });
  return out;
}

/** Merge `patches` into the overlay file: under the write lock (the detached sync and the hooks both write it), re-read, write-then-rename. */
export function patchOverlay(dir: string, patches: Overlay): void {
  if (!Object.keys(patches).length) return;
  withWriteLock(dir, () => {
    // Keys other than `cards` belong to other writers (`board`, written by `parity qa cards sync`): kept.
    let rest: Record<string, unknown> = {};
    try {
      const o = JSON.parse(readFileSync(join(dir, OVERLAY_FILE), "utf8"));
      if (isRow(o)) rest = o;
    } catch {}
    const cards = readOverlay(dir);
    for (const [id, p] of Object.entries(patches)) {
      const was = { ...cards[id]?.was, ...p.was };
      cards[id] = { ...cards[id], ...p, ...(Object.keys(was).length ? { was } : {}) };
    }
    const file = join(dir, OVERLAY_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...rest, cards }, null, 2)}\n`);
    renameSync(tmp, file);
  });
}

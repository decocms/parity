import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
 */
export const OVERLAY_FILE = "queue-sync.json";
export const OVERLAY_FIELDS = ["pr", "status", "prState", "mergedAt", "note"] as const;

export type CardPatch = {
  pr?: string;
  status?: string;
  prState?: string;
  mergedAt?: string;
  note?: string | null;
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

/** PR lists as comma strings: the base's numbers first, then any of the overlay's it lacks. */
function unionPr(base: unknown, extra: unknown): string {
  const b = String(base ?? "").trim();
  if (!b) return String(extra ?? "").trim();
  const add = String(extra ?? "")
    .split(/[\s,;]+/)
    .filter((t) => t && !new RegExp(`(?<!\\d)${t.replace(/\D/g, "") || "x"}(?!\\d)`).test(b));
  return [b, ...add].join(",");
}

/** A copy of `queue` with the overlay applied; rows without a patch (and non-rows) pass through untouched. */
export function mergeQueue(queue: unknown, overlay: Overlay): unknown[] {
  return (Array.isArray(queue) ? queue : []).map((r) => {
    const p = isRow(r) ? overlay[idOf(r)] : undefined;
    if (!isRow(r) || !p) return r;
    const o: Row = { ...r };
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      if (k === "pr") {
        // free text in `pr` is the orchestrator's own and is never extended
        const pr = unionPr(o.pr, v);
        if (!String(o.pr ?? "").trim() || /\d/.test(String(o.pr))) o.pr = pr;
      } else if (v === null) delete o[k];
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
export function diffOverlay(before: unknown[], after: unknown[]): Overlay {
  const out: Overlay = {};
  after.forEach((a, i) => {
    const b = before[i];
    if (!isRow(a) || !isRow(b)) return;
    for (const k of OVERLAY_FIELDS) {
      if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
      const id = idOf(a);
      if (id) out[id] = { ...out[id], [k]: a[k] === undefined ? null : a[k] } as CardPatch;
    }
  });
  return out;
}

/** Merge `patches` into the overlay file: re-read right before writing, then write-then-rename. */
export function patchOverlay(dir: string, patches: Overlay): void {
  if (!Object.keys(patches).length) return;
  const cards = readOverlay(dir);
  for (const [id, p] of Object.entries(patches)) cards[id] = { ...cards[id], ...p };
  const file = join(dir, OVERLAY_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ cards }, null, 2)}\n`);
  renameSync(tmp, file);
}

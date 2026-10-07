/**
 * Live per-component progress, folded from the event stream. Shared by the
 * Activity view (whole migration) and the Page view (its "also in progress"
 * section), so both animate off the same real events with one definition.
 *
 * `dispatch` → porting; `section`/`bench` → built (clean) / needs-work.
 */
import type { CockpitEvent } from "./api.ts";

export type CompStatus = "porting" | "built" | "needs-work";

export interface CompRow {
  name: string;
  status: CompStatus;
  page?: string;
  detail?: string;
  ts: string;
}

export function deriveComponents(events: CockpitEvent[]): CompRow[] {
  // Fold oldest→newest so the latest event wins, regardless of input order.
  const ordered = [...events].sort((a, b) => a.ts.localeCompare(b.ts));
  const map = new Map<string, CompRow>();
  const PORTING = new Set(["dispatch", "work", "build", "check"]);
  for (const e of ordered) {
    const name = typeof e.component === "string" ? e.component : null;
    if (!name) continue;
    const detail = typeof e.detail === "string" ? e.detail : (typeof e.cmd === "string" ? e.cmd : undefined);
    if (e.type === "bench" || e.type === "section") {
      const clean = e.clean === true || e.deltas === 0;
      map.set(name, { name, status: clean ? "built" : "needs-work", page: e.page, detail, ts: e.ts });
    } else if (PORTING.has(String(e.type))) {
      // An agent touching a component's file (build/work/dispatch) → in progress.
      // It stays "porting" until a real bench/section verdict marks it built.
      map.set(name, { name, status: "porting", page: e.page, detail, ts: e.ts });
    }
  }
  // Active work (porting) on top, then most-recent first.
  return [...map.values()].sort((a, b) =>
    a.status === "porting" && b.status !== "porting"
      ? -1
      : b.status === "porting" && a.status !== "porting"
        ? 1
        : b.ts.localeCompare(a.ts),
  );
}

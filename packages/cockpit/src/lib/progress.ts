import { type ProgressRow, type Segment, measureComponents } from "../../../parity/src/migrate/progress.ts";
import { foldStatuses } from "./fold.ts";
import type { HubEvent, LibComponent } from "./hub.ts";

export { measureComponents };

/** The one place the segment names and colours live: tile, bar and lens all read it. */
export const SEGMENTS: Array<{ key: Segment; label: string; cls: string }> = [
  { key: "identical", label: "verified identical", cls: "bg-success" },
  { key: "unmeasured", label: "ported, not measured", cls: "bg-chart-1" },
  { key: "differs", label: "differs", cls: "bg-destructive" },
  { key: "accepted", label: "accepted (as-is / upgrade)", cls: "bg-warning" },
  { key: "dismissed", label: "skipped / vanished", cls: "bg-muted-foreground/40" },
  { key: "notStarted", label: "not started", cls: "bg-border" },
];

/** Library rows with the live `status` events laid over their status, as `ProgressRow`s. */
export function libraryRows(library: LibComponent[], events: HubEvent[]): Array<ProgressRow & { name: string }> {
  const st = foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events);
  return library.map((c) => ({ name: c.name, status: st.get(c.name)?.status ?? c.status ?? "pending", verdict: c.verdict, inUse: c.inUse }));
}

/** What the headline reads beside the percentage. */
export const headline = (m: { pct: number | null }) => (m.pct === null ? "—" : `${m.pct}%`);

export const NOT_SEEN_HASH = "#lens=components&seen=no";

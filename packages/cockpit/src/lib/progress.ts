import { type ProgressRow, type Segment, measureComponents } from "../../../parity/src/migrate/progress.ts";
import { foldStatuses } from "./fold.ts";
import type { HubEvent, LibComponent } from "./hub.ts";

export { measureComponents };

/** The one place the segment names and colours live: tile, bar and lens all read it. */
export const SEGMENTS: Array<{ key: Segment; label: string; cls: string }> = [
  { key: "identical", label: "idêntico verificado", cls: "bg-success" },
  { key: "unmeasured", label: "portado, sem medição", cls: "bg-chart-1" },
  { key: "differs", label: "difere", cls: "bg-destructive" },
  { key: "accepted", label: "aceito (como está / atualização)", cls: "bg-warning" },
  { key: "dismissed", label: "dispensado / sumiu", cls: "bg-muted-foreground/40" },
  { key: "notStarted", label: "não iniciado", cls: "bg-border" },
];

/** Library rows with the live `status` events laid over their status, as `ProgressRow`s. */
export function libraryRows(library: LibComponent[], events: HubEvent[]): Array<ProgressRow & { name: string }> {
  const st = foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events);
  return library.map((c) => ({ name: c.name, status: st.get(c.name)?.status ?? c.status ?? "pending", verdict: c.verdict, inUse: c.inUse }));
}

/** What the headline reads beside the percentage. */
export const headline = (m: { pct: number | null }) => (m.pct === null ? "—" : `${m.pct}%`);

export const NOT_SEEN_HASH = "#lens=components&seen=no";

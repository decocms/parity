import { type ProgressRow, type Segment, measureComponents, segmentOf } from "../../../parity/src/migrate/progress.ts";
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
  return library.map((c) => ({ name: c.name, status: st.get(c.name)?.status ?? c.status ?? "pending", verdict: c.verdict, inUse: c.inUse, measured: c.measured }));
}

/** "Pronto" only for what was measured identical: `done` alone says the code exists. */
export function shownStatus(r: Pick<ProgressRow, "status" | "verdict" | "measured">): string {
  if (r.status !== "done") return r.status;
  const s = segmentOf(r);
  return s === "identical" ? "done" : s === "differs" ? "differs" : "ported";
}

/** None of the page's own components has code yet (the header and the footer are every page's): there is nothing to see. */
export function notPorted(path: string, library: LibComponent[], events: HubEvent[]): boolean {
  const own = libraryRows(library, events).filter((_, i) => library[i]!.scope !== "global" && library[i]!.pages.includes(path));
  return own.length > 0 && own.every((r) => r.status === "pending");
}

/** What the headline reads beside the percentage. */
export const headline = (m: { pct: number | null }) => (m.pct === null ? "—" : `${m.pct}%`);

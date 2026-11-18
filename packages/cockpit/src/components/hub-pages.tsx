import { useMemo } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { foldStatuses } from "../lib/fold.ts";
import type { HubEvent, LibComponent, PlanOverview } from "../lib/hub.ts";
import { Empty, SplitBar } from "./hub-parts.tsx";

const SETTLED = new Set(["done", "skipped", "vanished"]);
const ACCEPTED = new Set(["as-is", "upgrade"]);

export function PagesScreen({ plan, library, events, onOpen }: { plan: PlanOverview | null; library: LibComponent[]; events: HubEvent[]; onOpen: (path: string) => void }) {
  const rows = useMemo(() => {
    const st = foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events);
    return (plan?.pages ?? []).map((p) => {
      const mine = library.filter((c) => c.pages.includes(p.path));
      const status = (c: LibComponent) => st.get(c.name)?.status ?? c.status ?? "pending";
      const settled = mine.filter((c) => SETTLED.has(status(c))).length;
      const accepted = mine.filter((c) => ACCEPTED.has(status(c))).length;
      return { ...p, total: mine.length, settled, accepted, pct: mine.length ? Math.round(((settled + accepted) / mine.length) * 100) : null };
    });
  }, [plan, library, events]);
  if (!rows.length) return <Empty>No pages in the plan yet.</Empty>;
  return (
    <ul className="mx-auto w-full max-w-4xl space-y-2 p-3 sm:p-4">
      {rows.map((r) => (
        <li key={r.path}>
          <button type="button" onClick={() => onOpen(r.path)} className="w-full rounded-xl border border-border bg-card p-3 text-left hover:bg-accent/40">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-sm">{r.path}</span>
              <Badge variant="outline" className="text-[10px]">{r.kind}</Badge>
              <Badge variant={r.status === "done" ? "success" : "outline"} className="text-[10px]">{r.status}</Badge>
              <span className="w-10 text-right font-mono text-sm">{r.pct === null ? "—" : `${r.pct}%`}</span>
            </div>
            {r.total > 0 && (
              <div className="mt-2">
                <SplitBar
                  total={r.total}
                  segments={[
                    { label: "settled", n: r.settled, cls: "bg-success" },
                    { label: "accepted", n: r.accepted, cls: "bg-warning" },
                    { label: "open", n: r.total - r.settled - r.accepted, cls: "bg-border" },
                  ]}
                />
              </div>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

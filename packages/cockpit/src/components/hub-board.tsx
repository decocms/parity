import { useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { COMPONENT_COLUMNS, boardColumns } from "../lib/fold.ts";
import type { HubEvent, LibComponent } from "../lib/hub.ts";
import type { PlanOverview } from "../lib/hub.ts";
import { PagesScreen } from "./hub-pages.tsx";
import { Empty } from "./hub-parts.tsx";

const COL_LABEL: Record<string, string> = {
  pending: "Pending",
  partial: "Partial",
  done: "Done",
  "as-is": "As-is",
  upgrade: "Upgrade",
  skipped: "Skipped",
  vanished: "Vanished",
};
const COL_DOT: Record<string, string> = {
  pending: "bg-border",
  partial: "bg-chart-3",
  done: "bg-success",
  "as-is": "bg-warning",
  upgrade: "bg-chart-1",
  skipped: "bg-muted-foreground/40",
  vanished: "bg-muted-foreground/40",
};

/** Components by status. Cards move when a `status` event lands; the badge is the agent on the card now. */
function ComponentsBoard({ library, events, pages, onOpen }: {
  library: LibComponent[];
  events: HubEvent[];
  pages: string[];
  onOpen: (name: string) => void;
}) {
  const [page, setPage] = useState("");
  const [col, setCol] = useState<string>("pending");
  const base = useMemo(() => library.map((c) => ({ name: c.name, status: c.status ?? "pending", scope: c.scope, pages: c.pages })), [library]);
  const cols = useMemo(
    () => boardColumns(base, events, (c) => !page || (base.find((b) => b.name === c.name)?.pages ?? []).includes(page) || (base.find((b) => b.name === c.name)?.scope === "global")),
    [base, events, page],
  );
  if (!library.length) return <Empty>No components in the plan yet.</Empty>;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Page
          <select value={page} onChange={(e) => setPage(e.target.value)} className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground">
            <option value="">all (+ shared)</option>
            {pages.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
      </div>
      {/* Phone: a tab per column. Desktop: all columns side by side. */}
      <div className="flex gap-1 overflow-x-auto border-b border-border px-2 py-1.5 md:hidden" role="tablist">
        {COMPONENT_COLUMNS.map((s) => (
          <button key={s} type="button" role="tab" aria-selected={col === s} onClick={() => setCol(s)} className={`shrink-0 rounded-full px-2.5 py-1 text-xs ${col === s ? "bg-muted font-semibold" : "text-muted-foreground"}`}>
            {COL_LABEL[s]} <span className="font-mono">{cols.find((c) => c.status === s)?.cards.length ?? 0}</span>
          </button>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 gap-3 overflow-auto p-3">
        {cols.map((c) => (
          <div key={c.status} className={`min-w-0 flex-1 md:min-w-[220px] ${col === c.status ? "block" : "hidden"} md:block`}>
            <div className="mb-2 hidden items-center gap-2 text-xs font-semibold md:flex">
              <span className={`size-2 rounded-full ${COL_DOT[c.status]}`} />
              {COL_LABEL[c.status]} <span className="font-mono text-muted-foreground">{c.cards.length}</span>
            </div>
            <ul className="space-y-1.5">
              {c.cards.map((card) => (
                <li key={card.name}>
                  <button type="button" onClick={() => onOpen(card.name)} className="w-full rounded-lg border border-border bg-card px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent/50">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={card.name}>{card.name}</span>
                      {card.scope === "global" && <Badge variant="outline" className="text-[9px]">global</Badge>}
                    </div>
                    {card.agents.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {card.agents.map((a, i) => (
                          <Badge key={`${a}-${i}`} variant="warning" className="gap-1 text-[9px]"><span className="size-1.5 animate-pulse rounded-full bg-current" />{a}</Badge>
                        ))}
                      </div>
                    )}
                    {card.by && <div className="mt-0.5 text-[10px] text-muted-foreground">moved by {card.by}</div>}
                  </button>
                </li>
              ))}
              {!c.cards.length && <li className="px-1 text-xs text-muted-foreground/60">—</li>}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}

/** One tab, two lenses on the same plan: components by status, or pages by how much of each is settled. */
export function BoardScreen({ plan, library, events, pages, onOpenPage, onOpenComponent }: {
  plan: PlanOverview | null;
  library: LibComponent[];
  events: HubEvent[];
  pages: string[];
  onOpenPage: (path: string) => void;
  onOpenComponent: (name: string) => void;
}) {
  const [lens, setLens] = useState<"components" | "pages">("components");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex gap-0.5 border-b border-border p-2" role="tablist" aria-label="board lens">
        {(["components", "pages"] as const).map((l) => (
          <button key={l} type="button" role="tab" aria-selected={lens === l} onClick={() => setLens(l)} className={`rounded-md px-3 py-1 text-xs capitalize ${lens === l ? "bg-muted font-semibold" : "text-muted-foreground"}`}>
            {l}
          </button>
        ))}
      </div>
      {lens === "components" ? (
        <ComponentsBoard library={library} events={events} pages={pages} onOpen={onOpenComponent} />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto"><PagesScreen plan={plan} library={library} events={events} onOpen={onOpenPage} /></div>
      )}
    </div>
  );
}

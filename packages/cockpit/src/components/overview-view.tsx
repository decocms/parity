import { useEffect, useMemo, useState } from "react";
import { CheckCircle } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { type BoardData, LANES, type LibraryComponent, loadComponents } from "../lib/api.ts";
import { Panel } from "./panel.tsx";

/** A page's coverage state, from the lane its components put it in. */
const LANE_META: Record<string, { dot: string; label: string; rank: number }> = {
  done: { dot: "bg-success", label: "done", rank: 0 },
  review: { dot: "bg-chart-2", label: "in review", rank: 1 },
  building: { dot: "bg-warning", label: "building", rank: 2 },
  backlog: { dot: "bg-muted-foreground/50", label: "backlog", rank: 3 },
  triage: { dot: "bg-muted-foreground/40", label: "triage", rank: 4 },
  skipped: { dot: "bg-muted-foreground/30", label: "skipped", rank: 5 },
};

function Bar({ done, total }: { done: number; total: number }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-success transition-[width] duration-500" style={{ width: `${pct}%` }} />
    </div>
  );
}

function Stat({ label, done, total }: { label: string; done: number; total: number }) {
  return (
    <div className="flex-1 rounded-xl border border-border bg-card/50 p-4">
      <div className="mb-2 flex items-baseline justify-between">
        <span className="text-sm font-medium text-muted-foreground">{label}</span>
        <span className="font-mono text-sm">
          <span className="text-lg font-semibold text-foreground">{done}</span>
          <span className="text-muted-foreground"> / {total}</span>
        </span>
      </div>
      <Bar done={done} total={total} />
    </div>
  );
}

/**
 * Coverage at a glance: the site's sitemap (which pages exist + which are done)
 * and the component library (what's built vs pending). A different lens from the
 * board's workflow lanes — this answers "how much of the site is done", live.
 */
export function OverviewView({
  board,
  onOpenPage,
}: {
  board: BoardData | null;
  onOpenPage: (path: string) => void;
}) {
  const [components, setComponents] = useState<LibraryComponent[]>([]);
  useEffect(() => {
    let ok = true;
    const tick = () => loadComponents().then((cs) => ok && setComponents(cs));
    tick();
    const id = setInterval(tick, 5000);
    return () => {
      ok = false;
      clearInterval(id);
    };
  }, []);

  // Every page with the lane its components put it in — the sitemap.
  const pages = useMemo(() => {
    const out: { path: string; kind: string; settled: number; total: number; lane: string }[] = [];
    if (board) for (const lane of LANES) for (const c of board.lanes[lane] ?? []) out.push({ ...c, lane });
    return out.sort((a, b) => (LANE_META[a.lane]?.rank ?? 9) - (LANE_META[b.lane]?.rank ?? 9) || a.path.localeCompare(b.path));
  }, [board]);

  const pagesDone = pages.filter((p) => p.lane === "done").length;
  const built = components.filter((c) => c.disposition === "settled" || c.disposition === "as-is").length;
  const globals = components.filter((c) => c.scope === "global");
  const library = [...components].sort(
    (a, b) => (a.scope === b.scope ? 0 : a.scope === "global" ? -1 : 1) || a.name.localeCompare(b.name),
  );

  const isBuilt = (c: LibraryComponent) => c.disposition === "settled" || c.disposition === "as-is";

  if (!board) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
        No migration loaded.
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
      {/* Top-line coverage */}
      <div className="flex flex-wrap gap-3">
        <Stat label="Pages done" done={pagesDone} total={pages.length} />
        <Stat label="Components built" done={built} total={components.length} />
        {globals.length > 0 && (
          <Stat label="Globals built" done={globals.filter(isBuilt).length} total={globals.length} />
        )}
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Sitemap — pages + their coverage */}
        <Panel title={`Sitemap · ${pages.length} pages`} className="flex min-h-0 flex-col">
          <ul className="min-h-0 flex-1 overflow-auto">
            {pages.map((p) => {
              const m = LANE_META[p.lane] ?? LANE_META.triage;
              const done = p.lane === "done";
              return (
                <li key={p.path}>
                  <button
                    type="button"
                    onClick={() => onOpenPage(p.path)}
                    className="flex w-full items-center gap-3 border-b border-border/50 px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-accent/60"
                  >
                    <span className="grid size-5 shrink-0 place-items-center">
                      {done ? <CheckCircle className="size-4 text-success" /> : <span className={`size-2 rounded-full ${m.dot}`} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">{p.path}</span>
                        <Badge variant="outline" className="shrink-0 text-[10px] text-muted-foreground">{p.kind}</Badge>
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {p.total > 0 ? `${p.settled}/${p.total}` : m.label}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Panel>

        {/* Component library — what's built vs pending */}
        <Panel title={`Component library · ${built}/${components.length} built`} className="flex min-h-0 flex-col">
          {library.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No component inventory yet — appears once the plan is written.
            </p>
          ) : (
            <ul className="min-h-0 flex-1 overflow-auto">
              {library.map((c) => {
                const done = isBuilt(c);
                return (
                  <li
                    key={`${c.scope}-${c.name}`}
                    className="flex items-center gap-3 border-b border-border/50 px-3 py-2 last:border-0"
                  >
                    <span className="grid size-5 shrink-0 place-items-center">
                      {done ? (
                        <CheckCircle className="size-4 text-success" />
                      ) : (
                        <span className="size-2 rounded-full bg-muted-foreground/40" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm">{c.name}</span>
                    {c.scope === "global" && (
                      <Badge variant="outline" className="shrink-0 border-special/40 text-[9px] text-special">global</Badge>
                    )}
                    <span className={`shrink-0 font-mono text-[10px] ${done ? "text-success" : "text-muted-foreground"}`}>
                      {c.disposition}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

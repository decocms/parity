import { useEffect, useState } from "react";
import { Activity, Browser, Columns03, Moon01, Sun } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { ActivityView } from "./components/activity-view.tsx";
import { PageView } from "./components/page-view.tsx";
import type { PageData } from "./data/components.ts";
import { loadBoard, loadContext, loadPage, loadState, type PageSummary, type Source } from "./lib/api.ts";

/** Host shown in the top bar (e.g. localhost:3001), or the sample label. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^\//, "") || "sample";
  }
}

const NAV = [
  { id: "board", label: "Board", Icon: Columns03 },
  { id: "page", label: "Page", Icon: Browser },
  { id: "activity", label: "Activity", Icon: Activity },
];

/** The board — the migration's pages as the launcher. Click one to open it. */
function BoardView({ pages, onOpen }: { pages: PageSummary[]; onOpen: (path: string) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">Pages</h2>
        <Badge variant="secondary">{pages.length}</Badge>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {pages.map((p) => {
          const done = p.total > 0 && p.settled === p.total;
          return (
            <button
              key={p.path}
              type="button"
              onClick={() => onOpen(p.path)}
              className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:bg-accent/50"
            >
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{p.path}</span>
                <Badge variant="outline" className="text-[10px] text-muted-foreground">
                  {p.kind}
                </Badge>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant={done ? "success" : "secondary"}>
                  {p.settled}/{p.total} settled
                </Badge>
                {!done && <span className="text-xs text-muted-foreground">{p.total - p.settled} in flight</span>}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Placeholder({ label }: { label: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center">
      <p className="text-sm text-muted-foreground">{label} — coming in a later wave.</p>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
      <Spinner size="sm" /> loading migration…
    </div>
  );
}

/** A real migration is running but hasn't written its plan yet (capture /
 *  reconcile). Shown instead of falling back to sample data. */
function Starting({ meta }: { meta: { phase?: string; stage?: string } | null }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center">
      <Spinner size="lg" />
      <div className="text-sm font-medium">Migration in progress</div>
      <p className="max-w-sm text-xs text-muted-foreground">
        {meta?.phase ? (
          <>
            Phase <span className="font-mono text-foreground">{meta.phase}</span>
            {meta.stage ? <> · {meta.stage}</> : null}. The board and components appear here as soon as
            the plan is written (capture → reconcile).
          </>
        ) : (
          "Waiting for the migration to write its plan…"
        )}
      </p>
    </div>
  );
}

export function App() {
  const [dark, setDark] = useState(true);
  const [nav, setNav] = useState("page");
  const [source, setSource] = useState<Source>("sample");
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [path, setPath] = useState("/new-in-roseira-jacquard");
  const [page, setPage] = useState<PageData | null>(null);
  const [urls, setUrls] = useState({ prodUrl: "/sample/prod.html", candUrl: "/sample/cand.html" });
  const [meta, setMeta] = useState<{ phase?: string; stage?: string; round?: number } | null>(null);
  // null = still checking; true = a plan exists; false = reachable but no plan yet.
  const [waiting, setWaiting] = useState(false);

  // Poll context + state; load the board once a plan exists (or when offline →
  // sample). Re-checks every 5s so a live migration lights the panel up on its
  // own the moment `parity` writes the plan.
  useEffect(() => {
    let ok = true;
    let loaded = false;
    const tick = async () => {
      const [ctx, s] = await Promise.all([loadContext(), loadState()]);
      if (!ok) return;
      setUrls({ prodUrl: ctx.prodUrl, candUrl: ctx.candUrl });
      setMeta(s);
      const planReady = ctx.hasPlan || !ctx.reachable; // real plan, or offline→sample
      setWaiting(ctx.reachable && !ctx.hasPlan);
      if (planReady && !loaded) {
        loaded = true;
        const { source, pages } = await loadBoard();
        if (!ok) return;
        setSource(source);
        setPages(pages);
        setPath((cur) => (pages.length && !pages.some((p) => p.path === cur) ? pages[0]!.path : cur));
      } else if (!planReady) {
        loaded = false; // plan not there yet; reload when it appears
      }
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => {
      ok = false;
      clearInterval(id);
    };
  }, []);

  // The selected page's components + bench deltas.
  useEffect(() => {
    let ok = true;
    setPage(null);
    loadPage(path).then(({ source, page }) => {
      if (!ok) return;
      setSource(source);
      setPage(page);
    });
    return () => {
      ok = false;
    };
  }, [path]);

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
  }

  function openPage(p: string) {
    setPath(p);
    setNav("page");
  }

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        {/* Top bar — no sidebar; the views live here */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
          <div className="flex items-center gap-2">
            <div className="size-5 rounded-md bg-brand" />
            <span className="font-semibold tracking-tight">parity</span>
            <Badge
              variant="outline"
              className={`ml-1 gap-1.5 text-[10px] ${source === "live" ? "border-success/40 text-success" : "text-muted-foreground"}`}
            >
              <span className={`size-1.5 rounded-full ${source === "live" ? "bg-success" : "bg-muted-foreground"}`} />
              {source === "live" ? "live" : "sample"}
            </Badge>
          </div>

          <nav className="ml-2 flex items-center gap-0.5 rounded-lg bg-muted p-[3px]">
            {NAV.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setNav(id)}
                data-active={nav === id}
                className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm"
              >
                <Icon className="size-3.5" />
                {label}
              </button>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-3 font-mono text-xs text-muted-foreground">
            <span className="hidden items-center gap-1.5 md:flex">
              <span className="size-2 rounded-full bg-chart-1" /> {hostOf(urls.prodUrl)}
              <span className="opacity-50">→</span>
              <span className="size-2 rounded-full bg-chart-2" /> {hostOf(urls.candUrl)}
            </span>
            {meta?.phase && (
              <Badge variant="outline" className="font-mono text-[10px]">
                {meta.phase}
                {meta.stage ? ` / ${meta.stage}` : ""}
                {meta.round ? ` · round ${meta.round}` : ""}
              </Badge>
            )}
            <Button variant="ghost" size="icon-sm" onClick={toggleTheme} title="Toggle theme">
              {dark ? <Sun className="size-4" /> : <Moon01 className="size-4" />}
            </Button>
          </div>
        </header>

        {waiting && nav !== "activity" ? (
          <Starting meta={meta} />
        ) : nav === "board" ? (
          <BoardView pages={pages} onOpen={openPage} />
        ) : nav === "page" ? (
          page && page.path === path ? (
            <PageView
              key={page.path}
              page={page}
              pages={pages}
              onSelectPage={setPath}
              prodUrl={urls.prodUrl}
              candUrl={urls.candUrl}
            />
          ) : (
            <Loading />
          )
        ) : nav === "activity" ? (
          <ActivityView />
        ) : (
          <Placeholder label={NAV.find((n) => n.id === nav)?.label ?? ""} />
        )}
      </div>
    </TooltipProvider>
  );
}

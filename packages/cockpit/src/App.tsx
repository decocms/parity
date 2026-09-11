import { useEffect, useState } from "react";
import { Activity, Browser, Columns03, HelpCircle, Moon01, Sun } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@ui/components/tooltip.tsx";
import { ActivityView } from "./components/activity-view.tsx";
import { PageView } from "./components/page-view.tsx";
import type { PageData } from "./data/components.ts";
import {
  type BoardData,
  LANES,
  loadBoard,
  loadContext,
  loadPage,
  loadState,
  type PageSummary,
  type Source,
} from "./lib/api.ts";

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

/** Human labels for the raw migration phases. */
const PHASE_LABEL: Record<string, string> = {
  discovery: "Discovering",
  reconcile: "Reconciling",
  "repo-setup": "Setting up",
  "template-bootstrap": "Scaffolding",
  workflows: "Planning",
  "migrate-script": "Porting",
  porting: "Porting",
  "build-green": "Building",
  "nav-strategy": "Planning nav",
  triage: "Triaging",
  fix: "Fixing",
  parity: "Measuring",
  performance: "Optimizing",
  benchmark: "Benchmarking",
  done: "Done",
};
const phaseLabel = (p?: string) => (p ? (PHASE_LABEL[p] ?? p) : "");

const LANE_LABEL: Record<string, string> = {
  triage: "Triage",
  backlog: "Backlog",
  building: "Building",
  review: "In review",
  done: "Done",
  skipped: "Skipped",
};

const LANE_HINT: Record<string, string> = {
  triage: "Pages parity found but hasn't scoped yet — it doesn't know which components they need. They need a decision before becoming work.",
  backlog: "Scoped pages, queued to build — not started yet.",
  building: "Pages with components being ported right now.",
  review: "Pages built, awaiting review / acceptance.",
  done: "Pages complete — every component settled.",
  skipped: "Pages deliberately left out — nobody will build them.",
};

/** A small ⓘ that reveals an explanation on hover. */
function InfoTip({ text }: { text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label="What is this?" className="text-muted-foreground/50 transition-colors hover:text-foreground">
          <HelpCircle className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-[240px] text-xs leading-relaxed">{text}</TooltipContent>
    </Tooltip>
  );
}

/** The board — a kanban of the migration's pages by lane, plus the two off-lane
 *  strips (globals that block every page, and components no sampled page uses). */
function BoardView({ board, onOpen }: { board: BoardData | null; onOpen: (path: string) => void }) {
  if (!board) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
        No board yet.
      </div>
    );
  }
  // Show the full pipeline (empty lanes are meaningful — "nothing in review
  // yet"). Only "skipped" is hidden until it actually has cards.
  const lanes = LANES.filter((l) => l !== "skipped" || (board.lanes[l]?.length ?? 0) > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-3">
        {lanes.map((lane) => {
          const cards = board.lanes[lane] ?? [];
          return (
            <div key={lane} className="flex w-72 shrink-0 flex-col rounded-xl border border-border bg-card/50">
              <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
                <span className="text-sm font-semibold">{LANE_LABEL[lane] ?? lane}</span>
                <Badge variant="secondary" className="text-[10px]">
                  {cards.length}
                </Badge>
                {LANE_HINT[lane] && <span className="ml-auto"><InfoTip text={LANE_HINT[lane]} /></span>}
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-2">
                {cards.length === 0 ? (
                  <p className="px-1 py-3 text-xs text-muted-foreground/60">—</p>
                ) : (
                  cards.map((c) => {
                    const done = c.total > 0 && c.settled === c.total;
                    return (
                      <button
                        key={c.path}
                        type="button"
                        onClick={() => onOpen(c.path)}
                        className="animate-card-land flex flex-col gap-2 rounded-lg border border-border bg-card p-3 text-left transition-colors hover:bg-accent/60"
                      >
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium">{c.path}</span>
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">
                            {c.kind}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant={done ? "success" : "secondary"} className="text-[10px]">
                            {c.settled}/{c.total}
                          </Badge>
                          {c.blockers.length > 0 && (
                            <span className="truncate text-[11px] text-warning" title={c.blockers.join(", ")}>
                              ⚠ {c.blockers.length} blocking
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          );
        })}
      </div>

      {(board.shell.length > 0 || board.unassigned.length > 0) && (
        <div className="mt-1 flex flex-wrap gap-4 border-t border-border pt-3">
          {board.shell.length > 0 && (
            <Strip
              title="Globals (shell)"
              hint="block every page"
              info="Global components (header / footer / minicart) that appear on every page — listed once instead of on every card, since they block all pages at once."
              items={board.shell}
            />
          )}
          {board.unassigned.length > 0 && (
            <Strip
              title="Unassigned"
              hint="no sampled page uses them"
              info="Components the source code defines that no sampled page uses — real work with no page lane. parity samples a few pages, so many source components don't appear on any of them."
              items={board.unassigned}
            />
          )}
        </div>
      )}
    </div>
  );
}

function Strip({ title, hint, info, items }: { title: string; hint: string; info: string; items: string[] }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-xs font-semibold">{title}</span>
        <Badge variant="secondary" className="text-[10px]">
          {items.length}
        </Badge>
        <span className="text-[11px] text-muted-foreground">— {hint}</span>
        <InfoTip text={info} />
      </div>
      <div className="flex flex-wrap gap-1.5">
        {items.slice(0, 12).map((i) => (
          <Badge key={i} variant="outline" className="max-w-[220px] truncate font-mono text-[10px] text-muted-foreground">
            {i}
          </Badge>
        ))}
        {items.length > 12 && (
          <Badge variant="secondary" className="text-[10px]">
            +{items.length - 12} more
          </Badge>
        )}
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
  const [meta, setMeta] = useState<{
    phase?: string;
    stage?: string;
    round?: number;
    target?: { name?: string };
  } | null>(null);
  // null = still checking; true = a plan exists; false = reachable but no plan yet.
  const [waiting, setWaiting] = useState(false);
  const [board, setBoard] = useState<BoardData | null>(null);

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
        const { source, pages, board } = await loadBoard();
        if (!ok) return;
        setSource(source);
        setPages(pages);
        setBoard(board);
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

          <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
            <span className="hidden items-center gap-1.5 md:flex">
              <span className="size-2 rounded-full bg-chart-1" />
              <span className="font-mono">{hostOf(urls.prodUrl)}</span>
              <span className="opacity-50">→</span>
              <span className="size-2 rounded-full bg-chart-2" />
              <span className="font-mono">{meta?.target?.name ?? hostOf(urls.candUrl)}</span>
            </span>
            {meta?.phase && (
              <Badge
                variant="outline"
                className="gap-1.5"
                title={`${meta.phase}${meta.stage ? ` / ${meta.stage}` : ""}${meta.round ? ` · round ${meta.round}` : ""}`}
              >
                {meta.phase !== "done" && (
                  <span className="size-1.5 animate-pulse-brightness rounded-full bg-success" />
                )}
                {phaseLabel(meta.phase)}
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
          <BoardView board={board} onOpen={openPage} />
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

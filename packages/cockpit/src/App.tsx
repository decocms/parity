import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Columns03, Grid01, Moon01, RefreshCcw01, SwitchHorizontal01, Sun, Zap } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { ActivityScreen } from "./components/hub-activity.tsx";
import { BoardScreen } from "./components/hub-board.tsx";
import { HomeScreen } from "./components/hub-home.tsx";
import { Wizard } from "./components/hub-wizard.tsx";
import { Dashboard } from "./components/hub-dashboard.tsx";
import { OverviewScreen } from "./components/hub-overview.tsx";
import { StatusDot } from "./components/hub-parts.tsx";
import { SideBySide } from "./components/hub-side.tsx";
import { TasksScreen } from "./components/hub-tasks.tsx";
import {
  type HubEvent,
  type HubOverview,
  type LibComponent,
  type OwnerTask,
  type MigrationCard,
  type PlanOverview,
  type Question,
  loadComponents,
  loadContext,
  loadEvents,
  loadHub,
  loadMigrations,
  loadPlanOverview,
  loadPreviews,
  defaultPreview,
  siteLink,
  type Preview,
  loadQuestions,
  loadTasks,
  subscribeEvents,
} from "./lib/hub.ts";

const NAV = [
  { id: "overview", label: "Overview", Icon: Grid01 },
  { id: "board", label: "Board", Icon: Columns03 },
  { id: "side", label: "Side by side", Icon: SwitchHorizontal01 },
  { id: "tasks", label: "Tasks", Icon: Zap },
  { id: "activity", label: "Activity", Icon: Activity },
] as const;
type Screen = (typeof NAV)[number]["id"];

/** >= 1024 px is the dashboard; below it the phone's column stays as it was. */
function useDesktop() {
  const [m, setM] = useState(() => matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const q = matchMedia("(min-width: 1024px)");
    const on = () => setM(q.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return m;
}

function RunApp({ multi }: { multi: boolean }) {
  const desktop = useDesktop();
  const [dark, setDark] = useState(true);
  const [screen, setScreen] = useState<Screen>("overview");
  const [hub, setHub] = useState<HubOverview | null>(null);
  const [plan, setPlan] = useState<PlanOverview | null>(null);
  const [library, setLibrary] = useState<LibComponent[]>([]);
  const [events, setEvents] = useState<HubEvent[]>([]);
  const [tasks, setTasks] = useState<OwnerTask[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [urls, setUrls] = useState<{ prodUrl: string | null; candUrl: string | null }>({ prodUrl: null, candUrl: null });
  const [page, setPage] = useState("/");
  const [focus, setFocus] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [candId, setCandId] = useState<string | null>(null);
  const [siteOpen, setSiteOpen] = useState(false);
  const [spin, setSpin] = useState(false);

  const openLink = (link: string) => {
    if (link.startsWith("card:")) location.hash = `card=${encodeURIComponent(link.slice(5))}`;
    else if (link === "components") location.hash = "lens=components";
    else if (link === "questions") return void document.getElementById("waiting-on-you")?.scrollIntoView();
    else return;
    setScreen("board");
  };
  const refresh = useCallback(async () => {
    const [h, p, lib, t, q, pv] = await Promise.all([loadHub(), loadPlanOverview(), loadComponents(), loadTasks(), loadQuestions(), loadPreviews()]);
    setPreviews(pv?.previews ?? []);
    setHub(h);
    setPlan(p);
    setLibrary(lib);
    setTasks(t);
    setQuestions(q);
  }, []);

  useEffect(() => {
    void loadContext().then((c) => c && setUrls({ prodUrl: c.prodUrl, candUrl: c.candUrl }));
    void loadEvents().then(setEvents);
    void refresh();
    const poll = setInterval(refresh, 10_000);
    return () => clearInterval(poll);
  }, [refresh]);

  // Live: append the event now (cards move at once), re-read the derived views a moment later.
  const debounce = useRef<number | undefined>(undefined);
  useEffect(
    () =>
      subscribeEvents((e) => {
        setEvents((prev) => [...prev.slice(-3999), e]);
        window.clearTimeout(debounce.current);
        debounce.current = window.setTimeout(refresh, 1500);
      }),
    [refresh],
  );

  useEffect(() => {
    const first = plan?.pages[0]?.path;
    if (first) setPage((cur) => (plan?.pages.some((p) => p.path === cur) ? cur : first));
  }, [plan]);

  // The chosen preview, while it exists; else the default. `--cand` shows up in the list as a candidate.
  const cand = previews.find((p) => p.id === candId) ?? defaultPreview(previews);
  const refreshAll = async () => {
    setSpin(true);
    await Promise.all([refresh(), loadEvents().then(setEvents)]);
    setSpin(false);
  };
  const pages = plan?.pages.map((p) => p.path) ?? [];
  const st = hub?.runState.status;
  // Whole class names, so Tailwind sees them.
  const TONES = {
    running: ["border-success/40 text-success", "bg-success"],
    stopped: ["border-destructive/40 text-destructive", "bg-destructive"],
    paused: ["border-warning/40 text-warning", "bg-warning"],
  } as const;
  const tone = TONES[st as keyof typeof TONES] ?? (["text-muted-foreground", "bg-muted-foreground"] as const);
  const toggleTheme = () => {
    setDark(!dark);
    document.documentElement.classList.toggle("dark", !dark);
  };
  const openPage = (p: string) => {
    setPage(p);
    setScreen("side");
  };

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-3 sm:px-4">
          <div className="flex items-center gap-2">
            {multi && (
              <a href="/" className="mr-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" title="All migrations">← all</a>
            )}
            <div className="size-5 rounded-md bg-brand" />
            <span className="font-semibold tracking-tight">parity</span>
            <Badge variant="outline" className={`gap-1.5 text-[10px] ${tone[0]}`}>
              <StatusDot status={st ?? "no-events"} active={(hub?.agents.length ?? 0) > 0} size="size-1.5" />
              {hub ? hub.runState.status : "…"}
            </Badge>
          </div>
          <nav className="ml-2 hidden items-center gap-0.5 rounded-lg bg-muted p-[3px] md:flex" aria-label="screens">
            {NAV.map(({ id, label, Icon }) => (
              <button key={id} type="button" onClick={() => setScreen(id)} data-active={screen === id} className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm">
                <Icon className="size-3.5" />
                {label}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            <div className="relative">
              <button type="button" onClick={() => setSiteOpen(!siteOpen)} aria-expanded={siteOpen} className="rounded-md px-1.5 py-1 hover:bg-accent hover:text-foreground">Ver site ▾</button>
              {siteOpen && (
                <div className="absolute right-0 top-8 z-40 w-72 rounded-xl border border-border bg-popover p-1 text-foreground shadow-xl" onMouseLeave={() => setSiteOpen(false)}>
                  {urls.prodUrl && <a className="block rounded-md px-2 py-1.5 hover:bg-accent" href={siteLink(urls.prodUrl)} target="_blank" rel="noreferrer">Produção <span className="font-mono text-[11px] text-muted-foreground">{new URL(urls.prodUrl).host}</span></a>}
                  {previews.length === 0 && <p className="px-2 py-1.5 text-muted-foreground">nenhum preview do candidato rodando agora</p>}
                  {previews.map((p) => p.up ? (
                    <a key={p.id} className="block rounded-md px-2 py-1.5 hover:bg-accent" href={siteLink(p.url)} target="_blank" rel="noreferrer">{p.label} <span className="font-mono text-[11px] text-muted-foreground">:{new URL(p.url).port}</span></a>
                  ) : (
                    <span key={p.id} className="block cursor-not-allowed rounded-md px-2 py-1.5 text-muted-foreground line-through">{p.label} <span className="no-underline">· parado</span></span>
                  ))}
                  {previews.length > 0 && !defaultPreview(previews) && <p className="px-2 py-1.5 text-muted-foreground">nenhum preview do candidato rodando agora</p>}
                </div>
              )}
            </div>
            <Button variant="ghost" size="icon-sm" onClick={() => void refreshAll()} title="Atualizar tudo agora" aria-label="Atualizar tudo agora">
              <RefreshCcw01 className={`size-4 ${spin ? "animate-spin" : ""}`} />
            </Button>
            <a href="/new" className="rounded-md px-1.5 py-1 hover:bg-accent hover:text-foreground">+ New</a>
            {plan?.source.prodUrl && <span className="hidden font-mono sm:inline">{new URL(plan.source.prodUrl).host}</span>}
            <Button variant="ghost" size="icon-sm" onClick={toggleTheme} title="Toggle theme">
              {dark ? <Sun className="size-4" /> : <Moon01 className="size-4" />}
            </Button>
          </div>
        </header>

        <main className="flex min-h-0 flex-1 flex-col overflow-auto">
          {screen === "overview" && desktop && <Dashboard hub={hub} plan={plan} library={library} events={events} questions={questions} onRefresh={refresh} onOpen={openLink} onComponents={(notSeen) => { location.hash = notSeen ? "lens=components&seen=no" : "lens=components"; setScreen("board"); }} />}
          {screen === "overview" && !desktop && <OverviewScreen hub={hub} plan={plan} library={library} events={events} questions={questions} onRefresh={refresh} onOpen={openLink} />}
          {screen === "board" && (
            <BoardScreen
              hub={hub}
              plan={plan}
              library={library}
              events={events}
              tasks={tasks}
              pages={pages}
              urls={urls}
              onOpenPage={openPage}
              onChanged={() => void refresh()}
              onSide={(c) => {
                setFocus(c.selector);
                openPage(c.pages[0] ?? page);
              }}
            />
          )}
          {screen === "side" && (
            <SideBySide prodUrl={urls.prodUrl} candUrl={cand?.url ?? null} previews={previews} candId={cand?.id ?? null} onCand={setCandId} onRescan={() => void refresh()} pages={pages} page={page} onPage={(p) => { setFocus(null); setPage(p); }} focus={focus} library={library} events={events} tasks={tasks} onTaskCreated={() => { void refresh(); setScreen("tasks"); }} />
          )}
          {screen === "tasks" && <TasksScreen tasks={tasks} hub={hub} library={library} pages={pages} onCreated={() => void refresh()} />}
          {screen === "activity" && <ActivityScreen events={events} />}
        </main>

        {/* Phone: the screens are tabs along the bottom, where a thumb is. */}
        <nav className="grid shrink-0 grid-cols-5 border-t border-border bg-background md:hidden" aria-label="screens">
          {NAV.map(({ id, label, Icon }) => (
            <button key={id} type="button" onClick={() => setScreen(id)} aria-current={screen === id ? "page" : undefined} className={`flex flex-col items-center gap-0.5 py-2 text-[9px] ${screen === id ? "text-foreground" : "text-muted-foreground"}`}>
              <Icon className="size-4" />
              {label.split(" ")[0]}
            </button>
          ))}
        </nav>
      </div>
    </TooltipProvider>
  );
}


/**
 * `/` with several migrations is the home grid; `/m/<id>/` (and `/` with a single migration) is
 * that migration's screens. Decided once, from the hub's own list, so the run screens never fetch
 * an unscoped route that does not exist.
 */
function Routed() {
  const scoped = /^\/m\/[^/]+/.test(location.pathname);
  const [list, setList] = useState<MigrationCard[] | null | "loading">("loading");
  useEffect(() => {
    void loadMigrations().then(setList);
  }, []);
  if (list === "loading") return null;
  const multi = Array.isArray(list) && list.length > 1;
  if (multi && !scoped) return <HomeScreen initial={list} />;
  return <RunApp multi={multi && scoped} />;
}

export function App() {
  return location.pathname === "/new" ? <Wizard /> : <Routed />;
}

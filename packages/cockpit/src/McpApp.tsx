import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { BoardScreen } from "./components/hub-board.tsx";
import { HomeScreen } from "./components/hub-home.tsx";
import { StatusDot, Empty } from "./components/hub-parts.tsx";
import { OverviewScreen } from "./components/hub-overview.tsx";
import { SessionsScreen } from "./components/hub-sessions.tsx";
import { QuestionCard } from "./components/hub-waiting.tsx";
import { TasksScreen } from "./components/hub-tasks.tsx";
import {
  type EventCursor,
  type HubEvent,
  type HubOverview,
  type LibComponent,
  type MigrationCard,
  type OwnerTask,
  type PlanOverview,
  type Question,
  type SessionsView,
  loadComponents,
  loadContext,
  loadHub,
  loadMigrations,
  loadNewEvents,
  loadPlanOverview,
  loadQuestions,
  loadSessions,
  loadTasks,
  tool,
} from "./lib/hub.ts";

type Bridge = { rpc: (m: string, p: unknown) => Promise<unknown> };
const SCREENS = [
  ["overview", "Overview"],
  ["board", "Board"],
  ["tasks", "Tasks"],
  ["sessions", "Sessions"],
  ["waiting", "Waiting on you"],
] as const;
type Screen = (typeof SCREENS)[number][0];

/** Free text beside the options: `ANSWER_QUESTION` takes either. */
function Waiting({ questions, onAnswered }: { questions: Question[]; onAnswered: () => void }) {
  const open = questions.filter((q) => q.status === "open");
  const [text, setText] = useState<Record<string, string>>({});
  // Not a <form>: a host's sandbox has no `allow-forms`, and a blocked submit does nothing, silently.
  const send = async (id: string) => {
    const answer = text[id]?.trim();
    if (!answer) return;
    await tool("ANSWER_QUESTION", { id, answer });
    setText((t) => ({ ...t, [id]: "" }));
    onAnswered();
  };
  if (!open.length) return <Empty>Nothing is waiting on you.</Empty>;
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3 p-3">
      {open.map((q) => (
        <div key={q.id} className="space-y-2">
          <ul><QuestionCard q={q} onAnswered={onAnswered} /></ul>
          <div className="flex gap-2">
            <input aria-label={`answer ${q.id}`} value={text[q.id] ?? ""} onChange={(e) => setText((t) => ({ ...t, [q.id]: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && void send(q.id)} placeholder="Or answer in your own words" className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
            <Button size="sm" onClick={() => void send(q.id)}>Answer</Button>
          </div>
        </div>
      ))}
    </div>
  );
}

function Run({ bridge, onBack }: { bridge: Bridge; onBack?: () => void }) {
  const [screen, setScreen] = useState<Screen>("overview");
  const [hub, setHub] = useState<HubOverview | null>(null);
  const [plan, setPlan] = useState<PlanOverview | null>(null);
  const [library, setLibrary] = useState<LibComponent[]>([]);
  const [events, setEvents] = useState<HubEvent[]>([]);
  const [tasks, setTasks] = useState<OwnerTask[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [urls, setUrls] = useState<{ prodUrl: string | null; candUrl: string | null }>({ prodUrl: null, candUrl: null });

  const [sessions, setSessions] = useState<SessionsView | null>(null);
  const [sessionsFailed, setSessionsFailed] = useState(false);
  // Counted by the polling below, so the Sessions screen reads on it and needs no timer of its own.
  const [reads, setReads] = useState(0);
  const [beat, setBeat] = useState(0);

  const [logError, setLogError] = useState(false);
  const cursor = useRef<EventCursor | undefined>(undefined);
  const running = useRef(false);

  const refresh = useCallback(async () => {
    const [h, p, lib, t, q] = await Promise.all([loadHub(), loadPlanOverview(), loadComponents(), loadTasks(), loadQuestions()]);
    setHub(h);
    running.current = (h?.agents.length ?? 0) > 0;
    setPlan(p);
    setLibrary(lib);
    setTasks(t);
    setQuestions(q);
    setReads((n) => n + 1);
  }, []);
  // The list carries every agent's events: only read while its screen is open.
  useEffect(() => {
    if (screen !== "sessions") return;
    let live = true;
    void loadSessions().then((s) => {
      if (!live) return;
      setSessions((prev) => s ?? prev);
      setSessionsFailed(!s);
    });
    return () => {
      live = false;
    };
  }, [screen, reads]);
  useEffect(() => {
    void loadContext().then((c) => c && setUrls({ prodUrl: c.prodUrl, candUrl: c.candUrl }));
  }, []);

  // Polling stands in for SSE. A tick asks only for the events after the cursor; the views are read
  // again when there are some, and every 30 s for what changes without an event.
  useEffect(() => {
    let turn = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let viewsAt = 0;
    const tick = async () => {
      clearTimeout(timer);
      const mine = ++turn; // a newer tick, or the unmount, makes this one's answer void
      if (document.hidden) return; // visibilitychange starts it again
      timer = setTimeout(tick, 60_000); // a host that never answers one call must not end the polling
      const r = await loadNewEvents(cursor.current);
      if (mine !== turn) return;
      setLogError(!r);
      setBeat((n) => n + 1);
      if (r) {
        cursor.current = r.cursor;
        if (r.replace) setEvents(r.items.slice(-4000));
        else if (r.items.length) setEvents((prev) => [...prev, ...r.items].slice(-4000));
      }
      if (!r || r.replace || r.items.length || Date.now() - viewsAt >= 30_000) {
        viewsAt = Date.now();
        await refresh();
        if (mine !== turn) return;
      }
      clearTimeout(timer);
      timer = setTimeout(tick, running.current ? 3_000 : 10_000);
    };
    const onVisibility = () => void tick();
    void tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      turn++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  // Iframes of external sites do not belong in a host view: pages open in the browser instead.
  const openPage = (p: string) => {
    const origin = urls.candUrl ?? urls.prodUrl;
    if (origin) void bridge.rpc("ui/open-link", { url: new URL(p, origin).href }).catch(() => {});
  };
  const st = hub?.runState.status ?? "no-events";
  const openQs = questions.filter((q) => q.status === "open").length;
  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-[720px] w-full flex-col overflow-hidden bg-background text-foreground">
        <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border px-3">
          {onBack && <button type="button" onClick={onBack} className="text-xs text-muted-foreground hover:text-foreground">← all</button>}
          <span className="font-semibold tracking-tight">parity</span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot status={st} active={(hub?.agents.length ?? 0) > 0} size="size-1.5" />
            {logError ? "could not read the event log" : hub ? st : "…"}
          </span>
          <nav className="ml-auto flex gap-0.5 rounded-lg bg-muted p-[3px]" aria-label="screens">
            {SCREENS.map(([id, label]) => (
              <button key={id} type="button" onClick={() => setScreen(id)} data-active={screen === id} className="rounded-md px-2.5 py-1 text-xs text-muted-foreground data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm">
                {label}
                {id === "waiting" && openQs > 0 && <span className="ml-1 rounded-full bg-warning/20 px-1.5 text-xs text-tone-warn">{openQs}</span>}
              </button>
            ))}
          </nav>
        </header>
        <main className="flex min-h-0 flex-1 flex-col overflow-auto">
          {screen === "overview" && <OverviewScreen hub={hub} plan={plan} library={library} events={events} questions={questions} onRefresh={refresh} />}
          {screen === "board" && (
            <BoardScreen plan={plan} library={library} events={events} tasks={tasks} pages={plan?.pages.map((p) => p.path) ?? []} urls={urls} onOpenPage={openPage} onChanged={() => void refresh()} onSide={(c) => openPage(c.pages[0] ?? "/")} />
          )}
          {screen === "tasks" && (
            <TasksScreen tasks={tasks} hub={hub} library={library} pages={plan?.pages.map((p) => p.path) ?? []} onCreated={() => void refresh()} />
          )}
          {screen === "sessions" && <SessionsScreen data={sessions} failed={sessionsFailed} stream="polling" runStatus={st} beat={beat} />}
          {screen === "waiting" && <Waiting questions={questions} onAnswered={() => void refresh()} />}
        </main>
      </div>
    </TooltipProvider>
  );
}

export function McpApp({ bridge, onMigration }: { bridge: Bridge; onMigration: (id: string | null) => void }) {
  // With several migrations the first call answers with the list; one tap chooses, then every call is scoped.
  const [list, setList] = useState<MigrationCard[] | null | "loading">("loading");
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    void loadMigrations().then(setList);
  }, []);
  if (list === "loading") return null;
  const pick = (id: string | null) => {
    onMigration(id);
    setPicked(id);
  };
  if (Array.isArray(list) && list.length > 1 && !picked) return <div className="p-3"><HomeScreen initial={list} onPick={pick} /></div>;
  return <Run bridge={bridge} onBack={Array.isArray(list) && list.length > 1 ? () => pick(null) : undefined} />;
}

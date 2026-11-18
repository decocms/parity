import { useCallback, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { BoardScreen } from "./components/hub-board.tsx";
import { HomeScreen } from "./components/hub-home.tsx";
import { StatusDot, Empty } from "./components/hub-parts.tsx";
import { OverviewScreen, QuestionCard } from "./components/hub-overview.tsx";
import { TasksScreen } from "./components/hub-tasks.tsx";
import {
  type HubEvent,
  type HubOverview,
  type LibComponent,
  type MigrationCard,
  type OwnerTask,
  type PlanOverview,
  type Question,
  addTask,
  loadComponents,
  loadContext,
  loadEvents,
  loadHub,
  loadMigrations,
  loadPlanOverview,
  loadQuestions,
  loadTasks,
  tool,
} from "./lib/hub.ts";

type Bridge = { rpc: (m: string, p: unknown) => Promise<unknown> };
const SCREENS = [
  ["overview", "Overview"],
  ["board", "Board"],
  ["tasks", "Tasks"],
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
          <QuestionCard q={q} onAnswered={onAnswered} />
          <div className="flex gap-2">
            <input aria-label={`answer ${q.id}`} value={text[q.id] ?? ""} onChange={(e) => setText((t) => ({ ...t, [q.id]: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && void send(q.id)} placeholder="Or answer in your own words" className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
            <Button size="sm" onClick={() => void send(q.id)}>Answer</Button>
          </div>
        </div>
      ))}
    </div>
  );
}

function NewTask({ onAdded }: { onAdded: () => void }) {
  const [text, setText] = useState("");
  const [msg, setMsg] = useState("");
  const send = async () => {
    if (!text.trim()) return;
    const r = await addTask({ text: text.trim() });
    setMsg("error" in r ? r.error : "Sent to the run.");
    if (!("error" in r)) {
      setText("");
      onAdded();
    }
  };
  return (
    <div className="mx-auto flex w-full max-w-3xl gap-2 p-3 pb-0">
      <input aria-label="new task" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void send()} maxLength={8000} placeholder="What should the run do?" className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
      <Button size="sm" onClick={() => void send()}>Send to the run</Button>
      {msg && <span role="status" className="self-center text-xs text-muted-foreground">{msg}</span>}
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

  // Polling stands in for SSE: one round of tool calls every 10 s, events included.
  const refresh = useCallback(async () => {
    const [h, p, lib, t, q, ev] = await Promise.all([loadHub(), loadPlanOverview(), loadComponents(), loadTasks(), loadQuestions(), loadEvents()]);
    setHub(h);
    setPlan(p);
    setLibrary(lib);
    setTasks(t);
    setQuestions(q);
    setEvents(ev);
  }, []);
  useEffect(() => {
    void loadContext().then((c) => c && setUrls({ prodUrl: c.prodUrl, candUrl: c.candUrl }));
    void refresh();
    const poll = setInterval(refresh, 10_000);
    return () => clearInterval(poll);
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
            {hub ? st : "…"}
          </span>
          <nav className="ml-auto flex gap-0.5 rounded-lg bg-muted p-[3px]" aria-label="screens">
            {SCREENS.map(([id, label]) => (
              <button key={id} type="button" onClick={() => setScreen(id)} data-active={screen === id} className="rounded-md px-2.5 py-1 text-xs text-muted-foreground data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm">
                {label}
                {id === "waiting" && openQs > 0 && <span className="ml-1 rounded-full bg-warning/20 px-1.5 text-[10px] text-warning">{openQs}</span>}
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
            <>
              <NewTask onAdded={() => void refresh()} />
              <TasksScreen tasks={tasks} />
            </>
          )}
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

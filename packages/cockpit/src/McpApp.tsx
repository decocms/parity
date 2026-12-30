import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { BoardScreen } from "./components/hub-board.tsx";
import { HomeScreen } from "./components/hub-home.tsx";
import { StatusDot, Empty } from "./components/hub-parts.tsx";
import { OverviewScreen } from "./components/hub-overview.tsx";
import { QuestionCard } from "./components/hub-waiting.tsx";
import { TasksScreen } from "./components/hub-tasks.tsx";
import {
  type HubEvent,
  type HubOverview,
  type LibComponent,
  type MigrationCard,
  type OwnerTask,
  type PlanOverview,
  type Question,
  loadComponents,
  loadContext,
  loadEvents,
  loadHub,
  loadPlanOverview,
  loadQuestions,
  loadTasks,
  pollHub,
  tool,
} from "./lib/hub.ts";
import { S } from "./lib/strings.ts";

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

function Run({ bridge, onBack, onRefused }: { bridge: Bridge; onBack?: () => void; onRefused: () => void }) {
  const [screen, setScreen] = useState<Screen>("overview");
  const [hub, setHub] = useState<HubOverview | null>(null);
  const [plan, setPlan] = useState<PlanOverview | null>(null);
  const [library, setLibrary] = useState<LibComponent[]>([]);
  const [events, setEvents] = useState<HubEvent[]>([]);
  const [tasks, setTasks] = useState<OwnerTask[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [urls, setUrls] = useState<{ prodUrl: string | null; candUrl: string | null }>({ prodUrl: null, candUrl: null });

  const [stale, setStale] = useState(false);
  const held = useRef({ hub: false, plan: false });

  // Polling stands in for SSE: one round of tool calls every 10 s, events included.
  const refresh = useCallback(async () => {
    const [h, p, lib, t, q, ev] = await Promise.all([pollHub(), loadPlanOverview(), loadComponents(), loadTasks(), loadQuestions(), loadEvents()]);
    // Nothing to keep yet, or the hub said no: this screen has no business staying up.
    if (h === "refused" || (!h && !held.current.hub)) return onRefused();
    // Any other failed read keeps what is on screen (and what is being typed in it) and says so. A run
    // without a plan has no plan overview to read, so that one only counts as failed once there was one.
    setStale(!h || !lib || !t || !q || (!p && held.current.plan));
    held.current = { hub: true, plan: held.current.plan || !!p };
    if (h) setHub(h);
    if (p) setPlan(p);
    if (lib) setLibrary(lib);
    if (t) setTasks(t);
    if (q) setQuestions(q);
    if (ev.length) setEvents(ev); // the log only grows: nothing where there was something is a failed read
  }, [onRefused]);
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
                {id === "waiting" && openQs > 0 && <span className="ml-1 rounded-full bg-warning/20 px-1.5 text-xs text-tone-warn">{openQs}</span>}
              </button>
            ))}
          </nav>
        </header>
        {stale && <p role="status" className="shrink-0 border-b border-border px-3 py-1 text-xs text-tone-bad">{S.mcp.stale}</p>}
        <main className="flex min-h-0 flex-1 flex-col overflow-auto">
          {screen === "overview" && <OverviewScreen hub={hub} plan={plan} library={library} events={events} questions={questions} onRefresh={refresh} />}
          {screen === "board" && (
            <BoardScreen plan={plan} library={library} events={events} tasks={tasks} pages={plan?.pages.map((p) => p.path) ?? []} urls={urls} onOpenPage={openPage} onChanged={() => void refresh()} onSide={(c) => openPage(c.pages[0] ?? "/")} />
          )}
          {screen === "tasks" && (
            <TasksScreen tasks={tasks} hub={hub} library={library} pages={plan?.pages.map((p) => p.path) ?? []} onCreated={() => void refresh()} />
          )}
          {screen === "waiting" && <Waiting questions={questions} onAnswered={() => void refresh()} />}
        </main>
      </div>
    </TooltipProvider>
  );
}

export function McpApp({ bridge, onMigration }: { bridge: Bridge; onMigration: (id: string | null) => void }) {
  // With several migrations the first call answers with the list; one tap chooses, then every call is scoped.
  const [list, setList] = useState<MigrationCard[] | "loading" | "refused">("loading");
  const [picked, setPicked] = useState<string | null>(null);
  const load = useCallback(async () => {
    const l = await tool<MigrationCard[]>("MIGRATIONS_LIST");
    if (!Array.isArray(l)) return setList("refused");
    // A single one is named too: unnamed, "the only migration" becomes another organization's when the session moves.
    if (l.length === 1) {
      onMigration(l[0]!.id);
      // Listed is not readable (a remote that is down): straight to its screen, that would bounce back here for ever.
      if (!(await loadHub())) return setList("refused");
    }
    setList(l);
  }, [onMigration]);
  useEffect(() => void load(), [load]);
  const refused = useCallback(() => {
    // The choice goes too: it may be of a migration this session no longer sees.
    onMigration(null);
    setPicked(null);
    setList("refused");
    void load();
  }, [onMigration, load]);
  useEffect(() => {
    if (list !== "refused") return;
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [list, load]);
  if (list === "loading") return <p className="p-6 text-sm text-muted-foreground">{S.loading}</p>;
  // A hub that people sign in to refuses every call that does not come from a browser with a session.
  if (list === "refused")
    return (
      <div role="alert" data-testid="refused" className="grid justify-items-start gap-2 bg-background p-6 text-foreground">
        <h1 className="text-base font-semibold">{S.mcp.refused}</h1>
        <p className="text-sm text-muted-foreground">{S.mcp.refusedText}</p>
        <Button size="sm" variant="outline" onClick={() => void load()}>{S.mcp.retry}</Button>
      </div>
    );
  const pick = (id: string | null) => {
    onMigration(id);
    setPicked(id);
  };
  if (list.length !== 1 && !picked) return <div className="p-3"><HomeScreen initial={list} onPick={pick} /></div>;
  return <Run bridge={bridge} onRefused={refused} onBack={list.length > 1 ? () => pick(null) : undefined} />;
}

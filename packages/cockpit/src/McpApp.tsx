import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { ActivityScreen } from "./components/hub-activity.tsx";
import { ApprovalsScreen, pendingApprovals } from "./components/hub-approvals.tsx";
import { AskHost, useAsk } from "./components/hub-ask.tsx";
import { BoardScreen } from "./components/hub-board.tsx";
import { CoverageSection } from "./components/hub-coverage.tsx";
import { ScoreChart, roundScores } from "./components/hub-dashboard.tsx";
import { GoLive } from "./components/hub-golive.tsx";
import { HomeScreen } from "./components/hub-home.tsx";
import { StatusDot, Empty, ReadFailed, Section, Skeleton } from "./components/hub-parts.tsx";
import { RoundCard } from "./components/hub-overview.tsx";
import { MigrationHome, useHome } from "./components/hub-migration-home.tsx";
import { PagesScreen } from "./components/hub-pages.tsx";
import { RoutesSection } from "./components/hub-routes.tsx";
import { SessionsScreen } from "./components/hub-sessions.tsx";
import { HostReads, TimePanel } from "./components/hub-time.tsx";
import { WhereSection } from "./components/hub-verdict.tsx";
import { QuestionCard } from "./components/hub-waiting.tsx";
import { TasksScreen } from "./components/hub-tasks.tsx";
import { type AppTarget, FAILED, LOADING, appTarget, readsOf } from "./lib/app-screens.ts";
import { eventWindow } from "../../parity/src/hub/event-window.ts";
import { S } from "./lib/strings.ts";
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
  loadNewEvents,
  loadPlanOverview,
  loadQuestions,
  loadSessions,
  loadTasks,
  pollHub,
  tool,
} from "./lib/hub.ts";
import { type Host, type HostContext, nextDisplayMode, takesContext } from "./lib/api.ts";

type Bridge = { rpc: (m: string, p: unknown) => Promise<unknown> };
/** `onContext`: what the host answered to a request, for the next render. */
type HostProps = { bridge: Bridge; host: Host; onContext: (c: HostContext) => void };
const SCREENS = [
  ["overview", "Overview"],
  ["board", "Board"],
  ["pages", "Pages"],
  ["rounds", "Rodadas"],
  ["golive", "Go-live"],
  ["tasks", "Tasks"],
  ["activity", "Activity"],
  ["sessions", "Sessions"],
  ["approvals", S.nav.approvals],
  ["waiting", "Waiting on you"],
] as const;
type Screen = (typeof SCREENS)[number][0];

/** Free text beside the options: `ANSWER_QUESTION` takes either. */
function Waiting({ questions, onAnswered }: { questions: Question[]; onAnswered: () => void }) {
  const open = questions.filter((q) => q.status === "open");
  const [text, setText] = useState<Record<string, string>>({});
  const [err, setErr] = useState<Record<string, string>>({});
  // Not a <form>: a host's sandbox has no `allow-forms`, and a blocked submit does nothing, silently.
  const send = async ({ id, revision }: Question) => {
    const answer = text[id]?.trim();
    if (!answer) return;
    const r = await tool<object>("ANSWER_QUESTION", { id, answer, revision });
    if ("error" in r) return setErr((e) => ({ ...e, [id]: String(r.error) }));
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
            <input aria-label={`answer ${q.id}`} value={text[q.id] ?? ""} onChange={(e) => setText((t) => ({ ...t, [q.id]: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && void send(q)} placeholder="Or answer in your own words" className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
            <Button size="sm" onClick={() => void send(q)}>Answer</Button>
          </div>
          {err[q.id] && <p role="alert" className="text-xs text-tone-bad">{err[q.id]}</p>}
        </div>
      ))}
    </div>
  );
}

/** The rounds as the browser's overview draws them. */
function Rounds({ hub }: { hub: HubOverview }) {
  return (
    <>
      <WhereSection hub={hub} />
      <Section title={S.section.scores}><ScoreChart pts={roundScores(hub)} /></Section>
      <Section title={S.section.rounds} right={`${hub.summaries.length}`}>
        {hub.summaries.length ? <div className="space-y-2">{hub.summaries.map((r) => <RoundCard key={r.round} s={r} />)}</div> : <Empty>{S.empty.noRound}</Empty>}
      </Section>
      <TimePanel hub={hub} />
    </>
  );
}

function DisplayModeButton({ bridge, host, onContext }: HostProps) {
  const to = nextDisplayMode(host);
  const [declined, setDeclined] = useState(false);
  if (!to) return null;
  const go = async () => {
    // The host answers with the mode it settled on, which may not be the one asked for.
    const r = (await bridge.rpc("ui/request-display-mode", { mode: to }).catch(() => null)) as { mode?: string } | null;
    setDeclined(r?.mode !== to);
    if (r?.mode) onContext({ displayMode: r.mode });
  };
  return (
    <button type="button" onClick={() => void go()} className="shrink-0 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
      {declined ? "The host declined" : to === "fullscreen" ? "Fullscreen" : "Exit fullscreen"}
    </button>
  );
}

function Run({ bridge, host, onContext, onBack, onRefused }: HostProps & { onBack?: () => void; onRefused: () => void }) {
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
  // When the polling below last let the open screen's panels read (HostReads), so they need no timer.
  const [panelsAt, setPanelsAt] = useState(0);
  const [answered, setAnswered] = useState(LOADING);
  // What a link asked its screen to open on; the nav opens a screen on nothing.
  const [start, setStart] = useState<AppTarget | null>(null);

  const [logError, setLogError] = useState<boolean | null>(null); // null = not read yet
  const cursor = useRef<EventCursor | undefined>(undefined);
  const running = useRef(false);
  const [stale, setStale] = useState(false);
  const held = useRef({ hub: false, plan: false, stale: false });

  const refresh = useCallback(async () => {
    const [h, p, lib, t, q] = await Promise.all([pollHub(), loadPlanOverview(), loadComponents(), loadTasks(), loadQuestions()]);
    // Nothing to keep yet, or the hub said no: this screen has no business staying up.
    if (h === "refused" || (!h && !held.current.hub)) return onRefused();
    // Any other failed read keeps what is on screen (and what is being typed in it) and says so. A run
    // without a plan has no plan overview to read, so that one only counts as failed once there was one.
    const failed = !h || !lib || !t || !q || (!p && held.current.plan);
    setStale(failed);
    held.current = { hub: true, plan: held.current.plan || !!p, stale: failed };
    if (h) {
      setHub(h);
      running.current = h.agents.length > 0;
    }
    if (p) setPlan(p);
    if (lib) setLibrary(lib);
    if (t) setTasks(t);
    if (q) setQuestions(q);
    // What THIS reading answered: a screen that would show an old "ready" says it could not read instead.
    setAnswered(readsOf(h, p, lib));
    setReads((n) => n + 1);
    // Readiness, coverage and time walk the run files: about every 30 s, not on every burst of events.
    const now = Date.now();
    setPanelsAt((at) => (now - at > 25_000 ? now : at));
  }, [onRefused]);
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
  // again when there are some, when the last reading failed, and every 30 s for what changes without an event.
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
        if (r.replace) setEvents(eventWindow(r.items, 4000));
        else if (r.items.length) setEvents((prev) => eventWindow([...prev, ...r.items], 4000));
      }
      if (!r || r.replace || r.items.length || held.current.stale || Date.now() - viewsAt >= 30_000) {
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

  // The first screen's card: in a host the run route is not there, so it reads the event log's status (homeState).
  const { ctl, home } = useHome({ name: urls.prodUrl ? new URL(urls.prodUrl).host : "A migração", hub: held.current.hub ? hub : answered.run === "failed" ? null : undefined, questions, questionsRead: answered.run !== "failed", events, eventsRead: logError === null ? "loading" : logError ? "failed" : "ok", onChanged: () => void refresh(), beat: reads });

  // Iframes of external sites do not belong in a host view: pages open in the browser instead.
  const origin = urls.candUrl ?? urls.prodUrl;
  const openPage = (p: string) => {
    if (origin) void bridge.rpc("ui/open-link", { url: new URL(p, origin).href }).catch(() => {});
  };
  const openLink = (link: string) => {
    // The list is below, on both screens that link to it.
    if (link === "coverage") return document.getElementById("coverage-list")?.scrollIntoView();
    const to = appTarget(link);
    if (!to) return;
    if (to.card) location.hash = `card=${encodeURIComponent(to.card)}`;
    setStart(to);
    setScreen(to.screen);
  };
  // The rounds and the pages' statuses are folded from the event log: without it "none yet" would be a guess.
  const at = logError ? FAILED : answered;
  const st = hub?.runState.status ?? "no-events";
  const badges: Partial<Record<Screen, number>> = { waiting: questions.filter((q) => q.status === "open").length, approvals: pendingApprovals(questions) };
  return (
    <TooltipProvider delayDuration={0}>
      <HostReads.Provider value={panelsAt}>
      <div className={`flex ${host.context.displayMode === "fullscreen" ? "h-dvh" : "h-[720px]"} w-full flex-col overflow-hidden bg-background text-foreground`}>
        <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border px-3">
          {onBack && <button type="button" onClick={onBack} className="text-xs text-muted-foreground hover:text-foreground">← all</button>}
          <span className="font-semibold tracking-tight">parity</span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot status={st} active={(hub?.agents.length ?? 0) > 0} size="size-1.5" />
            {logError ? "could not read the event log" : hub ? st : "…"}
          </span>
          <nav className="ml-auto flex min-w-0 gap-0.5 overflow-x-auto [scrollbar-width:none] rounded-lg bg-muted p-[3px]" aria-label="screens">
            {SCREENS.map(([id, label]) => (
              <button key={id} type="button" onClick={() => { setStart(null); setScreen(id); }} data-active={screen === id} className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs text-muted-foreground data-[active=true]:bg-background data-[active=true]:text-foreground data-[active=true]:shadow-sm">
                {label}
                {badges[id] ? <span className="ml-1 rounded-full bg-warning/20 px-1.5 text-xs text-tone-warn">{badges[id]}</span> : null}
              </button>
            ))}
          </nav>
          <DisplayModeButton bridge={bridge} host={host} onContext={onContext} />
        </header>
        {stale && <p role="status" className="shrink-0 border-b border-border px-3 py-1 text-xs text-tone-bad">{S.mcp.stale}</p>}
        <main className="flex min-h-0 flex-1 flex-col overflow-auto">
          {screen === "overview" && <MigrationHome home={home} ctl={ctl} hub={hub} plan={plan} library={library} events={events} eventsRead={logError === null ? "loading" : logError ? "failed" : "ok"} questions={questions} onRefresh={() => void refresh()} onOpen={openLink} />}
          {screen === "board" && (
            <BoardScreen hub={hub} start={start?.lens} read={at.plan} plan={plan} library={library} events={events} tasks={tasks} pages={plan?.pages.map((p) => p.path) ?? []} urls={urls} onOpenPage={openPage} onChanged={() => void refresh()} onSide={(c) => openPage(c.pages[0] ?? "/")} />
          )}
          {screen === "pages" && <PagesScreen plan={plan} library={library} events={events} hub={hub} read={at.plan} start={start?.sheet} onOpen={origin ? openPage : undefined} />}
          {(screen === "rounds" || screen === "golive") && (
            <div className="mx-auto w-full max-w-5xl space-y-3 p-3">
              {at.run === "loading" ? <Skeleton className="h-40" /> : !hub || at.run === "failed" ? <ReadFailed /> : screen === "rounds" ? <Rounds hub={hub} /> : (
                <>
                  <GoLive hub={hub} onOpen={openLink} />
                  <CoverageSection hub={hub} onOpen={openLink} />
                  <RoutesSection />
                </>
              )}
            </div>
          )}
          {screen === "tasks" && (
            <TasksScreen tasks={tasks} hub={hub} library={library} pages={plan?.pages.map((p) => p.path) ?? []} onCreated={() => void refresh()} />
          )}
          {screen === "activity" && <ActivityScreen events={events} read={logError === null ? "loading" : logError ? "failed" : "ok"} />}
          {screen === "sessions" && <SessionsScreen data={sessions} failed={sessionsFailed} stream="polling" runStatus={st} beat={beat} start={start?.step} />}
          {screen === "approvals" && <ApprovalsScreen beat={reads} onAnswered={() => void refresh()} onStep={(step) => { setStart({ screen: "sessions", step }); setScreen("sessions"); }} />}
          {screen === "waiting" && <Waiting questions={questions} onAnswered={() => void refresh()} />}
        </main>
      </div>
      </HostReads.Provider>
    </TooltipProvider>
  );
}

export function McpApp({ onMigration, ...props }: HostProps & { onMigration: (id: string | null) => void }) {
  // With several migrations the first call answers with the list; one tap chooses, then every call is scoped.
  const [list, setList] = useState<MigrationCard[] | "loading" | "refused">("loading");
  const [picked, setPicked] = useState<string | null>(null);
  const ask = useAsk(props.bridge.rpc);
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
  // What was asked about may be of an organization this session just left.
  useEffect(() => {
    if (list === "refused" && ask.on) ask.send("", null);
  }, [list, ask.on]);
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
    if (ask.on) ask.send("", null); // it belongs to the migration being left
    setPicked(id);
  };
  if (list.length !== 1 && !picked) return <div className="p-3"><HomeScreen initial={list} onPick={pick} /></div>;
  return (
    <AskHost.Provider value={takesContext(props.host) ? ask : null}>
      <Run {...props} onRefused={refused} onBack={list.length > 1 ? () => pick(null) : undefined} />
    </AskHost.Provider>
  );
}

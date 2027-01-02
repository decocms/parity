import { eventWindow } from "../../parity/src/hub/event-window.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, BarChart01, CheckCircle, ClockRewind, Columns03, Grid01, MessageChatCircle, Moon01, RefreshCcw01, Settings01, Signal01, SwitchHorizontal01, Sun, Users01, Zap } from "@untitledui/icons";
import { AuthGate } from "./components/auth-gate.tsx";
import { mayOperate, readOnly } from "./lib/session.ts";
import { DriftNow } from "./components/hub-drift.tsx";
import { GoldenAgain } from "./components/hub-golden-again.tsx";
import { CeilingNow } from "./components/hub-ceiling.tsx";
import { PlanNow } from "./components/hub-plan.tsx";
import { OpeningsNow } from "./components/hub-openings.tsx";
import { MeasureNow } from "./components/hub-measure.tsx";
import { ChatDrawer } from "./components/chat-drawer.tsx";
import { SettingsPage } from "./components/hub-settings.tsx";
import { usePoll } from "./components/hub-time.tsx";
import { needsWebhook } from "./lib/settings.ts";
import { MachineChips } from "./components/hub-machine.tsx";
import { Button } from "@ui/components/button.tsx";
import { TooltipProvider } from "@ui/components/tooltip.tsx";
import { ActivityScreen, HunterPanel } from "./components/hub-activity.tsx";
import { ApprovalsScreen, pendingApprovals } from "./components/hub-approvals.tsx";
import { BoardScreen } from "./components/hub-board.tsx";
import { HomeScreen } from "./components/hub-home.tsx";
import { Wizard } from "./components/hub-wizard.tsx";
import { GeneralChat } from "./components/hub-general-chat.tsx";
import { UsageHome } from "./components/hub-usage.tsx";
import { SessionKit, SessionsScreen } from "./components/hub-sessions.tsx";
import { CardAdmin, CardShots, RawHistory, historyRows } from "./components/hub-card-shots.tsx";
import { cardParts } from "./components/studio-card-detail.tsx";
import { LiveButton } from "./components/hub-live.tsx";
import { askKit } from "./components/hub-session-ask.tsx";
import { emptyNotes } from "./components/hub-empty.tsx";
import { PlanBoard, PortingNow } from "./components/plan-board.tsx";
import { RecordedLink, RecordedNow } from "./components/hub-recorded.tsx";
import { eventLabel, eventWords } from "./lib/event-words.ts";
import { HeaderRunButton, MigrationHome, useHome } from "./components/hub-migration-home.tsx";
import { openOverview } from "./components/hub-open-overview.tsx";
import { homeDot } from "./lib/open-overview.ts";
import { routeWords } from "./lib/home.ts";
import { StepLine } from "./components/hub-step-line.tsx";
import { AskCard } from "./components/hub-question.tsx";
import { AskedCard } from "./components/hub-waiting.tsx";
import { pausedAsWaiting, stepFailed, stepLeft, stepLine, stepPaused, stepRetry } from "./lib/step-line.ts";
import { EmptyNote, StatusChip, StatusDot, useDetailsDismiss } from "./components/hub-parts.tsx";
import { S } from "./lib/strings.ts";
import { cardWords, pickRootMigration } from "./lib/migrations.ts";
import { SideBySide } from "./components/hub-side.tsx";
import { flag, oneOf, readParam, text, withParam } from "./lib/url-state.ts";
import { readStored, useStoredState, useUrlState } from "./lib/use-url-state.ts";
import { TasksScreen } from "./components/hub-tasks.tsx";
import { ScenariosScreen } from "./components/hub-scenarios.tsx";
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
  loadSettings,
  loadStepProgress,
  defaultPreview,
  siteLink,
  type Preview,
  loadQuestions,
  loadTasks,
  lastSeq,
  subscribeEvents,
  type SessionsView,
  type StreamStatus,
  type AgentsReport,
  type UsageSummary,
  loadSessions,
  loadAgents,
  loadUsage,
  base,
} from "./lib/hub.ts";

const NAV = [
  { id: "overview", group: "migration", label: S.nav.overview, short: S.navShort.overview, Icon: Grid01 },
  { id: "sessions", group: "migration", label: S.nav.sessions, short: S.navShort.sessions, Icon: Users01 },
  { id: "approvals", group: "migration", label: S.nav.approvals, short: S.navShort.approvals, Icon: CheckCircle },
  { id: "board", group: "migration", label: S.nav.board, short: S.navShort.board, Icon: Columns03 },
  { id: "side", group: "migration", label: S.nav.side, short: S.navShort.side, Icon: SwitchHorizontal01 },
  { id: "scenarios", group: "migration", label: S.nav.scenarios, short: S.navShort.scenarios, Icon: Signal01 },
  { id: "tasks", group: "migration", label: S.nav.tasks, short: S.navShort.tasks, Icon: Zap },
  { id: "activity", group: "migration", label: S.nav.activity, short: S.navShort.activity, Icon: Activity },
  { id: "usage", group: "system", label: S.nav.usage, short: S.navShort.usage, Icon: BarChart01 },
] as const;
type Screen = (typeof NAV)[number]["id"];

// The screen lives in the URL (`?v=board`): a reload kept you on the overview, Back left the app,
// and no screen could be linked or shared. What each screen shows lives beside it (`?page=`, `?vp=`,
// `?lens=`… — lib/url-state.ts); the hash is only the board's open card, where Back closes it.
const SCREEN = oneOf(NAV.map((n) => n.id) as Screen[], "overview");
const screenFromUrl = (): Screen => readParam(location.search, "v", SCREEN);

// A personal preference, not part of a link. Applied before the first paint: index.html ships dark.
/** "Ver site": the site now on the air and the migrated one, said as the overview says them (web only). */
const SITE = { prod: "Site atual (no ar)", cand: "Site novo", none: "Site novo: ainda não existe", down: "Site novo: nenhum está no ar agora" };
// The card's pictures and history in words: web only, the MCP App has no room for them (studio-card-detail.tsx).
Object.assign(cardParts, { Shots: CardShots, rows: historyRows, Raw: RawHistory, Live: LiveButton });
const THEME_KEY = "parity.theme";
const THEME = oneOf(["dark", "light"] as const, "dark");
document.documentElement.classList.toggle("dark", THEME.parse(readStored(THEME_KEY)) === "dark");

function RunApp({ migrations, name }: { migrations: MigrationCard[] | null; name: string | null }) {
  const [theme, setTheme] = useStoredState(THEME_KEY, THEME);
  const dark = theme === "dark";
  const [screen, setScreenState] = useState<Screen>(screenFromUrl);
  const [chatOpen, setChatOpen] = useUrlState("chat", flag);
  // A screen change is the one Back step. `params` land in the same entry, so a link into a lens
  // (`lens=pages&sheet=/x`) is one push; `hash`, when given, replaces the board's open card.
  const setScreen = useCallback((s: Screen, params: Record<string, string | null> = {}, hash?: string) => {
    setScreenState(s);
    let href = withParam(location.href, "v", s === "overview" ? null : s);
    for (const [k, v] of Object.entries(params)) href = withParam(href, k, v);
    const u = new URL(href);
    if (hash !== undefined) u.hash = hash;
    if (u.href !== location.href) history.pushState(null, "", u);
  }, []);
  useEffect(() => {
    const on = () => setScreenState(screenFromUrl());
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  const [hub, setHub] = useState<HubOverview | null>(null);
  const [hubFailed, setHubFailed] = useState(false);
  const [plan, setPlan] = useState<PlanOverview | null>(null);
  const [library, setLibrary] = useState<LibComponent[]>([]);
  const [events, setEvents] = useState<HubEvent[]>([]);
  const [eventsRead, setEventsRead] = useState<"loading" | "failed" | "ok">("loading");
  const [tasks, setTasks] = useState<OwnerTask[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [questionsRead, setQuestionsRead] = useState(false);
  const [urls, setUrls] = useState<{ prodUrl: string | null; candUrl: string | null }>({ prodUrl: null, candUrl: null });
  // The side by side's page and candidate are in the URL: a reload or a pasted link opens on the
  // same comparison. A page the plan no longer has, or a stopped candidate, falls back below.
  const [urlPage, setPage] = useUrlState("page", text);
  const page = urlPage || "/";
  const [focus, setFocus] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [candId, setCandId] = useUrlState("cand", text);
  const [siteOpen, setSiteOpen] = useState(false);
  const [spin, setSpin] = useState(false);
  const [sessions, setSessions] = useState<SessionsView | null>(null);
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [agents, setAgents] = useState<AgentsReport | null>(null);
  const [stream, setStream] = useState<StreamStatus | null>(null);
  // Only `parity cockpit` has the pre-React page; the hub's context carries no path, so no link.
  const [legacy, setLegacy] = useState<string | null>(null);

  const openLink = (link: string) => {
    if (link.startsWith("card:")) setScreen("board", { lens: null }, `card=${encodeURIComponent(link.slice(5))}`);
    else if (link === "components") setScreen("board", { lens: "components", "comp.seen": null }, "");
    else if (link === "qa-checklist") setScreen("scenarios", { tab: "checklist" }, "");
    else if (link.startsWith("page:")) setScreen("board", { lens: "pages", sheet: link.slice(5) }, "");
    else if (link === "questions") document.getElementById("waiting-on-you")?.scrollIntoView();
    else if (link === "coverage") document.getElementById("coverage-list")?.scrollIntoView();
  };
  const refresh = useCallback(async () => {
    const [h, p, lib, t, q, pv, ss, u] = await Promise.all([loadHub(), loadPlanOverview(), loadComponents(), loadTasks(), loadQuestions(), loadPreviews(), loadSessions(), loadUsage()]);
    setSessions((prev) => ss ?? prev);
    setSessionsFailed(!ss);
    setUsage(u);
    setPreviews(pv?.previews ?? []);
    setHub(h);
    setHubFailed(!h);
    setPlan(p);
    setLibrary(lib ?? []);
    setTasks(t ?? []);
    setQuestions(q ?? []);
    setQuestionsRead(q !== null);
  }, []);

  // The Agentes table reads both logs whole: only fetched (and re-fetched on the poll) while the
  // usage screen is the one open.
  useEffect(() => {
    if (screen !== "usage") return;
    const load = () => void loadAgents().then(setAgents);
    load();
    const poll = setInterval(load, 10_000);
    return () => clearInterval(poll);
  }, [screen]);

  useEffect(() => {
    void loadContext().then((c) => {
      if (!c) return;
      setUrls({ prodUrl: c.prodUrl, candUrl: c.candUrl });
      setLegacy(c.legacy ?? null);
    });
    void refresh();
    const poll = setInterval(refresh, 10_000);
    return () => clearInterval(poll);
  }, [refresh]);

  // Backfill, then stream from its last seq: opening the stream first (or apart) loses whatever lands
  // in between. Live events append now (cards move at once); derived views re-read a moment later.
  const debounce = useRef<number | undefined>(undefined);
  const seen = useRef(0);
  useEffect(() => {
    let stop = () => {};
    let live = true;
    void loadEvents().then((backfill) => {
      if (!live) return;
      setEventsRead(backfill ? "ok" : "failed");
      setEvents(backfill ?? []);
      seen.current = lastSeq(backfill ?? []);
      stop = subscribeEvents((e) => {
        // A replay can overlap what we hold (a reconnect racing a refresh); the seq says which.
        if (typeof e.seq === "number") {
          if (e.seq <= seen.current) return;
          seen.current = e.seq;
        }
        setEvents((prev) => [...eventWindow(prev, 3999), e]);
        window.clearTimeout(debounce.current);
        debounce.current = window.setTimeout(refresh, 1500);
      }, seen.current, setStream);
    });
    return () => {
      live = false;
      stop();
    };
  }, [refresh]);

  useEffect(() => {
    const first = plan?.pages[0]?.path;
    if (first && !plan.pages.some((p) => p.path === page)) setPage(first);
  }, [plan, page, setPage]);

  // The chosen preview, while it exists; else the default. `--cand` shows up in the list as a candidate.
  const cand = previews.find((p) => p.id === candId && p.up) ?? defaultPreview(previews);
  const refreshAll = async () => {
    setSpin(true);
    await Promise.all([
      refresh(),
      loadEvents().then((ev) => {
        setEventsRead(ev ? "ok" : "failed");
        if (!ev) return;
        setEvents(ev);
        seen.current = Math.max(seen.current, lastSeq(ev));
      }),
    ]);
    setSpin(false);
  };
  const pages = plan?.pages.map((p) => p.path) ?? [];
  const st = hub?.runState.status;
  const store = name || (urls.prodUrl ? new URL(urls.prodUrl).host : "A migração");
  // `hub` is a new object on every refresh: the run and the contract are read again on the same beat.
  const { ctl, home } = useHome({ name: store, hub: hub ?? (hubFailed ? null : undefined), questions, questionsRead, events: pausedAsWaiting(events), eventsRead, onChanged: () => void refresh(), beat: hub });
  // What the running steps do now: read only while the first screen lists one, and not by an event (there is none).
  const stepsRun = screen === "overview" && (home.steps ?? []).some((s) => s.state === "running");
  const progress = usePoll(() => (stepsRun ? loadStepProgress() : Promise.resolve(null)), stepsRun, 3_000);
  const route = routeWords(hub?.state?.stack, hub?.state?.platform);
  const toggleTheme = () => {
    setTheme(dark ? "light" : "dark");
    document.documentElement.classList.toggle("dark", !dark);
  };
  // Live counts on the nav: subagents in flight (Sessions) and questions waiting on the owner (Overview).
  const badges: Partial<Record<Screen, number>> = {
    sessions: sessions?.running ?? 0,
    approvals: pendingApprovals(questions),
    overview: questions.filter((q) => q.status === "open").length,
  };
  // The owner has to KNOW the run needs them: a badge on one nav item went unnoticed for rounds.
  // A bar on every screen, the count in the tab title, and a browser notification on a new one.
  const openQ = badges.overview ?? 0;
  // Polled slowly: it only decides whether the bar offers to set up alerts.
  const settings = usePoll(loadSettings, 0, 60_000);
  const prevOpen = useRef<number | null>(null);
  const [notif, setNotif] = useState(() => (typeof Notification === "undefined" ? "unsupported" : Notification.permission));
  useEffect(() => {
    document.title = openQ ? `(${openQ}) parity` : "parity";
    const before = prevOpen.current;
    prevOpen.current = openQ;
    if (before !== null && openQ > before && notif === "granted") {
      // The newest question's own words: "1 pergunta esperando você" said nothing of what it is.
      const newest = questions.filter((q) => q.status === "open").at(-1)?.words;
      const body = newest ? `${newest.title}${newest.why ? ` — ${newest.why}` : ""}` : S.attention.bar(openQ);
      new Notification(S.attention.notifyTitle, { body, tag: "parity-questions" });
    }
  }, [openQ, notif, questions]);
  // Every question card of the web app is the one with words (`hub-question.tsx`), found by id in this list.
  const askCard = useCallback(
    (id: string, done: () => void, big?: boolean) => {
      const q = questions.find((x) => x.id === id);
      // Whoever may start the run: an answer that means "go on" starts it, as "Retomar" would (the same route).
      const goOn = !readOnly() && ctl.admin ? () => void ctl.start({ answer: true }) : undefined;
      return q ? <AskCard key={id} q={q} done={done} big={big} goOn={goOn} /> : null;
    },
    [questions, ctl],
  );
  const openPage = (p: string) => {
    setPage(p);
    setScreen("side");
  };

  const admin = readOnly() ? "" : ctl.admin;
  const kit = useMemo(() => askKit(admin), [admin]);
  const notes = useMemo(() => emptyNotes(events, st === "running"), [events, st]);

  return (
    <TooltipProvider delayDuration={0}>
      <SessionKit.Provider value={kit}>
      <CardAdmin.Provider value={admin}>
      <EmptyNote.Provider value={notes}>
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 sm:h-12 sm:flex-nowrap sm:px-4 sm:py-0">
          <div className="flex min-w-0 items-center gap-2">
            {migrations && <MigrationSwitch list={migrations} />}
            <div className="size-5 shrink-0 rounded-md bg-brand" title="parity" />
            {/* The store and where it goes, as the person says them: the state is the first screen's, never the raw status. */}
            {/* With several migrations the switch already names this one. */}
            {!migrations && <span className="max-w-[40vw] shrink-0 truncate font-semibold tracking-tight" data-testid="store-name">{store}</span>}
            {/* The route gives way first, whole in its title: the store's name and the machine's measures are what a person reads. */}
            {route && <span className="hidden min-w-0 truncate whitespace-nowrap text-xs text-muted-foreground lg:inline" title={route} data-testid="store-route">{route}</span>}
            <StatusChip tone={home.tone} dot={<StatusDot status={homeDot(home)} size="size-1.5" />}>
              {home.chip}
            </StatusChip>
            <HeaderRunButton ctl={ctl} home={home} />
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground sm:flex-nowrap">
            <MachineChips />
            <div className="relative">
              <button type="button" onClick={() => setSiteOpen(!siteOpen)} aria-expanded={siteOpen} className="whitespace-nowrap rounded-md px-1.5 py-1 hover:bg-accent hover:text-foreground"><span className="sm:hidden">Site ▾</span><span className="hidden sm:inline">Ver site ▾</span></button>
              {siteOpen && (
                <div className="site-menu absolute right-0 top-8 z-40 w-72 rounded-xl border border-border bg-popover p-1 text-foreground shadow-xl" onMouseLeave={() => setSiteOpen(false)}>
                  {/* Both open at the hub's address: each row, and the tab's title, says which site it is. */}
                  {urls.prodUrl && <a className="block rounded-md px-2 py-1.5 hover:bg-accent" href={siteLink(urls.prodUrl)} target="_blank" rel="noreferrer">{SITE.prod} <span className="font-mono text-xs text-muted-foreground">{new URL(urls.prodUrl).host}</span></a>}
                  {!defaultPreview(previews) && <p className="px-2 py-1.5 text-muted-foreground" data-testid="no-candidate">{previews.length ? SITE.down : SITE.none}</p>}
                  {previews.map((p) => p.up ? (
                    <a key={p.id} className="block rounded-md px-2 py-1.5 hover:bg-accent" href={siteLink(p.url)} target="_blank" rel="noreferrer">{SITE.cand} · {p.label} <span className="font-mono text-xs text-muted-foreground">:{new URL(p.url).port}</span></a>
                  ) : (
                    <span key={p.id} className="block cursor-not-allowed rounded-md px-2 py-1.5 text-muted-foreground line-through">{SITE.cand} · {p.label} <span className="no-underline">· parado</span></span>
                  ))}
                </div>
              )}
            </div>
            <Button variant="ghost" size="icon-sm" onClick={() => void refreshAll()} title={S.header.refresh} aria-label={S.header.refresh}>
              <RefreshCcw01 className={`size-4 ${spin ? "animate-spin" : ""}`} />
            </Button>
            <Button variant="outline" size="sm" onClick={() => setChatOpen(!chatOpen)} aria-expanded={chatOpen} aria-label={S.chat.link} className="gap-1.5">
              <MessageChatCircle className="size-4" />
              <span className="hidden sm:inline">{S.chat.link}</span>
            </Button>
            <a href="/settings" title={S.header.settings} aria-label={S.header.settings} className="flex items-center whitespace-nowrap rounded-md px-1.5 py-1 hover:bg-accent hover:text-foreground"><Settings01 className="size-4 sm:hidden" /><span className="hidden sm:inline">{S.header.settings}</span></a>
            {mayOperate() && <a href="/new" className="whitespace-nowrap rounded-md px-1.5 py-1 hover:bg-accent hover:text-foreground"><span className="sm:hidden">+</span><span className="hidden sm:inline">{S.header.newRun}</span></a>}
            <Button variant="ghost" size="icon-sm" onClick={toggleTheme} title={S.header.theme} aria-label={S.header.theme}>
              {dark ? <Sun className="size-4" /> : <Moon01 className="size-4" />}
            </Button>
          </div>
        </header>
        {/* On the first screen the questions are in its card, answerable there: the bar would say it twice. */}
        {openQ > 0 && screen !== "overview" && (
          <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-tone-warn/40 bg-tone-warn/15 px-3 py-2 text-sm sm:px-4">
            <span className="font-medium">{S.attention.bar(openQ)}</span>
            <span className="text-muted-foreground">{S.attention.why}</span>
            <span className="ml-auto flex items-center gap-2">
              {needsWebhook(settings) && (
                <a href="/settings" className="text-xs underline hover:text-foreground" title={S.attention.noWebhook}>{S.attention.configure}</a>
              )}
              {notif === "default" && (
                <Button variant="ghost" size="sm" onClick={() => void Notification.requestPermission().then(setNotif)}>{S.attention.enable}</Button>
              )}
              <Button size="sm" onClick={() => setScreen("overview")}>{S.attention.answer}</Button>
            </span>
          </div>
        )}

        <div className="flex min-h-0 flex-1">
        {/* md+: the screens as a sidebar in two groups, each with its live count. */}
        <nav className="hidden w-48 shrink-0 flex-col gap-4 overflow-auto border-r border-border p-2 md:flex" aria-label="screens">
          {/* The way to talk to the run, first: it was a small header link nobody found. */}
          <button type="button" onClick={() => setChatOpen(true)} className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-2 py-2 text-left text-sm hover:bg-accent">
            <MessageChatCircle className="size-4 text-brand" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{S.chat.navTitle}</span>
              <span className="block truncate text-xs text-muted-foreground">{S.chat.navHint}</span>
            </span>
          </button>
          {(["migration", "system"] as const).map((g) => (
            <div key={g}>
              <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.navGroup[g]}</div>
              {NAV.filter((n) => n.group === g).map(({ id, label, Icon }) => (
                <button key={id} type="button" onClick={() => setScreen(id)} aria-current={screen === id ? "page" : undefined} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent aria-[current=page]:bg-accent aria-[current=page]:text-foreground">
                  <Icon className="size-4" />
                  <span className="flex-1 text-left">{label}</span>
                  {badges[id] ? <span className="rounded-full bg-primary px-1.5 text-xs tabular-nums text-primary-foreground">{badges[id]}</span> : null}
                </button>
              ))}
            </div>
          ))}
          {legacy && (
            <div>
              <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{S.navGroup.legacy}</div>
              <a href={`${base()}${legacy}`} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent" title={S.nav.legacyTitle}>
                <ClockRewind className="size-4" />
                <span className="flex-1 text-left">{S.nav.legacy}</span>
              </a>
            </div>
          )}
        </nav>
        <main className="flex min-h-0 flex-1 flex-col overflow-auto">
          <AskedCard.Provider value={askCard}>
          {screen === "overview" && <MigrationHome porting={<PortingNow beat={events} />} home={home} ctl={ctl} hub={hub} plan={plan} library={library} events={events} eventsRead={eventsRead} questions={questions} onRefresh={refresh} onOpen={openLink} lineOf={(s) => <StepLine text={stepLine(s, events, progress)} left={stepLeft(s, progress)} note={stepPaused(s, events) ?? stepRetry(s, events) ?? stepFailed(s, events, questions)} more={s.id === "golden" && s.state !== "pending" ? <RecordedLink /> : undefined} />} measure={<><RecordedNow step={home.steps?.find((s) => s.id === "golden")} /><CeilingNow admin={readOnly() ? "" : ctl.admin} /><PlanNow admin={readOnly() ? "" : ctl.admin} /><OpeningsNow admin={readOnly() ? "" : ctl.admin} /><MeasureNow pages={pages} admin={readOnly() ? "" : ctl.admin} /><DriftNow admin={readOnly() ? "" : ctl.admin} /><GoldenAgain admin={readOnly() ? "" : ctl.admin} /></>} open={hub ? (ms) => openOverview({ hub, home, plan, library, events, questions, usage, onRefresh: refresh, onOpen: openLink, onComponents: () => openLink("components"), onUsage: () => setScreen("usage"), resume: readOnly() ? undefined : { go: () => (ctl.admin ? void ctl.start() : document.getElementById("waiting-on-you")?.scrollIntoView({ behavior: "smooth", block: "center" })), busy: ctl.busy !== null } }, ms) : undefined} />}
          {screen === "board" && (
            <BoardScreen
              work={PlanBoard}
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
            <SideBySide events={events} runStatus={st} prodUrl={urls.prodUrl} candUrl={cand?.url ?? null} previews={previews} candId={cand?.id ?? null} onCand={setCandId} onRescan={() => void refresh()} pages={pages} page={page} onPage={(p) => { setFocus(null); setPage(p); }} focus={focus} library={library} onTaskCreated={() => void refresh()} onOpenTasks={() => setScreen("tasks")} />
          )}
          {screen === "scenarios" && <ScenariosScreen pages={pages} admin={readOnly() ? "" : ctl.admin} setAdmin={readOnly() ? undefined : ctl.setAdmin} />}
          {screen === "tasks" && <TasksScreen tasks={tasks} hub={hub} library={library} pages={pages} onCreated={() => void refresh()} />}
          {screen === "activity" && <ActivityScreen events={events} read={eventsRead} words={eventWords} label={eventLabel}><HunterPanel /></ActivityScreen>}
          {screen === "sessions" && <SessionsScreen data={sessions} failed={sessionsFailed} stream={stream} runStatus={st ?? "no-events"} />}
          {/* `refresh` makes a new list each time: that is this screen's beat. */}
          {screen === "approvals" && <ApprovalsScreen beat={questions} onAnswered={() => void refresh()} onStep={(step) => setScreen("sessions", step)} />}
          {screen === "usage" && <UsageHome admin={readOnly() ? "" : ctl.admin} usage={usage} agents={agents} />}
          </AskedCard.Provider>
        </main>
        </div>

        {/* Phone: the screens are tabs along the bottom, where a thumb is. */}
        <nav className="grid shrink-0 border-t border-border bg-background md:hidden" style={{ gridTemplateColumns: `repeat(${NAV.length}, minmax(0, 1fr))` }} aria-label="screens">
          {NAV.map(({ id, short, Icon }) => (
            <button key={id} type="button" onClick={() => setScreen(id)} aria-current={screen === id ? "page" : undefined} className={`flex min-w-0 flex-col items-center gap-0.5 py-2 text-[11px] ${screen === id ? "text-foreground" : "text-muted-foreground"}`}>
              <span className="relative">
                <Icon className="size-4" />
                {badges[id] ? <span className="absolute -top-1.5 -right-2.5 rounded-full bg-primary px-1 text-[10px] leading-4 text-primary-foreground">{badges[id]}</span> : null}
              </span>
              <span className="w-full truncate px-0.5 text-center">{short}</span>
            </button>
          ))}
        </nav>
      </div>
      <ChatDrawer open={chatOpen} onClose={() => setChatOpen(false)} sessions={sessions} />
      </EmptyNote.Provider>
      </CardAdmin.Provider>
      </SessionKit.Provider>
    </TooltipProvider>
  );
}


/**
 * Every migration of the hub, one pick away from inside any of them; "all" is the home grid.
 * Links in a disclosure, not a <select> that navigates on change: arrow keys and typeahead fire
 * `change` on a closed select, so a keyboard user would be sent to the next migration on the first
 * keystroke (WCAG 3.2.2). Links also open in a new tab.
 */
function MigrationSwitch({ list }: { list: MigrationCard[] }) {
  const current = /^\/m\/([^/]+)/.exec(location.pathname)?.[1] ?? "";
  const here = list.find((m) => m.id === current);
  const item = "block truncate rounded px-2 py-1 hover:bg-accent";
  const ref = useDetailsDismiss();
  return (
    <details ref={ref} className="relative mr-1 text-xs">
      <summary title={S.header.allTitle} className="max-w-[40vw] cursor-pointer list-none truncate rounded-md border border-border bg-background px-2 py-1 text-foreground">
        {here ? here.name || here.id : `${S.header.all} (${list.length})`} ▾
      </summary>
      <nav aria-label={S.header.allTitle} className="absolute left-0 z-50 mt-1 w-72 rounded-md border border-border bg-popover p-1 shadow-md">
        <a href="/?todas" className={item}>{S.header.all} ({list.length})</a>
        {list.map((m) => {
          const w = cardWords(m);
          const label = `${m.name || m.id} · ${w.waitingYou ? S.home.waitingYou : (S.status[w.status] ?? w.status)}`;
          return m.reachable ? (
            <a key={m.id} href={`/m/${m.id}/`} aria-current={m.id === current ? "page" : undefined} className={`${item} ${m.id === current ? "font-semibold" : ""}`}>{label}</a>
          ) : (
            <span key={m.id} className={`${item} text-muted-foreground hover:bg-transparent`}>{label} · fora do ar</span>
          );
        })}
      </nav>
    </details>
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
  const multi = Array.isArray(list) && list.length > 1;
  // `/` opens the migration that is running; `/?todas` (the "all" link) is always the grid.
  const root = multi && !scoped && !location.search.includes("todas") ? pickRootMigration(list) : null;
  useEffect(() => {
    if (root) location.replace(`/m/${root.id}/`);
  }, [root]);
  // A blank page for the seconds the list takes read as a broken hub.
  if (list === "loading" || root) return <p className="p-6 text-sm text-muted-foreground">{S.loading}</p>;
  // A hub with no migration yet opens on the form that makes the first one, for whoever may start one; the rest
  // get the empty grid. A list that could not be read is not an empty one: that stays the grid, which says so.
  if (!scoped && Array.isArray(list) && list.length === 0 && mayOperate()) return <Wizard />;
  if (!scoped && Array.isArray(list) && list.length !== 1) return <HomeScreen initial={list} />;
  const id = /^\/m\/([^/]+)/.exec(location.pathname)?.[1];
  const here = Array.isArray(list) ? (list.find((m) => m.id === id) ?? (list.length === 1 ? list[0] : undefined)) : undefined;
  return <RunApp migrations={multi && scoped ? list : null} name={here?.name || null} />;
}

export function App() {
  return <AuthGate><Page /></AuthGate>;
}

function Page() {
  if (location.pathname === "/chat") return <GeneralChat />;
  if (location.pathname === "/settings") return <SettingsPage />;
  return location.pathname === "/new" ? <Wizard /> : <Routed />;
}

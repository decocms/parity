/**
 * The open overview, around the state card (`MigrationHome`'s `open` slot): the three questions a person opens the
 * hub to ask, then the numbers, the milestones and the go-live list, then how it went over the rounds. They used to be
 * behind "Detalhes", closed, which is where nobody looked.
 *
 * Web app only: the MCP App's bundle has no room for it (`tests/hub/app-bundle.test.ts`), so its text lives here and
 * not in `strings.ts`. A panel with nothing measured yet is not drawn: on the first day the screen would otherwise be
 * a wall of dashes.
 */
import { useMemo, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { agoText } from "../lib/accounts.ts";
import { componentSeries } from "../lib/component-series.ts";
import type { HomeState } from "../lib/home.ts";
import { type HubEvent, type HubOverview, type LibComponent, type MilestonesReport, type PlanOverview, type Question, type UsageSummary, pendingTasks } from "../lib/hub.ts";
import { libraryRows, measureComponents } from "../lib/progress.ts";
import { S } from "../lib/strings.ts";
import { Q, blockAnswer, homeDot, nothingNeeded } from "../lib/open-overview.ts";
import { buildVerdict, scoreOf } from "../lib/verdict.ts";
import { agentName } from "./agent-avatar.tsx";
import { coverageSegments } from "./hub-coverage.tsx";
import { Big, ComponentsChart, ScoreChart, Sub, Tile, fmtTokens, fmtUsd, roundScores } from "./hub-dashboard.tsx";
import { BudgetDialog, GoLive } from "./hub-golive.tsx";
import { Elapsed, Num, Section, SplitBar, StatusDot } from "./hub-parts.tsx";
import { MilestonesPanel } from "./hub-time.tsx";
import { WhereSection } from "./hub-verdict.tsx";


const hhmm = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : null);

function Cell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 p-4 sm:p-5" role="group" aria-label={title}>
      <div className="font-mono text-xs uppercase tracking-widest text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}
const Head = ({ children }: { children: React.ReactNode }) => <div className="mt-1.5 text-xl font-semibold leading-tight tracking-tight sm:text-2xl">{children}</div>;
const Line = ({ children }: { children: React.ReactNode }) => <p className="mt-2 text-sm text-muted-foreground">{children}</p>;

/**
 * "Está rodando?" comes from the card's own reading (`homeState`), so the two never disagree; during the setup it names
 * the step that runs, never the raw phase (the record says "reconcile" while the store is being recorded).
 * "O que me bloqueia?" says "nada" only where `homeState` would: a run that runs with no open question.
 */
/**
 * `resume`: the run's start, given to whoever may operate: the cell that says "Retomar é com você" then has the
 * button. Without the admin token typed yet it takes the person to the card, where the token is asked.
 */
export type ResumeControl = { go: () => void; busy: boolean };
export function ThreeQuestions({ hub, home, questions, ms, onRefresh, resume }: { hub: HubOverview; home: HomeState; questions: Question[]; ms: MilestonesReport | null | undefined; onRefresh: () => void; resume?: ResumeControl }) {
  const [dialog, setDialog] = useState(false);
  const open = questions.filter((q) => q.status === "open").length;
  const v = buildVerdict(hub, open, ms);
  const b = hub.state?.budget;
  const raised = hub.budgetRequest;
  const steps = home.steps ?? [];
  const now = steps.findIndex((s) => s.state === "running");
  const last = hhmm(hub.runState.lastEventAt);
  const live = home.kind === "working" || home.kind === "setting-up";
  const budgetOut = v.blockers.some((x) => x.kind === "budget");
  const a = home.action;
  // The card's own button, here too: the cell names it, and a person reads this cell first.
  const starts = !!resume && !!a && (a.do === "resume" || a.do === "start") && !("disabled" in a && a.disabled) && !open;

  const block = blockAnswer(home, v, open, ((w) => (w && w.code !== "agent" && w.code !== "unknown" ? w.title : undefined))(questions.find((q) => q.status === "open")?.words));

  const eta = v.eta;
  const etaHead = eta.kind === "range" || eta.kind === "done" ? eta.text : eta.kind === "loading" ? eta.qualifier : Q.noEta;
  const etaSub = eta.kind === "range" ? `${eta.qualifier}${eta.batches ? ` ${eta.batches}.` : ""}` : eta.kind === "none" ? (home.kind === "setting-up" ? Q.noEtaSetup : eta.qualifier) : null;
  const ring = home.tone === "bad" || home.tone === "warn" ? "border-warning/50" : "border-border";
  return (
    <section aria-label={Q.aria} data-testid="three-questions" className={`grid grid-cols-1 divide-y divide-border overflow-hidden rounded-xl border bg-card lg:grid-cols-3 lg:divide-x lg:divide-y-0 ${ring}`}>
      <Cell title={Q.running}>
        <Head>
          <span className="flex items-center gap-2.5">
            <StatusDot status={homeDot(home)} active={live && hub.agents.length > 0} size="size-3" />
            {home.chip.charAt(0).toUpperCase() + home.chip.slice(1)}
          </span>
        </Head>
        <Line>
          {now >= 0 && hub.state?.phase === "porting" && steps[now]!.id === "golden" ? (
            <>
              {Q.beside[0]}
              <Elapsed since={steps[now]!.startedAt} />
              {Q.beside[1]}
            </>
          ) : now >= 0 && (
            <>
              {Q.step(now + 1, steps.length, steps[now]!.label)}
              <Elapsed since={steps[now]!.startedAt} />.{" "}
            </>
          )}
          {home.kind === "working" && typeof hub.state?.round === "number" && <>{Q.round(hub.state.round)} </>}
          {last && Q.lastEvent(last)}
        </Line>
      </Cell>
      <Cell title={Q.blocks}>
        <Head>{block.head}</Head>
        {block.sub && <Line>{block.sub}</Line>}
        {raised?.status === "applied" && Date.now() - Date.parse(raised.ts) < 3_600_000 && <Line>{Q.raised(raised.fixRounds, agoText(raised.ts))}</Line>}
        {(block.answer || starts || (b?.fixRounds && (budgetOut || home.kind === "working"))) && (
          <div className="mt-3 flex flex-wrap gap-2">
            {starts && a && resume && <Button variant="brand" data-tap data-testid="blocks-action" disabled={resume.busy} onClick={resume.go}>{a.label}</Button>}
            {block.answer && <Button variant="brand" data-tap onClick={() => document.getElementById("waiting-on-you")?.scrollIntoView({ behavior: "smooth", block: "center" })}>{Q.answer}</Button>}
            {/* Reachable while the rounds run, so the owner extends before the budget is spent; loud only once it is. */}
            {b?.fixRounds && (budgetOut || home.kind === "working") ? <Button variant={budgetOut && !block.answer ? "brand" : "outline"} data-tap onClick={() => setDialog(true)}>{Q.raise}</Button> : null}
          </div>
        )}
      </Cell>
      <Cell title={Q.eta}>
        <Head>{etaHead}</Head>
        {etaSub && <Line>{etaSub}</Line>}
        {v.score && (
          <Line>
            {Q.score} <b className="font-mono text-foreground">{v.score.value}</b>
            {v.score.delta !== null && <> ({v.score.delta >= 0 ? "+" : ""}{v.score.delta})</>}
          </Line>
        )}
      </Cell>
      {dialog && b?.fixRounds ? <BudgetDialog used={b.used ?? 0} total={b.fixRounds} onClose={() => setDialog(false)} onDone={onRefresh} /> : null}
    </section>
  );
}

/** The numbers a person checks, one tile each. A tile with nothing to count yet (no score, no coverage, no round) is left out. */
function Tiles({ hub, home, plan, comps, nQuestions, usage, onComponents, onUsage }: {
  hub: HubOverview;
  home: HomeState;
  plan: PlanOverview | null;
  comps: ReturnType<typeof libraryRows>;
  nQuestions: number;
  usage: UsageSummary | null;
  onComponents?: () => void;
  onUsage?: () => void;
}) {
  const measure = measureComponents(comps);
  const s = hub.state;
  const b = s?.budget;
  const rec = scoreOf(hub, hub.scores.map((x) => x.score).filter((n): n is number => typeof n === "number"));
  const by = plan?.progress?.pages.byStatus ?? {};
  const total = plan?.progress?.pages.total ?? 0;
  const done = (by.done ?? 0) + (by.skipped ?? 0);
  const left = Math.max(0, total - done - (by.code ?? 0));
  const cov = hub.coverage;
  const p = cov && !cov.inconclusive && cov.pages?.total ? cov.pages : null;
  const findings = hub.counts.findings;
  const nFindings = findings ? Object.values(findings).reduce((x, y) => x + y, 0) : null;
  const names = [...new Set(hub.agents.map((x) => agentName(x.agent)))];
  const pend = pendingTasks(hub.counts.tasks);
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))]" data-testid="overview-tiles" aria-label={Q.tiles}>
      {rec && (
        <Tile label={S.tile.score} tip={S.tip.score}>
          <Big><Num value={rec.value} /></Big>
          {rec.delta != null && <Sub>{rec.delta >= 0 ? "+" : ""}{rec.delta}</Sub>}
        </Tile>
      )}
      {typeof s?.round === "number" && (
        <Tile label={S.tile.round} tip={S.tip.round}>
          <Big>{s.round}</Big>
          <Sub>{b?.fixRounds ? S.sub.budget(b.used ?? 0, b.fixRounds) : S.sub.noBudget}</Sub>
        </Tile>
      )}
      {measure.inUse > 0 && (
        <Tile label={S.tile.components} tip={S.tip.components} onClick={onComponents}>
          <Big>{measure.pct === null ? "—" : <><Num value={measure.pct} />%</>}</Big>
          <Sub>{measure.segments.identical} {S.sub.identical} · {measure.segments.unmeasured} {S.sub.unmeasured} · {measure.segments.differs} {S.sub.differs} · de {measure.inUse} {S.sub.ofInUse}</Sub>
          {measure.notSeen > 0 && <Sub><span className="text-tone-warn">{Q.notSeen(measure.notSeen)}</span></Sub>}
        </Tile>
      )}
      {total > 0 && (
        <Tile label={S.tile.pages}>
          <Big><Num value={(done / total) * 100} />%</Big>
          <Sub>{Q.pages(done, by.code ?? 0, left)}</Sub>
        </Tile>
      )}
      {p && (
        <Tile label={S.tile.coverage} tip={S.tip.coverage}>
          <Big><Num value={(p.covered / p.total) * 100} />%</Big>
          <Sub>{Q.coverage(p)}</Sub>
          <div className="mt-auto"><SplitBar total={p.total} segments={coverageSegments(p).map((x) => ({ ...x, label: "" }))} /></div>
        </Tile>
      )}
      <Tile label={S.tile.waiting} ring={nQuestions || !nothingNeeded(home) ? "border-warning/50" : undefined}>
        <Big><Num value={nQuestions} /></Big>
        <Sub>{nQuestions ? S.sub.openQuestions : nothingNeeded(home) ? S.sub.nothingNeedsYou : Q.noQuestion(home.action?.do)}</Sub>
      </Tile>
      <Tile label={S.tile.ownerTasks}>
        <Big><Num value={pend} /></Big>
        <Sub>{pend ? "" : S.sub.noneOpen}{hub.counts.queue ? `${pend ? "" : " · "}${hub.counts.queue} ${S.sub.queue}` : ""}</Sub>
      </Tile>
      {nFindings !== null && findings && (
        <Tile label={S.tile.findings} tip={S.tip.queue}>
          <Big><Num value={nFindings} /></Big>
          <Sub>{Q.findings(findings) || S.sub.noneOpen}</Sub>
        </Tile>
      )}
      {usage?.calls ? (
        <Tile label={S.tile.llm} tip={S.usage.scope} onClick={onUsage}>
          <Big>{usage.tokens == null ? "—" : fmtTokens(usage.tokens)}</Big>
          <Sub>{Q.llm(usage.costUsd == null ? Q.costUnmeasured : fmtUsd(usage.costUsd), usage.calls)}</Sub>
        </Tile>
      ) : null}
      <Tile label={S.tile.agents}>
        <Big><Num value={hub.agents.length} /></Big>
        <Sub>{names.join(", ") || S.sub.noneRunning}</Sub>
      </Tile>
    </div>
  );
}

export interface OpenProps {
  hub: HubOverview;
  home: HomeState;
  plan: PlanOverview | null;
  library: LibComponent[];
  events: HubEvent[];
  questions: Question[];
  usage: UsageSummary | null;
  onRefresh: () => void;
  onOpen?: (link: string) => void;
  onComponents?: () => void;
  onUsage?: () => void;
  resume?: ResumeControl;
}

/** What `MigrationHome` draws where: `top` above the card, `mid` under it, `end` after "Quanto já foi feito". */
export function openOverview(o: OpenProps, ms: MilestonesReport | null | undefined) {
  return {
    top: <ThreeQuestions hub={o.hub} home={o.home} questions={o.questions} ms={ms} onRefresh={o.onRefresh} resume={o.resume} />,
    mid: <OpenMid {...o} ms={ms} />,
    end: <OpenHistory hub={o.hub} library={o.library} events={o.events} />,
    hint: "contrato, capacidades, rotas, rodadas e atividade",
  };
}

function OpenMid(o: OpenProps & { ms: MilestonesReport | null | undefined }) {
  const comps = useMemo(() => libraryRows(o.library, o.events), [o.library, o.events]);
  const nQuestions = o.questions.filter((q) => q.status === "open").length;
  const early = o.home.kind === "setting-up" || o.home.kind === "not-started";
  return (
    <>
      {/* The loop once the setup is over; during it the card's steps are the answer, and the phases say nothing more. */}
      {o.hub.loop?.setup.done && <WhereSection hub={o.hub} />}
      <Tiles hub={o.hub} home={o.home} plan={o.plan} comps={comps} nQuestions={nQuestions} usage={o.usage} onComponents={o.onComponents} onUsage={o.onUsage} />
      {o.ms && o.ms.milestones.length > 0 && <MilestonesPanel data={o.ms} />}
      {early ? <EarlyGoLive hub={o.hub} onOpen={o.onOpen} /> : <GoLive hub={o.hub} onOpen={o.onOpen} />}
    </>
  );
}

/**
 * Before the pages are ported every item is "never ran" or "nothing compared yet", which is the truth and not news: a
 * dozen rows of it pushed the rest of the screen down. One line, and the list one click away.
 */
function EarlyGoLive({ hub, onOpen }: { hub: HubOverview; onOpen?: (link: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="rounded-xl border border-border bg-card" data-testid="golive-early" onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer px-4 py-3 text-sm">
        <span className="font-semibold">{S.ready.title}</span> <span className="text-muted-foreground">{Q.goLiveEarly}</span>
      </summary>
      {open && <div className="border-t border-border p-3"><GoLive hub={hub} onOpen={onOpen} /></div>}
    </details>
  );
}

/** Score over the rounds and components by status over time: drawn once there is a line to draw. */
function OpenHistory({ hub, library, events }: { hub: HubOverview; library: LibComponent[]; events: HubEvent[] }) {
  const comps = useMemo(() => libraryRows(library, events), [library, events]);
  const measure = useMemo(() => measureComponents(comps), [comps]);
  const series = useMemo(() => componentSeries(comps, events), [comps, events]);
  const scores = roundScores(hub);
  // All still to start is a flat bar with one colour: the tile above already says it.
  const moved = comps.some((c) => c.status !== "pending");
  if (scores.length < 2 && !moved) return null;
  return (
    <>
      {scores.length >= 2 && (
        <Section title={S.section.scores}>
          <ScoreChart pts={scores} />
        </Section>
      )}
      {moved && (
        <Section title={S.section.compOverTime} right={S.total(measure.total)}>
          <ComponentsChart series={series} total={measure.total} measure={measure} />
        </Section>
      )}
    </>
  );
}

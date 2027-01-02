import { Button } from "@ui/components/button.tsx";
/**
 * The first screen of a migration (#1075), one layout from 390 px to a wide desktop. In this order: what is
 * happening now and the one thing to do (the state card), how much is done (the store's % and the table of pages),
 * what it is doing now, what it cost and how long it took. Everything else is in "Detalhes", closed, and mounted
 * only when opened (its panels read on their own). A panel with nothing to say is not drawn.
 *
 * What the card says comes from `homeState` (lib/home.ts), a pure function the tests pin. This file draws it.
 */
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { componentSeries } from "../lib/component-series.ts";
import {
  type HomeState,
  type SetupStep,
  contractSummary,
  homeState,
  itemWord,
  pageRows,
  refusalWords,
  runningWorkers,
  valueWords,
} from "../lib/home.ts";
import {
  type ContractRead,
  type CostRead,
  type HubEvent,
  type HubOverview,
  type LibComponent,
  type PlanOverview,
  type Question,
  type RunRead,
  confirmContract,
  inHost,
  loadContract,
  loadCost,
  loadInventory,
  loadRun,
  loadTime,
  runAction,
  tool,
} from "../lib/hub.ts";
import { libraryRows, measureComponents } from "../lib/progress.ts";
import { adminSeed, asksAdminToken, readOnly } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { fmtDur } from "../lib/time.ts";
import { buildVerdict, scoreOf } from "../lib/verdict.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { AppsBlock } from "./hub-apps.tsx";
import { CapabilitiesSection } from "./hub-capabilities.tsx";
import { CoverageSection } from "./hub-coverage.tsx";
import { ActivityTable, ComponentsChart, ScoreChart, roundScores } from "./hub-dashboard.tsx";
import { BudgetDialog, GoLive } from "./hub-golive.tsx";
import { JoinedWorkers } from "./hub-joined-workers.tsx";
import { NowAgents, RoundCard } from "./hub-overview.tsx";
import { Elapsed, Section, Skeleton, StatusChip } from "./hub-parts.tsx";
import { RoutesSection } from "./hub-routes.tsx";
import { MilestonesPanel, useMilestones, usePoll } from "./hub-time.tsx";
import { WhereSection } from "./hub-verdict.tsx";
import { AskedCard, ClientNote, QuestionCard } from "./hub-waiting.tsx";
import { LaunchNote } from "./hub-wizard.tsx";

// Set by the one-file App's build (vite.config.mcp.ts): a host has no list of joined computers, so it carries no code for one.
declare const __MCP__: boolean | undefined;

const M = S.mig;

// ── the run's controls, shared by the header and the card ──────────────────────────────────────

export interface RunControl {
  run: RunRead | null | undefined;
  contract: ContractRead | null | undefined;
  busy: "start" | "pause" | null;
  /** The server's refusal, in its words: shown behind "motivo técnico", with a sentence in Portuguese. */
  error: string | null;
  fix: "accounts" | null;
  /** The refused start was the one an answer asked for: the card says the answer still counts. */
  answered: boolean;
  admin: string;
  setAdmin: (s: string) => void;
  /** `answer`: started because an answer meant "go on" (`goOn`): it confirms no contract on the way. */
  start: (o?: { answer?: boolean }) => Promise<void>;
  pause: () => Promise<void>;
  reload: () => void;
}

/** Reads the run and the contract, and starts or pauses the run: "Começar" is the form's one click (confirm, then start). */
export function useRunControl(onChanged: () => void, beat: unknown): RunControl {
  const [run, setRun] = useState<RunRead | null | undefined>(undefined);
  const [contract, setContract] = useState<ContractRead | null | undefined>(undefined);
  const [busy, setBusy] = useState<RunControl["busy"]>(null);
  const [error, setError] = useState<string | null>(null);
  const [fix, setFix] = useState<"accounts" | null>(null);
  const [answered, setAnswered] = useState(false);
  const [admin, setAdmin] = useState(() => adminSeed());
  const reload = useCallback(() => {
    // An MCP host has neither route: the card falls back to the event log's status (homeState), never to "idle".
    if (inHost()) {
      setRun(null);
      setContract(null);
      return;
    }
    void loadRun().then(setRun);
    void loadContract().then(setContract);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `beat` is the screen's poll, on purpose
  useEffect(reload, [reload, beat]);
  const start = async (o: { answer?: boolean } = {}) => {
    setBusy("start");
    setError(null);
    // The same two calls the form's one click makes (`start: true`), with their own checks on the server.
    if (!o.answer && contract?.state === "unconfirmed") {
      const c = await confirmContract(admin, contract.revision);
      if ("error" in c) {
        setBusy(null);
        setError(c.error);
        return reload();
      }
    }
    const r = await runAction("start", admin);
    // After an answer, a run someone else started meanwhile is what the answer asked for, not a refusal.
    const error = o.answer && r.error && /already runs in this hub/.test(r.error) ? null : (r.error ?? null);
    setBusy(null);
    setError(error);
    setAnswered(Boolean(o.answer && error));
    setFix(r.fix ?? null);
    reload();
    onChanged();
  };
  const pause = async () => {
    setBusy("pause");
    const r = await runAction("pause", admin);
    setBusy(null);
    setError(r.error ?? null);
    setAnswered(false);
    reload();
    onChanged();
  };
  return { run, contract, busy, error, fix, answered, admin, setAdmin, start, pause, reload };
}

/** Pausar / Retomar in the header: pause while it runs here; resume only where the card's own action is to resume. */
export function HeaderRunButton({ ctl, home }: { ctl: RunControl; home: HomeState }) {
  if (inHost() || readOnly() || !ctl.admin) return null;
  const live = ctl.run?.state === "running" || ctl.run?.state === "limit";
  if (live && ctl.run?.inHub)
    return (
      <Button
        variant="outline"
        size="sm"
        disabled={ctl.busy !== null}
        onClick={() => void ctl.pause()}
      >
        {ctl.busy === "pause" ? M.pausing : M.pause}
      </Button>
    );
  if (home.action?.do === "resume" && !home.action.disabled)
    return (
      <Button
        variant="outline"
        size="sm"
        disabled={ctl.busy !== null}
        onClick={() => void ctl.start()}
      >
        {ctl.busy === "start" ? M.resuming : M.resume}
      </Button>
    );
  return null;
}

// ── the state card ─────────────────────────────────────────────────────────────────────────────

const STEP_TONE: Record<SetupStep["state"], "ok" | "bad" | "warn" | "info" | "neutral"> = {
  pending: "neutral",
  running: "info",
  done: "ok",
  failed: "bad",
  waiting: "warn",
  stopped: "warn",
  unknown: "warn",
};

/** A step's second line, from the web app only (`hub-step-line.tsx`): the MCP bundle has no room for it. */
type LineOf = (s: SetupStep) => ReactNode;

function StepList({ steps, now, lineOf }: { steps: SetupStep[]; now: number; lineOf?: LineOf }) {
  return (
    <ul className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="setup-steps">
      {steps.map((s) => (
        <li
          key={s.id}
          className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{s.label}</span>
            {lineOf?.(s)}
          </span>
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {s.state === "running" ? (
              <Elapsed since={s.startedAt} />
            ) : s.startedAt && s.endedAt ? (
              fmtDur(Math.max(0, Date.parse(s.endedAt) - Date.parse(s.startedAt)))
            ) : s.state === "stopped" && s.startedAt ? (
              fmtDur(Math.max(0, now - Date.parse(s.startedAt)))
            ) : (
              ""
            )}
          </span>
          <StatusChip tone={STEP_TONE[s.state]}>{M.stepState[s.state]}</StatusChip>
        </li>
      ))}
    </ul>
  );
}

function InlineQuestion(p: { q: NonNullable<HomeState["question"]>; onAnswered: () => void }) {
  const card = useContext(AskedCard);
  return card ? card(p.q.id, p.onAnswered, true) : <Inline {...p} />;
}
function Inline({
  q,
  onAnswered,
}: { q: NonNullable<HomeState["question"]>; onAnswered: () => void }) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The same line `/parity:decide` and the approvals screen write.
  const answer = async (a: string) => {
    setBusy(true);
    const r = await tool<object>("ANSWER_QUESTION", { id: q.id, answer: a, revision: q.revision });
    setBusy(false);
    if (r && typeof r === "object" && "error" in r) return setErr(String(r.error));
    setText("");
    onAnswered();
  };
  const ro = readOnly();
  return (
    <div
      className="mt-4 rounded-lg border border-tone-warn/40 bg-tone-warn/5 p-3"
      data-testid="home-question"
    >
      <p className="whitespace-pre-wrap break-words text-base font-medium">{q.text}</p>
      <ClientNote q={{ untrusted_client_note: q.note }} />
      {q.options.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {q.options.map((o, i) => (
            <Button
              key={o}
              variant={i === 0 ? "brand" : "outline"}
              data-tap
              className="h-auto min-h-10 whitespace-normal py-2 text-left"
              disabled={ro || busy}
              onClick={() => void answer(o)}
            >
              {o}
            </Button>
          ))}
        </div>
      )}
      {!ro && (
        <div className="mt-3 flex items-end gap-2">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={1}
            aria-label={M.ownAnswer}
            placeholder={M.ownAnswer}
            className="min-h-10 min-w-0 flex-1 resize-none rounded-md border border-border bg-transparent px-2 py-2 text-sm outline-none placeholder:text-muted-foreground focus:border-foreground/30"
          />
          <Button
            variant="outline"
            data-tap
            disabled={!text.trim() || busy}
            onClick={() => void answer(text.trim())}
          >
            {M.send}
          </Button>
        </div>
      )}
      {ro && <p className="mt-2 text-xs text-muted-foreground">{S.auth.readOnly}</p>}
      {err && (
        <p role="alert" className="mt-2 text-xs text-tone-bad">
          {err}
        </p>
      )}
    </div>
  );
}

function StateCard({
  home,
  ctl,
  questions,
  rounds,
  onRefresh,
  lineOf,
  porting,
}: {
  home: HomeState;
  ctl: RunControl;
  questions: Question[];
  rounds: { used: number; total: number } | null;
  onRefresh: () => void;
  lineOf?: LineOf;
  porting?: ReactNode;
}) {
  const [more, setMore] = useState(false);
  const [budget, setBudget] = useState(false);
  const a = home.action;
  const technical = [home.technical, ctl.error].filter(Boolean).join(" · ");
  const ring =
    home.tone === "bad"
      ? "border-tone-bad/50"
      : home.tone === "warn"
        ? "border-tone-warn/50"
        : home.tone === "info"
          ? "border-brand/50"
          : "border-border";
  const press = () => {
    if (!a) return;
    if (a.do === "start" || a.do === "resume") void ctl.start();
    else if (a.do === "accounts") location.href = "/settings#contas";
    else if (a.do === "budget") setBudget(true);
    else if (a.do === "pr") window.open(a.url, "_blank", "noopener");
    else onRefresh();
  };
  const operating = a && (a.do === "start" || a.do === "resume" || a.do === "budget");
  const blocked = operating && (inHost() || readOnly());
  const rest = questions.filter((q) => q.status === "open").slice(1);
  return (
    <section
      id="waiting-on-you"
      aria-label={M.aria}
      data-testid="home-state"
      data-kind={home.kind}
      className={`rounded-xl border bg-card p-4 sm:p-5 ${ring}`}
    >
      {home.kind === "loading" ? (
        <Skeleton className="h-20" />
      ) : (
        <>
          <h2 className="text-xl font-semibold leading-tight tracking-tight sm:text-2xl">
            {home.title}
          </h2>
          {porting}
          {home.lines.map((l) => (
            <p key={l} className="mt-1.5 text-sm text-muted-foreground">
              {l}
            </p>
          ))}
          {home.question && <InlineQuestion q={home.question} onAnswered={onRefresh} />}
          {home.question && home.question.more > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="mt-2 -ml-2"
              aria-expanded={more}
              title={M.moreTitle}
              onClick={() => setMore((m) => !m)}
            >
              {M.more(home.question.more)}
            </Button>
          )}
          {more && (
            <ul className="mt-1 divide-y divide-border">
              {rest.map((q) => (
                <QuestionCard key={q.id} q={q} onAnswered={onRefresh} />
              ))}
            </ul>
          )}
          {home.steps && <StepList steps={home.steps} now={Date.now()} lineOf={lineOf} />}
          {a && (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {blocked ? (
                <p className="text-sm text-muted-foreground">
                  {inHost() ? M.inBrowser : M.readOnly}
                </p>
              ) : (
                <>
                  {operating && asksAdminToken() && (
                    <input
                      type="password"
                      value={ctl.admin}
                      onChange={(e) => ctl.setAdmin(e.target.value)}
                      autoComplete="off"
                      placeholder={M.adminToken}
                      aria-label={M.adminToken}
                      className="h-10 w-44 rounded-md border border-border bg-background px-2 text-sm"
                    />
                  )}
                  <Button
                    variant="brand"
                    size="lg"
                    data-tap
                    data-testid="home-action"
                    className="min-w-36 font-semibold"
                    disabled={Boolean(
                      ("disabled" in a && a.disabled) || ctl.busy || (operating && !ctl.admin),
                    )}
                    onClick={press}
                  >
                    {ctl.busy === "start" ? (a.do === "start" ? M.starting : M.resuming) : a.label}
                  </Button>
                  {"disabled" in a && a.disabled && (
                    <p className="text-sm text-tone-warn">{a.disabled}</p>
                  )}
                </>
              )}
            </div>
          )}
          {ctl.error && (
            <p role="alert" className="mt-2 text-sm text-tone-bad">
              {ctl.fix === "accounts"
                ? "Falta uma conta conectada para começar."
                : ctl.answered
                  ? // The button's own note already says why, when the run's record knew it before the click.
                    M.answeredNotResumed(a && "disabled" in a && a.disabled ? undefined : refusalWords(ctl.error))
                  : "Não deu certo agora."}
            </p>
          )}
          {technical && (
            <details className="mt-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer">{M.technical}</summary>
              <p className="mt-1 break-words font-mono">{technical}</p>
            </details>
          )}
        </>
      )}
      {budget && rounds && (
        <BudgetDialog
          used={rounds.used}
          total={rounds.total}
          onClose={() => setBudget(false)}
          onDone={onRefresh}
        />
      )}
    </section>
  );
}

// ── progress ───────────────────────────────────────────────────────────────────────────────────

function Progress({
  hub,
  plan,
  questions,
  ms,
  admin,
}: {
  hub: HubOverview;
  plan: PlanOverview | null;
  questions: Question[];
  ms: ReturnType<typeof useMilestones>;
  /** Empty = nobody here may change an app's decision. */
  admin: string;
}) {
  // `tick`: re-read after an app's decision changes here, not a minute later.
  const [tick, setTick] = useState(0);
  const inv = usePoll(loadInventory, `${hub.summaries.length}|${tick}`, 60_000);
  const rows = pageRows(inv);
  const pct = inv?.progress.store.pct ?? null;
  const pagesTotal = plan?.progress?.pages.total ?? 0;
  const by = plan?.progress?.pages.byStatus ?? {};
  const pagesDone = (by.done ?? 0) + (by.skipped ?? 0);
  const score = scoreOf(
    hub,
    hub.scores.map((s) => s.score).filter((n): n is number => typeof n === "number"),
  );
  const eta = buildVerdict(hub, questions.filter((q) => q.status === "open").length, ms).eta;
  // Nothing measured and nothing planned: the panel would be a row of dashes.
  if (!rows && pct === null && !pagesTotal && !score && !inv?.apps?.apps.length && inv?.apps?.state !== "not-read") return null;
  return (
    <Section title={M.progress}>
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <div>
          <div className="text-3xl font-semibold tabular-nums">
            {pct === null ? "—" : `${pct}%`}
          </div>
          <div className="text-xs text-muted-foreground">
            {pct === null ? M.storePctNone : `${M.storePct} · ${M.storePctWhy}`}
          </div>
        </div>
        {pagesTotal > 0 && (
          <div>
            <div className="text-xl font-semibold tabular-nums">
              {pagesDone}/{pagesTotal}
            </div>
            <div className="text-xs text-muted-foreground">
              {M.pagesReady(pagesDone, pagesTotal)}
            </div>
          </div>
        )}
        {score && (
          <div>
            <div className="text-xl font-semibold tabular-nums">{score.value}</div>
            <div className="text-xs text-muted-foreground">{M.score}</div>
          </div>
        )}
        {(eta.kind === "range" || eta.kind === "done") && (
          <div>
            <div className="text-xl font-semibold tabular-nums">{eta.text}</div>
            <div className="text-xs text-muted-foreground">{M.eta}</div>
          </div>
        )}
      </div>
      {rows && (
        <div className="mt-4">
          <table className="w-full text-sm" data-testid="page-table">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="pb-2 font-medium">{M.cols.kind}</th>
                <th className="pb-2 pl-2 text-right font-medium">{M.cols.routes}</th>
                <th className="pb-2 pl-2 text-right font-medium">{M.cols.pct}</th>
                <th className="pb-2 pl-2 text-right font-medium">{M.cols.score}</th>
                <th className="hidden pb-2 pl-4 font-medium sm:table-cell">{M.cols.next}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.kind} className="border-t border-border">
                  <td className="py-2 font-medium">
                    {r.label}
                    {/* A phone has no room for the fifth column: the next step goes under the page's name. */}
                    <span className="block text-xs font-normal text-muted-foreground sm:hidden">
                      {r.next}
                    </span>
                    {r.said && <span className="block text-xs font-normal text-muted-foreground">{r.said}</span>}
                    {/* A score that left a section out says which, on the row the score is read on. */}
                    {r.notCovered.length > 0 && (
                      <span className="block text-xs font-normal text-tone-warn">
                        {M.notCovered(r.notCovered.join(", "))}
                      </span>
                    )}
                  </td>
                  <td className="py-2 text-right tabular-nums">{r.routes ?? M.notMeasured}</td>
                  <td className="py-2 text-right tabular-nums">
                    {r.pct === null ? M.notMeasured : `${r.pct}%`}
                  </td>
                  <td className="py-2 text-right tabular-nums">{r.score ?? M.notMeasured}</td>
                  <td className="hidden py-2 pl-4 text-muted-foreground sm:table-cell">{r.next}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <AppsBlock view={inv?.apps} admin={admin} onChanged={() => setTick((t) => t + 1)} />
    </Section>
  );
}

// ── now ────────────────────────────────────────────────────────────────────────────────────────

function Now({ hub, events }: { hub: HubOverview; events: HubEvent[] | null }) {
  const workers = runningWorkers(events);
  const pages = hub.state?.currentPages?.length
    ? hub.state.currentPages
    : [hub.state?.currentPage].filter((p) => !!p);
  const card = hub.agents.find((a) => a.component)?.component;
  if (!hub.agents.length && !workers.length) return null;
  return (
    <Section title={M.now}>
      {(pages.length > 0 || card) && (
        <dl className="mb-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
          {pages.length > 0 && (
            <div>
              <dt className="inline text-muted-foreground">{pages.length > 1 ? M.pagesNow : M.page}: </dt>
              <dd className="inline font-medium">{pages.join(", ")}</dd>
            </div>
          )}
          {card && (
            <div>
              <dt className="inline text-muted-foreground">{M.card}: </dt>
              <dd className="inline font-medium">{card}</dd>
            </div>
          )}
        </dl>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        {hub.agents.length > 0 && (
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">{M.agents}</div>
            <ul className="space-y-1.5">
              {hub.agents.map((a, i) => (
                <li
                  key={`${a.agent}-${a.startedAt}-${i}`}
                  className="flex min-w-0 items-center gap-2 text-sm"
                >
                  <AgentAvatar agent={a.agent} size="sm" />
                  <b className="shrink-0">{agentName(a.agent)}</b>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {a.component ?? a.page ?? ""}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    <Elapsed since={a.startedAt} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {workers.length > 0 && (
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">{M.workers}</div>
            <ul className="space-y-1.5">
              {workers.map((w) => (
                <li
                  key={`${w.page}-${w.since}`}
                  className="flex min-w-0 items-center gap-2 text-sm"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {w.page}
                    {w.by ? <span className="text-muted-foreground"> · {w.by}</span> : null}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    <Elapsed since={w.since} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Section>
  );
}

// ── cost and time ──────────────────────────────────────────────────────────────────────────────

const usd = (n: number) => `US$ ${n.toFixed(2)}`;

function CostTime({ hub }: { hub: HubOverview }) {
  const t = usePoll(loadTime, hub.summaries.length, 60_000);
  const c = usePoll<CostRead>(loadCost, hub.summaries.length, 60_000);
  const time = t && !t.noData ? t : null;
  const cost = c && !c.noData ? c.total : null;
  const waitOf = (w?: { seconds: number } | null) => (w ? fmtDur(w.seconds * 1000) : M.notRecorded);
  // Each joined worker: the time it worked apart from the time tasks waited for it.
  const joined = c && !c.noData ? (c.rows ?? []).filter((r) => r.workerWait !== undefined && r.key !== "(none)") : [];
  // A hub without the cost route answers nothing: the panel shows what it has, and nothing when it has neither.
  if (!time && !cost) return null;
  return (
    <Section title={M.costTime}>
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        {time && (
          <>
            <Stat value={fmtDur(time.wallMs)} label={M.wall} />
            <Stat value={fmtDur(time.activeMs)} label={M.active} />
            {time.haltMs.totalMs > 0 && (
              <Stat value={fmtDur(time.haltMs.totalMs)} label={M.halted} />
            )}
          </>
        )}
        {cost && (
          <Stat
            value={cost.totalUsd !== null ? usd(cost.totalUsd) : M.costFloor(usd(cost.knownUsd))}
            label={cost.totalUsd !== null ? M.cost : `${M.cost} · ${M.costPartial}`}
          />
        )}
        {cost && cost.workerWait !== undefined && <Stat value={waitOf(cost.workerWait)} label={M.workerWait} />}
      </div>
      {joined.map((r) => (
        <p key={r.key} className="mt-2 text-xs text-muted-foreground">
          {r.key}: {M.workerTimes(fmtDur(r.machine.seconds * 1000), waitOf(r.workerWait))}
        </p>
      ))}
    </Section>
  );
}
const Stat = ({ value, label }: { value: string; label: string }) => (
  <div className="min-w-0">
    <div className="text-xl font-semibold tabular-nums">{value}</div>
    <div className="text-xs text-muted-foreground">{label}</div>
  </div>
);

// ── details ────────────────────────────────────────────────────────────────────────────────────

/** The contract in words; the raw values one more click away, and still no JSON key names on the first. */
function ContractWords({ c, hub }: { c: ContractRead | null | undefined; hub: HubOverview }) {
  const [raw, setRaw] = useState(false);
  if (!c) return null;
  const groups = [...new Set(c.items.map((i) => i.group))];
  return (
    <Section title={M.contract} id="run-contract">
      <p className="text-sm">
        {c.state === "confirmed"
          ? M.contractConfirmed(
              c.confirmedBy?.who ?? "",
              c.confirmedAt ? new Date(c.confirmedAt).toLocaleString("pt-BR") : "",
            )
          : M.contractUnconfirmed}
      </p>
      {contractSummary(c, hub).map((l) => (
        <p key={l} className="mt-1 text-sm text-muted-foreground">
          {l}
        </p>
      ))}
      <div className="mt-3 space-y-3">
        {groups.map((g) => (
          <div key={g}>
            <div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {M.group[g] ?? g}
            </div>
            <dl className="grid grid-cols-1 gap-x-3 gap-y-1 text-sm sm:grid-cols-[14rem_1fr]">
              {c.items
                .filter((i) => i.group === g)
                .map((i) => {
                  const w = valueWords(i);
                  return (
                    <div key={i.item} className="contents">
                      <dt className="text-muted-foreground">{itemWord(i.item)}</dt>
                      <dd className="min-w-0 break-words">
                        {w ?? <span className="text-muted-foreground">{M.seeRaw}</span>}
                        {i.from !== "unset" && (
                          <span className="text-xs text-muted-foreground">
                            {" "}
                            · {M.fromWord[i.from] ?? i.from}
                          </span>
                        )}
                        {raw && (
                          <span className="block font-mono text-xs text-muted-foreground">
                            {i.item}: {JSON.stringify(i.value)}
                          </span>
                        )}
                      </dd>
                    </div>
                  );
                })}
            </dl>
          </div>
        ))}
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="mt-2 -ml-2"
        aria-expanded={raw}
        onClick={() => setRaw((r) => !r)}
      >
        {raw ? M.rawHide : M.raw}
      </Button>
    </Section>
  );
}

function Details({
  hub,
  events,
  library,
  contract,
  ms,
  onOpen,
  hint,
}: {
  hub: HubOverview;
  events: HubEvent[];
  library: LibComponent[];
  contract: ContractRead | null | undefined;
  ms: ReturnType<typeof useMilestones>;
  onOpen?: (link: string) => void;
  /** Set when the open overview drew the go-live list, the loop, the milestones and the charts: they are not repeated. */
  hint?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-border bg-card"
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      data-testid="home-details"
    >
      <summary className="cursor-pointer px-4 py-3">
        <span className="font-semibold">{M.details}</span>{" "}
        <span className="text-xs text-muted-foreground">· {hint ?? M.detailsHint}</span>
      </summary>
      {open && (
        <DetailsBody
          hub={hub}
          events={events}
          library={library}
          contract={contract}
          ms={hint ? null : ms}
          onOpen={onOpen}
          lean={Boolean(hint)}
        />
      )}
    </details>
  );
}

function DetailsBody({
  hub,
  events,
  library,
  contract,
  ms,
  onOpen,
  lean,
}: {
  hub: HubOverview;
  events: HubEvent[];
  library: LibComponent[];
  contract: ContractRead | null | undefined;
  ms: ReturnType<typeof useMilestones>;
  onOpen?: (link: string) => void;
  lean?: boolean;
}) {
  const comps = useMemo(() => libraryRows(library, events), [library, events]);
  const measure = useMemo(() => measureComponents(comps), [comps]);
  const series = useMemo(() => componentSeries(comps, events), [comps, events]);
  const scores = roundScores(hub);
  return (
    <div className="space-y-4 border-t border-border p-3 sm:p-4">
      {!lean && <GoLive hub={hub} onOpen={onOpen} />}
      <ContractWords c={contract} hub={hub} />
      <CapabilitiesSection />
      <RoutesSection />
      {hub.coverage && !hub.coverage.inconclusive && <CoverageSection hub={hub} onOpen={onOpen} />}
      {!lean && <WhereSection hub={hub} />}
      {(hub.lostAgents > 0 || (hub.unpublished?.length ?? 0) > 0) && (
        <Section title={S.section.now}>
          <NowAgents
            agents={hub.agents}
            lost={hub.lostAgents}
            lostDetail={hub.lost}
            unpublished={hub.unpublished}
          />
        </Section>
      )}
      {ms && ms.milestones.length > 0 && <MilestonesPanel data={ms} />}
      {!lean && scores.length >= 2 && (
        <Section title={S.section.scores}>
          <ScoreChart pts={scores} />
        </Section>
      )}
      {!lean && comps.length > 0 && (
        <Section title={S.section.compOverTime}>
          <ComponentsChart series={series} total={measure.total} measure={measure} />
        </Section>
      )}
      {(hub.summaries.length > 0 || hub.optimizeStop) && (
        <Section title={S.section.rounds}>
          {hub.optimizeStop && (
            <p className="mb-2 text-sm" data-testid="optimize-stop" title={hub.optimizeStop.reason}>
              <b>{S.optimize.stopTitle}:</b> {S.optimize.stop(hub.optimizeStop)}
            </p>
          )}
          <div className="max-h-[40rem] space-y-2 overflow-auto">
            {hub.summaries.map((r) => (
              <RoundCard key={r.round} s={r} clamp="line-clamp-3" />
            ))}
          </div>
        </Section>
      )}
      {events.length > 0 && <ActivityTable events={events} />}
    </div>
  );
}

/** The run's controls and what the card says, for a screen that draws the first screen (the App and the MCP App). */
export function useHome({
  name,
  hub,
  questions,
  questionsRead,
  events,
  eventsRead,
  onChanged,
  beat,
}: {
  name: string;
  hub: HubOverview | null | undefined;
  questions: Question[];
  questionsRead: boolean;
  events: HubEvent[];
  eventsRead: "loading" | "failed" | "ok";
  onChanged: () => void;
  beat: unknown;
}): { ctl: RunControl; home: HomeState } {
  const ctl = useRunControl(onChanged, beat);
  const home = homeState({
    name,
    hub,
    run: ctl.run,
    contract: ctl.contract,
    questions: questionsRead ? questions : null,
    events: eventsRead === "failed" ? null : events,
    startFix: ctl.fix,
    now: Date.now(),
  });
  return { ctl, home };
}

// ── the screen ─────────────────────────────────────────────────────────────────────────────────

export function MigrationHome({
  home,
  ctl,
  hub,
  plan,
  library,
  events,
  eventsRead,
  questions,
  onRefresh,
  onOpen,
  measure,
  lineOf,
  open,
  porting,
}: {
  /** While porting runs, how many components are done and which is written now: from the web app only (plan-board.tsx). */
  porting?: ReactNode;
  home: HomeState;
  ctl: RunControl;
  hub: HubOverview | null;
  plan: PlanOverview | null;
  library: LibComponent[];
  events: HubEvent[];
  eventsRead: "loading" | "failed" | "ok";
  questions: Question[];
  onRefresh: () => void;
  onOpen?: (link: string) => void;
  /** "Medir agora", from the web app only (`hub-measure.tsx`). */
  measure?: ReactNode;
  lineOf?: LineOf;
  /** The open overview, from the web app only (`hub-open-overview.tsx`): around the card, and out of "Detalhes". */
  open?: (ms: ReturnType<typeof useMilestones>) => { top: ReactNode; mid: ReactNode; end: ReactNode; hint: string };
}) {
  const ms = useMilestones(hub);
  const o = hub ? open?.(ms) : undefined;
  const refresh = () => {
    ctl.reload();
    onRefresh();
  };
  return (
    // overflow-wrap is inherited: one long token (a path, a reason) must not widen the page past a phone.
    <div className="mx-auto w-full max-w-6xl space-y-4 p-3 [overflow-wrap:anywhere] sm:p-4 lg:p-6">
      <LaunchNote />
      {o?.top}
      <StateCard
        home={home}
        ctl={ctl}
        questions={questions}
        rounds={
          hub?.state?.budget?.fixRounds
            ? { used: hub.state.budget.used ?? 0, total: hub.state.budget.fixRounds }
            : null
        }
        onRefresh={refresh}
        lineOf={lineOf}
        porting={porting}
      />
      {hub && (
        <>
          {o?.mid}
          <Progress hub={hub} plan={plan} questions={questions} ms={ms} admin={inHost() || readOnly() ? "" : ctl.admin} />
          {o?.end}
          {measure}
          {(home.kind === "working" || home.kind === "setting-up") && (
            <Now hub={hub} events={eventsRead === "failed" ? null : events} />
          )}
          {!(typeof __MCP__ !== "undefined" && __MCP__) && <JoinedWorkers admin={ctl.admin} />}
          <CostTime hub={hub} />
          <Details
            hub={hub}
            events={events}
            library={library}
            contract={ctl.contract}
            ms={ms}
            onOpen={onOpen}
            hint={o?.hint}
          />
        </>
      )}
    </div>
  );
}

/**
 * The verdict strip: the three questions the owner opens the hub to ask, answered before anything
 * else on the page. "Está rodando?", "O que me bloqueia?", "Quando termina?". The tiles below it are
 * the detail behind these answers, not a second copy of them.
 */
import { useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type HubOverview, type MilestonesReport, type Question, loadTurbo, setTurbo } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { buildVerdict } from "../lib/verdict.ts";
import { BudgetDialog } from "./hub-golive.tsx";
import { LoopPanel } from "./hub-loop.tsx";
import { Section, StatusDot } from "./hub-parts.tsx";

const hhmm = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "—");

const Cell = ({ n, title, children, className = "" }: { n: string; title: string; children: React.ReactNode; className?: string }) => (
  <div className={`min-w-0 p-4 sm:p-5 ${className}`} role="group" aria-label={title}>
    <div className="font-mono text-xs uppercase tracking-widest text-muted-foreground">{n}</div>
    {children}
  </div>
);
const Head = ({ children }: { children: React.ReactNode }) => <div className="mt-1.5 text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{children}</div>;

/** Turbo mode: a target of parallel agents instead of a ceiling. The capacity check still admits every start. */
function TurboToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    loadTurbo().then((t) => setOn(t ? t.turbo : null));
  }, []);
  if (on === null) return null;
  const flip = async (next: boolean) => {
    setErr(null);
    const r = await setTurbo(next);
    if ("error" in r) setErr(r.error);
    else setOn(r.turbo);
  };
  return (
    <label className="mt-3 flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1" checked={on} onChange={(e) => flip(e.target.checked)} aria-label={S.turbo.label} />
      <span>
        {S.turbo.label}
        <span className="block text-xs text-muted-foreground">{S.turbo.hint}</span>
        {err && <span className="block text-xs text-tone-warn">{err}</span>}
      </span>
    </label>
  );
}

/** `ms`: the screen's one milestones poll (`useMilestones`), shared with the milestones panel; `undefined` while reading. */
export function VerdictStrip({ hub, questions, ms, onRefresh }: { hub: HubOverview; questions: Question[]; ms: MilestonesReport | null | undefined; onRefresh: () => void }) {
  const [dialog, setDialog] = useState(false);
  const open = questions.filter((q) => q.status === "open").length;
  const v = buildVerdict(hub, open, ms);
  const { run } = v;
  const total = run.total;
  const used = hub.state?.budget?.used ?? run.round ?? 0;
  const hasBudget = v.blockers.some((b) => b.kind === "budget");
  const lastRound = typeof total === "number" && used >= total - 1;
  const req = hub.budgetRequest;
  const reqNote = req && (req.status === "applied" ? `pedido de ${req.fixRounds} rounds aplicado` : `pedido de ${req.fixRounds} rounds enviado, esperando o run aplicar`);
  const ring = run.tone === "bad" || run.tone === "warn" ? "border-warning/50" : "border-border";
  return (
    <section aria-label={S.verdict.aria} className={`grid grid-cols-1 divide-y divide-border overflow-hidden rounded-xl border bg-card lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_minmax(0,1fr)] lg:divide-x lg:divide-y-0 ${ring}`}>
      <Cell n={S.verdict.running} title={S.verdict.running}>
        <Head>
          <span className="flex items-center gap-2.5">
            <StatusDot status={run.status} active={hub.agents.length > 0} size="size-3" />
            {run.label}{run.since && run.status !== "running" ? ` ${S.verdict.since(run.since)}` : ""}
          </span>
        </Head>
        <p className="mt-2 text-sm text-muted-foreground">
          {run.status === "running" && run.since && run.sinceKind === "phase" ? `${S.verdict.inStep(run.since)} ` : ""}
          {run.status === "running" && run.since && run.sinceKind === "event" ? S.verdict.lastEventAgo(run.since, hhmm(run.lastEventAt)) : S.verdict.lastEvent(hhmm(run.lastEventAt))}{" "}
          {run.phase && <>{S.verdict.phaseRound} <b className="text-foreground">{run.phase}</b></>}
          {typeof run.round === "number" && <>, <b className="text-foreground">{S.verdict.roundOf(run.round, total)}</b></>}.
        </p>
        <TurboToggle />
      </Cell>

      <Cell n={S.verdict.blocks} title={S.verdict.blocks}>
        <Head>{v.blockTitle}</Head>
        <p className="mt-2 text-sm text-muted-foreground">{v.blockSub}</p>
        {reqNote && <p className="mt-1 text-xs text-muted-foreground">{reqNote}</p>}
        {(open > 0 || typeof total === "number") && (
          <div className="mt-3 flex flex-wrap gap-2">
            {open > 0 && <Button variant="brand" data-tap onClick={() => document.getElementById("waiting-on-you")?.scrollIntoView({ behavior: "smooth", block: "center" })}>{S.verdict.answer}</Button>}
            {/* Always reachable: the owner decides to extend before the budget runs out, not after. Loud on the last round. */}
            {typeof total === "number" && <Button variant={(hasBudget || lastRound) && open === 0 ? "brand" : "outline"} data-tap onClick={() => setDialog(true)}>{S.verdict.raiseBudget}</Button>}
          </div>
        )}
      </Cell>

      <Cell n={S.verdict.eta} title={S.verdict.eta}>
        <Head>{v.eta.text}</Head>
        <p className="mt-2 text-sm text-muted-foreground">{v.eta.qualifier}{v.eta.batches ? <> {v.eta.batches}.</> : null}</p>
        {v.score && (
          <p className="mt-2 text-sm text-muted-foreground">
            {S.verdict.score} <b className="font-mono text-foreground">{v.score.value}</b>
            {v.score.delta !== null && <> ({S.verdict.scoreDelta(v.score.delta)})</>}
            {v.score.runId && <span className="ml-1 font-mono text-xs">{S.verdict.scoreRun(v.score.runId, v.score.declared === true)}</span>}
          </p>
        )}
      </Cell>
      {dialog && typeof total === "number" && <BudgetDialog used={used} total={total} onClose={() => setDialog(false)} onDone={onRefresh} />}
    </section>
  );
}

/**
 * "Onde o run está". Once setup is over the 400px loop drawing says little more than "round 10,
 * triage", so it shrinks to the setup tick and one bar of rounds; the full drawing is one click
 * away. During setup the full stepper is the answer and stays.
 */
export function WhereSection({ hub }: { hub: HubOverview }) {
  const [full, setFull] = useState(false);
  const { loop, state: s } = hub;
  const compact = Boolean(loop?.setup.done && loop.rounds.length);
  const step = hub.round?.steps.find((x) => x.state === "current")?.label;
  const total = loop ? Math.max(loop.budget ?? 0, loop.rounds.length) : 0;
  return (
    <Section title={S.section.where} right={s?.phase ? S.phase(s.phase) : undefined}>
      {!compact || !loop ? (
        <LoopPanel loop={hub.loop} phase={s?.phase} />
      ) : (
        <>
          <div className="flex gap-1" role="img" aria-label={`${S.where.setupDone}; ${S.where.round(s?.round ?? "—", step)}`}>
            {Array.from({ length: total }, (_, i) => {
              const r = loop.rounds[i];
              const cls = r?.state === "done" ? "bg-success" : r?.state === "current" ? "bg-brand" : "bg-border";
              return <span key={i} className={`h-2 flex-1 rounded-full ${cls}`} title={`Round ${i + 1}`} />;
            })}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{S.where.setupDone} <span aria-hidden className="text-tone-ok">✓</span></span>
            <span><b className="text-foreground">{S.where.round(s?.round ?? "—", step)}</b></span>
            <span>{S.where.goLive}</span>
          </div>
          <Button variant="ghost" size="sm" data-tap className="mt-2 -ml-2" aria-expanded={full} onClick={() => setFull((f) => !f)}>{full ? S.where.hideDetails : S.where.details}</Button>
          {full && <div className="mt-2 border-t border-border pt-3"><LoopPanel loop={hub.loop} phase={s?.phase} /></div>}
        </>
      )}
    </Section>
  );
}

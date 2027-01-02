import { createContext, useContext, useEffect, useState } from "react";
import { type HubOverview, type MilestoneView, type MilestonesReport, type TimeReport, loadCapacity, loadMilestones, loadTime } from "../lib/hub.ts";
import { REASON_LABEL, attainmentView, capacityText, estimateText, fmtDur, timelineSegments } from "../lib/time.ts";
import { S } from "../lib/strings.ts";
import { ReadFailed, Section, SplitBar, StatusChip, Tip } from "./hub-parts.tsx";

/**
 * Changes each time the MCP App's own polling lets the panels read; null in the browser. There a panel
 * reads when it opens and on this, so a hidden view asks for nothing and no panel keeps a timer.
 */
export const HostReads = createContext<number | null>(null);

/** Poll one read route; `undefined` until it first answers, `null` when it answered with nothing (a failed read, or a host that has no such route). */
export function usePoll<T>(load: () => Promise<T | null>, key: unknown, everyMs = 30000): T | null | undefined {
  const [v, setV] = useState<T | null | undefined>(undefined);
  const host = useContext(HostReads);
  useEffect(() => {
    let live = true;
    const go = () => void load().then((x) => live && setV(x));
    go();
    const t = host === null ? setInterval(go, everyMs) : undefined;
    return () => { live = false; clearInterval(t); };
    // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the refresh trigger, `load` is stable
  }, [key, host]);
  return v;
}

const Stat = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
  <div className="min-w-0">
    <div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
    <div className="text-xl font-semibold tabular-nums">{value}</div>
    {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
  </div>
);

export function TimeBody({ t, hub }: { t: TimeReport | null | undefined; hub: HubOverview | null }) {
  if (t === null) return <ReadFailed />;
  if (!t) return <p className="text-sm text-muted-foreground">Lendo o tempo…</p>;
  if (t.noData) return <p className="text-sm text-muted-foreground">Sem dados de tempo: {t.reason}.</p>;
  const reasons = Object.entries(t.haltMs.byReason).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  const segs = timelineSegments(t.window, t.halts);
  const open = hub?.runState.halts ?? [];
  const maxRound = Math.max(1, ...t.rounds.map((r) => r.wallMs));
  return (
    <div className="space-y-4">
      {open.map((h) => (
        <p key={h.reason} role="status" className="rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
          <b>parado agora:</b> {REASON_LABEL[h.reason as keyof typeof REASON_LABEL] ?? h.reason} há {fmtDur(h.sinceMin * 60000)}
          {h.resetAt && <span className="text-muted-foreground"> · volta às {new Date(h.resetAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</span>}
        </p>
      ))}
      <div className="flex flex-wrap items-end gap-x-8 gap-y-2">
        <Stat label="Corridas" value={fmtDur(t.wallMs)} sub="do primeiro ao último evento" />
        <Stat label="Efetivas" value={fmtDur(t.activeMs)} sub={`sem paradas teria levado ${fmtDur(t.activeMs)}`} />
        <Stat label="Paradas" value={fmtDur(t.haltMs.totalMs)} sub={reasons.map(([r, v]) => `${REASON_LABEL[r as keyof typeof REASON_LABEL] ?? r} ${fmtDur(v ?? 0)}`).join(" · ") || "nenhuma"} />
      </div>
      <div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={`linha do tempo: ${segs.filter((s) => s.kind === "halt").map((s) => s.label).join(", ") || "sem paradas"}`}>
          {segs.map((s, i) => (
            <div key={i} title={s.label ?? "trabalhando"} className={s.kind === "halt" ? "bg-muted-foreground/40" : "bg-success"} style={{ width: `${s.pct}%` }} />
          ))}
        </div>
        <div className="relative mt-1 h-4 text-xs text-muted-foreground">
          {(() => {
            let at = 0;
            return segs.map((s, i) => {
              const left = at;
              at += s.pct;
              return s.kind === "halt" && s.pct >= 9 ? <span key={i} className="absolute truncate" style={{ left: `${left}%`, width: `${s.pct}%` }}>{s.label}</span> : null;
            });
          })()}
        </div>
        <div className="mt-1 flex gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1"><span className="size-2 rounded-full bg-success" />trabalhando</span>
          <span className="flex items-center gap-1"><span className="size-2 rounded-full bg-muted-foreground/40" />parado</span>
        </div>
      </div>
      {t.rounds.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Horas por rodada</div>
          <ul className="space-y-1">
            {t.rounds.map((r) => (
              <li key={r.round} className="grid grid-cols-[3.5rem_1fr_9rem] items-center gap-2 text-xs">
                <span className="font-mono">R{r.round}</span>
                <span className="flex h-2 overflow-hidden rounded-full bg-muted">
                  <span className="bg-success" style={{ width: `${(r.activeMs / maxRound) * 100}%` }} />
                  <span className="bg-muted-foreground/40" style={{ width: `${(r.haltMs.totalMs / maxRound) * 100}%` }} />
                </span>
                <span className="tabular-nums text-muted-foreground">{fmtDur(r.activeMs)} efetivas{r.haltMs.totalMs ? ` · ${fmtDur(r.haltMs.totalMs)} parado` : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {t.notes.length > 0 && <p className="text-xs text-muted-foreground">{t.notes[0]}</p>}
    </div>
  );
}

export function TimePanel({ hub }: { hub: HubOverview | null }) {
  const t = usePoll(loadTime, hub?.summaries.length);
  return (
    <Section title={S.section.time} right={t && !t.noData ? `${fmtDur(t.activeMs)} efetivas de ${fmtDur(t.wallMs)}` : undefined}>
      <TimeBody t={t} hub={hub} />
    </Section>
  );
}

export function CapacityLine() {
  const c = usePoll(loadCapacity, 0, 60000) ?? null;
  if (!c) return null;
  return <p className="text-sm text-muted-foreground" data-testid="capacity">{capacityText(c)}{c.unknown.length > 0 && <span className="text-tone-warn"> · não deu para ler {c.unknown.join(", ")}</span>}</p>;
}

export function MilestoneTiles({ data }: { data: MilestonesReport | null | undefined }) {
  if (data === undefined) return <p className="text-sm text-muted-foreground">Lendo os marcos…</p>;
  if (data === null) return <p className="text-sm text-muted-foreground">Marcos indisponíveis agora.</p>;
  if (!data.milestones.length) return <p className="text-sm text-muted-foreground">Nenhum marco definido.</p>;
  // One milestone is the common case: it takes the whole row as three blocks instead of half a row of one.
  const wide = data.milestones.length === 1;
  return (
    <div className={wide ? "grid grid-cols-1 gap-3" : "grid grid-cols-1 gap-3 lg:grid-cols-2"}>
      {data.milestones.map((m) => {
        const c = m.measure?.components;
        const active = data.active === m.id;
        const mm = S.ms;
        return (
          <article key={m.id} className={`rounded-xl border bg-card p-4 ${active ? "border-brand/60" : "border-border"} ${wide ? "lg:grid lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_minmax(0,1fr)] lg:items-start lg:gap-8" : ""}`} aria-label={`marco ${m.name}`}>
            <div>
              <div className="flex items-center gap-2">
                <b className="text-sm">{m.name}</b>
                {active && <StatusChip tone="info">{mm.active}</StatusChip>}
                <span className="ml-auto text-3xl font-semibold tabular-nums">{c?.pct === null || c?.pct === undefined ? "—" : `${c.pct}%`}</span>
              </div>
              {c && <SplitBar total={c.inUse} segments={[{ label: "idêntico", n: c.segments.identical, cls: "bg-success" }, { label: "aceito", n: c.segments.accepted + c.segments.dismissed, cls: "bg-chart-1" }, { label: "difere", n: c.segments.differs, cls: "bg-destructive" }, { label: "sem medir", n: c.segments.unmeasured, cls: "bg-warning" }, { label: "não iniciado", n: c.segments.notStarted, cls: "bg-border" }]} />}
              {c && c.doneUnmeasured > 0 && <p className="mt-2 text-xs text-tone-warn">{mm.doneUnmeasured(c.doneUnmeasured)}</p>}
              {m.missing.length > 0 && <p className="mt-2 text-xs text-tone-warn">{mm.missing}: {m.missing.join(", ")}</p>}
            </div>
            <dl className={`grid grid-cols-3 gap-3 text-xs ${wide ? "mt-3 lg:mt-0" : "mt-3"}`}>
              <div>
                <dt className="text-muted-foreground"><Tip tip={S.tip.readiness}>{mm.readiness}</Tip></dt>
                <dd className="text-sm font-medium">{mm.readinessValue(m.readiness.pass, m.readiness.total)}</dd>
                {(m.readiness.fail > 0 || m.readiness.unknown > 0) && (
                  <dd className="text-muted-foreground">
                    {m.readiness.fail > 0 && <span className="text-tone-bad">{mm.fail(m.readiness.fail)}</span>}
                    {m.readiness.fail > 0 && m.readiness.unknown > 0 && " · "}
                    {m.readiness.unknown > 0 && mm.unknown(m.readiness.unknown)}
                  </dd>
                )}
                {/* Items the QA profile or a capability turned off are outside "N de M", said here so the count is not read as complete. */}
                {(m.readiness.excluded ?? 0) > 0 && <dd className="text-muted-foreground">{mm.excluded(m.readiness.excluded ?? 0)}</dd>}
              </div>
              <div>
                <dt className="text-muted-foreground"><Tip tip={S.tip.flows}>{mm.flows}</Tip></dt>
                <dd className="text-sm font-medium">{m.measure ? mm.flowsValue(m.measure.flows.passing, m.measure.flows.total) : "—"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground"><Tip tip={S.tip.openCards}>{mm.openCards}</Tip></dt>
                <dd className="text-sm font-medium">{m.openCards}</dd>
              </div>
            </dl>
            <p className={`text-sm ${wide ? "mt-3 border-t border-border pt-2 lg:mt-0 lg:border-0 lg:pt-0" : "mt-3 border-t border-border pt-2"}`} data-testid="estimate">
              <span className="text-xs text-muted-foreground">{mm.estimate} </span>
              {estimateText(m.estimate)}
              {m.estimate.status === "range" && (
                <span className="block text-xs text-muted-foreground">
                  <Tip tip={`${m.estimate.timedRuns} execuções medidas nesta migração${m.estimate.pooled.length ? `; ${m.estimate.pooled.join(", ")} usam a média geral` : ""}`}>{S.verdict.batches(m.estimate.batches, m.estimate.slots)}</Tip>
                </span>
              )}
            </p>
            {m.attainment && <TargetBlock a={m.attainment} />}
            {m.targetInvalid && <p className="mt-3 text-xs text-tone-bad lg:col-span-full">{mm.targetInvalid(m.target)}</p>}
          </article>
        );
      })}
    </div>
  );
}

/** "X/15 pages ≥ target", the bar and every page's own score: the pages below the target are the next round's work. */
function TargetBlock({ a }: { a: NonNullable<MilestoneView["attainment"]> }) {
  const mm = S.ms;
  const { rows, below, unmeasured } = attainmentView(a);
  const c = a.complete;
  return (
    <div className="mt-3 border-t border-border pt-3 lg:col-span-full" data-testid="target">
      <div className="flex flex-wrap items-baseline gap-2">
        <b className="text-sm">{mm.target(c.atTarget, c.total, a.target, c.pct)}</b>
        <StatusChip tone={a.done ? "ok" : "warn"}>{a.done ? mm.targetDone : mm.targetOpen}</StatusChip>
        <span className="text-xs text-muted-foreground">{c.measured === 0 ? mm.targetNone(c.total) : c.measured < c.total ? mm.targetSome(c.measured, c.total) : ""}</span>
      </div>
      {/* The per-page bar can be full while no single run saw the pages side by side: that is what the gate waits for. */}
      <p className="mt-1 text-xs text-tone-warn" data-testid="together">
        {a.together.runId === null ? mm.needTogether(c.total) : a.together.atTarget < a.together.total ? mm.together(a.together.runId, a.together.atTarget, a.together.total) : ""}
      </p>
      <SplitBar total={c.total} segments={[{ label: "na meta", n: c.atTarget, cls: "bg-success" }, { label: "abaixo", n: below, cls: "bg-destructive" }, { label: "não medidas", n: unmeasured, cls: "bg-border" }]} />
      <details className="mt-2" open={!a.done}>
        <summary className="cursor-pointer text-xs text-muted-foreground">{rows.length} páginas{below > 0 ? ` · ${mm.pagesBelow(below)}` : ""}</summary>
        <ul className="mt-1 grid grid-cols-1 gap-x-6 text-xs sm:grid-cols-2">
          {rows.map((r) => (
            <li key={r.path} className="flex items-center justify-between gap-2 border-b border-border/50 py-1" data-state={r.state}>
              <span className="min-w-0">
                <span className="block truncate font-mono">{r.path}</span>
                {r.said && <span className="block text-muted-foreground">{r.said}</span>}
                {r.beforeRecording && <span className="block text-tone-warn">{mm.beforeRecording}</span>}
              </span>
              <span className={`shrink-0 tabular-nums ${r.state === "below" ? "font-semibold text-tone-bad" : r.state === "unmeasured" ? "text-muted-foreground" : "text-tone-ok"}`}>{r.score === null ? mm.notMeasured : r.score}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** The screen's one milestones poll: the first screen's estimate and the milestones panel read the same answer. */
export const useMilestones = (hub: HubOverview | null) => usePoll(loadMilestones, hub?.summaries.length);

export function MilestonesPanel({ data: d }: { data: MilestonesReport | null | undefined }) {
  return (
    <Section title={S.section.milestones}>
      <MilestoneTiles data={d} />
    </Section>
  );
}

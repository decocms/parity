import { useEffect, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type HubOverview, type MilestonesReport, type TimeReport, loadCapacity, loadMilestones, loadTime } from "../lib/hub.ts";
import { REASON_LABEL, capacityText, estimateText, fmtDur, timelineSegments } from "../lib/time.ts";
import { Section, SplitBar } from "./hub-parts.tsx";

/** Poll one read route; `null` until it answers (and in a host that has no such route). */
function usePoll<T>(load: () => Promise<T | null>, key: unknown, everyMs = 30000): T | null {
  const [v, setV] = useState<T | null>(null);
  useEffect(() => {
    let live = true;
    const go = () => void load().then((x) => live && setV(x));
    go();
    const t = setInterval(go, everyMs);
    return () => { live = false; clearInterval(t); };
    // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the refresh trigger, `load` is stable
  }, [key]);
  return v;
}

const Stat = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
  <div className="min-w-0">
    <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
    <div className="text-xl font-semibold tabular-nums">{value}</div>
    {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
  </div>
);

export function TimeBody({ t, hub }: { t: TimeReport | null; hub: HubOverview | null }) {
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
        <div className="relative mt-1 h-4 text-[10px] text-muted-foreground">
          {(() => {
            let at = 0;
            return segs.map((s, i) => {
              const left = at;
              at += s.pct;
              return s.kind === "halt" && s.pct >= 9 ? <span key={i} className="absolute truncate" style={{ left: `${left}%`, width: `${s.pct}%` }}>{s.label}</span> : null;
            });
          })()}
        </div>
        <div className="mt-1 flex gap-3 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1"><span className="size-2 rounded-full bg-success" />trabalhando</span>
          <span className="flex items-center gap-1"><span className="size-2 rounded-full bg-muted-foreground/40" />parado</span>
        </div>
      </div>
      {t.rounds.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Horas por round</div>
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
    <Section title="Tempo da migração" right={t && !t.noData ? `${fmtDur(t.activeMs)} efetivas de ${fmtDur(t.wallMs)}` : undefined}>
      <TimeBody t={t} hub={hub} />
    </Section>
  );
}

export function CapacityLine() {
  const c = usePoll(loadCapacity, 0, 60000);
  if (!c) return null;
  return <p className="text-sm text-muted-foreground" data-testid="capacity">{capacityText(c)}{c.unknown.length > 0 && <span className="text-warning"> · não deu para ler {c.unknown.join(", ")}</span>}</p>;
}

export function MilestoneTiles({ data }: { data: MilestonesReport | null }) {
  if (!data) return <p className="text-sm text-muted-foreground">Lendo os marcos…</p>;
  if (!data.milestones.length) return <p className="text-sm text-muted-foreground">Nenhum marco definido.</p>;
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {data.milestones.map((m) => {
        const c = m.measure?.components;
        const active = data.active === m.id;
        return (
          <article key={m.id} className={`rounded-xl border bg-card p-4 ${active ? "border-brand/60" : "border-border"}`} aria-label={`marco ${m.name}`}>
            <div className="flex items-center gap-2">
              <b className="text-sm">{m.name}</b>
              {active && <Badge variant="outline" className="border-brand text-[10px] text-brand">ativo</Badge>}
              <span className="ml-auto text-3xl font-semibold tabular-nums">{c?.pct === null || c?.pct === undefined ? "—" : `${c.pct}%`}</span>
            </div>
            {c && <SplitBar total={c.inUse} segments={[{ label: "idêntico", n: c.segments.identical, cls: "bg-success" }, { label: "aceito", n: c.segments.accepted + c.segments.dismissed, cls: "bg-chart-1" }, { label: "difere", n: c.segments.differs, cls: "bg-destructive" }, { label: "sem medir", n: c.segments.unmeasured, cls: "bg-warning" }, { label: "não iniciado", n: c.segments.notStarted, cls: "bg-border" }]} />}
            {m.missing.length > 0 && <p className="mt-2 text-xs text-warning">sem página no plano: {m.missing.join(", ")}</p>}
            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
              <div><dt className="text-muted-foreground">Prontidão</dt><dd className="font-mono text-sm">{m.readiness.pass}/{m.readiness.total}{m.readiness.fail ? <span className="text-destructive"> · {m.readiness.fail} falha</span> : null}{m.readiness.unknown ? <span className="text-muted-foreground"> · {m.readiness.unknown} sem medir</span> : null}</dd></div>
              <div><dt className="text-muted-foreground">Cards abertos</dt><dd className="font-mono text-sm">{m.openCards}</dd></div>
              <div><dt className="text-muted-foreground">Fluxos</dt><dd className="font-mono text-sm">{m.measure ? `${m.measure.flows.passing}/${m.measure.flows.total}` : "—"}</dd></div>
            </dl>
            <p className="mt-3 border-t border-border pt-2 text-sm" data-testid="estimate">
              <span className="text-xs uppercase tracking-wide text-muted-foreground">Previsão </span>
              {estimateText(m.estimate)}
              {m.estimate.status === "range" && <span className="block text-xs text-muted-foreground">{m.estimate.batches} lote(s) em {m.estimate.slots} vaga(s), com base em {m.estimate.timedRuns} execuções medidas aqui{m.estimate.pooled.length ? ` (${m.estimate.pooled.join(", ")}: média geral)` : ""}</span>}
            </p>
          </article>
        );
      })}
    </div>
  );
}

export function MilestonesPanel({ hub }: { hub: HubOverview | null }) {
  const d = usePoll(loadMilestones, hub?.summaries.length);
  return (
    <Section title="Marcos" right={d ? <CapacityHint d={d} /> : undefined}>
      <MilestoneTiles data={d} />
    </Section>
  );
}
const CapacityHint = ({ d }: { d: MilestonesReport }) => <span>{capacityText(d.capacity)}</span>;

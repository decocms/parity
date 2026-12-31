/**
 * System > Usage, and the charts and activity table the migration's "Detalhes" (hub-migration-home.tsx) and the MCP
 * App draw. The desktop dashboard that lived here is the first screen now (#1075).
 */
import { useMemo, useState } from "react";
import { flag, pickFrom, text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { Badge } from "@ui/components/badge.tsx";
import { SEGMENTS } from "../lib/progress.ts";
import type { ComponentMeasure, HubEvent, HubOverview, UsageSummary, AgentsReport } from "../lib/hub.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { Empty, Section, SplitBar, Tip, useFresh } from "./hub-parts.tsx";
import { ToolsPanel } from "./hub-tools.tsx";
import { S } from "../lib/strings.ts";
import { type Bucket, componentSeries } from "../lib/component-series.ts";

// ── data ────────────────────────────────────────────────────────────────────────────────────────

interface RoundPoint {
  label: string;
  score: number;
  golden?: string;
}

/** One score per round. Round summaries when there are two or more, else the raw score events. */
export function roundScores(hub: HubOverview): RoundPoint[] {
  const fromRounds = [...hub.summaries]
    .filter((s) => typeof s.score === "number")
    .sort((a, b) => a.round - b.round)
    .map((s) => ({ label: `R${s.round}`, score: s.score as number, golden: s.golden }));
  if (fromRounds.length >= 2) return fromRounds;
  return hub.scores
    .filter((s) => typeof s.score === "number")
    .map((s, i) => ({ label: `#${i + 1}`, score: s.score as number, golden: /golden[- ]?(\w+)/i.exec(s.trend ?? "")?.[1] }));
}


// ── tiles ───────────────────────────────────────────────────────────────────────────────────────

function Tile({ label, tip, children, onClick, ring }: { label: string; tip?: string; children: React.ReactNode; onClick?: () => void; ring?: string }) {
  const cls = `flex h-full min-h-24 min-w-0 flex-col gap-1 rounded-xl border bg-card p-3 text-left ${ring ?? "border-border"}`;
  const body = (
    <>
      <div className="text-xs font-medium text-muted-foreground">{tip && !onClick ? <Tip tip={tip}>{label}</Tip> : label}</div>
      {children}
    </>
  );
  return onClick ? (
    <button type="button" onClick={onClick} title={tip} className={`${cls} surface-interactive`}>{body}</button>
  ) : (
    <div className={cls}>{body}</div>
  );
}
const Big = ({ children }: { children: React.ReactNode }) => <div className="text-2xl font-semibold leading-none tabular-nums">{children}</div>;
const Sub = ({ children }: { children: React.ReactNode }) => <div className="min-w-0 break-words text-xs text-muted-foreground">{children}</div>;

// ── charts (inline SVG; the cockpit has no chart lib) ───────────────────────────────────────────

const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const fmtUsd = (n: number) => `US$ ${n.toFixed(2)}`;
/** An agent bucket's cost: a floor (`≥`) when any run in it was not priced in full. */
const fmtBucketUsd = (b: { costUsd: number | null; costPartial?: boolean; unpricedRuns?: number }) =>
  b.costUsd == null ? "—" : `${b.costPartial || (b.unpricedRuns ?? 0) > 0 ? "≥" : ""}${fmtUsd(b.costUsd)}`;

/** One bar per UTC day with a call. A day whose calls reported no tokens is a dashed stub, not a zero bar. */
function TokenBars({ days }: { days: UsageSummary["days"] }) {
  if (!days.length) return <Empty>{S.usage.notMeasured}</Empty>;
  const shown = days.slice(-30);
  const max = Math.max(1, ...shown.map((d) => d.tokens ?? 0));
  return (
    <div className="flex h-40 items-end gap-1" role="img" aria-label={shown.map((d) => `${d.day}: ${d.tokens ?? S.usage.noData}`).join(", ")}>
      {shown.map((d) => (
        <div key={d.day} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1" title={`${d.day} · ${d.tokens == null ? S.usage.noData : `${fmtTokens(d.tokens)} tokens`} · ${d.calls}×${d.costUsd == null ? "" : ` · ${fmtUsd(d.costUsd)}`}`}>
          {d.tokens == null ? (
            <div className="h-2 w-full max-w-10 rounded-sm border border-dashed border-muted-foreground/50" />
          ) : (
            <div className="w-full max-w-10 rounded-sm bg-primary" style={{ height: `${Math.max(2, (d.tokens / max) * 128)}px` }} />
          )}
          <span className="truncate text-[10px] text-muted-foreground">{d.day.slice(5)}</span>
        </div>
      ))}
    </div>
  );
}

/** System > Usage: the CLI's LLM ledger, totals over the daily bars and the per-feature table. */
export function UsageScreen({ usage, agents }: { usage: UsageSummary | null; agents?: AgentsReport | null }) {
  const none = !usage?.calls;
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 lg:p-6">
      <p className="text-xs text-muted-foreground">{S.usage.scope}</p>
      {/* Calls with no answer at all are LLM features that silently did not run: say it first. */}
      {!none && usage && usage.ok === 0 && (
        <p role="alert" className="rounded-lg border border-tone-bad/40 bg-tone-bad/10 px-3 py-2 text-sm text-tone-bad">
          {S.usage.noneAnswered(usage.calls)}{usage.lastError ? ` ${S.usage.lastError} ${usage.lastError}` : ""}
        </p>
      )}
      {/* A feature whose newest calls all came back empty or failed: it is not "quiet", it is not working. */}
      {usage?.uncollected ? (
        <p className="rounded-lg border border-tone-warn/40 bg-tone-warn/10 px-3 py-2 text-sm">{S.usage.uncollected(usage.uncollected)}</p>
      ) : null}
      {usage?.silent?.map((q) => (
        <p key={q.feature} role="alert" className="rounded-lg border border-tone-bad/40 bg-tone-bad/10 px-3 py-2 text-sm text-tone-bad">
          {S.usage.silent(q.feature, q.run, q.lastError?.slice(0, 80) ?? "")}
        </p>
      ))}
      <div className="grid grid-cols-3 gap-3">
        <Tile label={S.usage.tokens}>
          <Big>{usage?.tokens == null ? "—" : fmtTokens(usage.tokens)}</Big>
          <Sub>{none ? S.usage.noData : usage?.unmeasured ? S.usage.unmeasured(usage.unmeasured) : `${fmtTokens(usage?.input ?? 0)} in · ${fmtTokens(usage?.output ?? 0)} out`}</Sub>
        </Tile>
        <Tile label={S.usage.cost}>
          <Big>{usage?.costUsd == null ? "—" : fmtUsd(usage.costUsd)}</Big>
          <Sub>{usage?.costUsd == null ? S.usage.noData : ""}</Sub>
        </Tile>
        <Tile label={S.usage.calls}>
          <Big>{none ? "—" : usage?.calls}</Big>
          <Sub>{none ? S.usage.noData : S.usage.outcomes(usage?.ok ?? 0, usage?.empty ?? 0, usage?.errors ?? 0)}</Sub>
        </Tile>
      </div>
      <Section title={S.usage.daily}>
        <TokenBars days={usage?.days ?? []} />
      </Section>
      {agents?.agents.length ? <AgentsTable agents={agents} /> : null}
      <ToolsPanel />
      {([[S.usage.byRound, usage?.byRound.map((r) => ({ key: r.round, label: S.usage.round(r.round), ...r })) ?? []]] as const).map(([title, rows]) =>
        rows.length ? (
          <Section key={title} title={title}>
            <table className="w-full text-sm">
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key} className="border-b border-border last:border-0">
                    <td className="py-1.5 font-mono text-xs">{r.label}</td>
                    <td className="py-1.5 text-right tabular-nums">{r.tokens == null ? "—" : fmtTokens(r.tokens)}</td>
                    <td className="py-1.5 text-right tabular-nums text-muted-foreground">{r.calls}×</td>
                    <td className="py-1.5 text-right tabular-nums text-muted-foreground">{fmtBucketUsd(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {usage?.unpriced.length ? <Sub>{S.usage.unpriced(usage.unpriced.join(", "))}</Sub> : null}
          </Section>
        ) : null,
      )}
      <Section title={S.usage.byFeature}>
        {usage?.byFeature.length ? (
          <table className="w-full text-sm">
            <tbody>
              {usage.byFeature.map((f) => (
                <tr key={f.feature} className="border-b border-border last:border-0">
                  <td className="py-1.5 font-mono text-xs">{f.feature}</td>
                  <td className="py-1.5 text-right tabular-nums">{f.tokens == null ? "—" : fmtTokens(f.tokens)}</td>
                  <td className="py-1.5 text-right tabular-nums text-muted-foreground">{f.calls}×</td>
                  <td className="py-1.5 text-right tabular-nums text-muted-foreground">{f.costUsd == null ? "—" : fmtUsd(f.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty>{S.usage.notMeasured}</Empty>
        )}
      </Section>
    </div>
  );
}

/** System > Usage > Agentes: one row per agent type (`GET /api/agents`, timeline/agents.ts). A dash is "not measured / not judged", never a 0% or a 100%. */
function AgentsTable({ agents }: { agents: AgentsReport }) {
  const c = S.usage.agentCols;
  const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
  const tok = (x: number | null) => (x === null ? "—" : fmtTokens(x));
  return (
    <Section title={S.usage.agents}>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="py-1.5 font-normal">{c.agent}</th>
            <th className="py-1.5 text-right font-normal">{c.runs}</th>
            <th className="py-1.5 text-right font-normal">{c.min}</th>
            <th className="py-1.5 text-right font-normal">{c.out}</th>
            <th className="py-1.5 text-right font-normal">{c.inCw}</th>
            <th className="py-1.5 text-right font-normal">{c.cacheRd}</th>
            <th className="py-1.5 text-right font-normal">{c.cost}</th>
            <th className="py-1.5 text-right font-normal">{c.firstTry}</th>
            <th className="py-1.5 text-right font-normal">{c.rework}</th>
            <th className="py-1.5 pl-3 font-normal">{c.models}</th>
          </tr>
        </thead>
        <tbody>
          {agents.agents.map((a) => (
            <tr key={a.agent} className="border-b border-border last:border-0">
              <td className="py-1.5 font-mono text-xs">{a.agent}</td>
              <td className="py-1.5 text-right tabular-nums">{a.runs}</td>
              <td className="py-1.5 text-right tabular-nums">{a.avgMinutes ?? "—"}</td>
              <td className="py-1.5 text-right tabular-nums">{tok(a.tokens.avgOutput)}</td>
              <td className="py-1.5 text-right tabular-nums">{tok(a.tokens.avgInputCacheWrite)}</td>
              <td className="py-1.5 text-right tabular-nums">{tok(a.tokens.avgCacheRead)}</td>
              <td className="py-1.5 text-right tabular-nums text-muted-foreground">{a.costUsd === null ? "—" : `${a.costPartial ? "≥" : ""}${fmtUsd(a.costUsd)}`}</td>
              <td className="py-1.5 text-right tabular-nums">{a.firstAttemptApproval.rate === null ? "—" : `${pct(a.firstAttemptApproval.rate)} (${a.firstAttemptApproval.approved}/${a.firstAttemptApproval.judged})`}</td>
              <td className="py-1.5 text-right tabular-nums">{pct(a.rework.pct)}</td>
              <td className="py-1.5 pl-3 font-mono text-xs text-muted-foreground">{Object.entries(a.models).map(([m, n]) => `${m}×${n}`).join(", ") || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Sub>{S.usage.agentsNote}</Sub>
      {agents.notes.map((n) => (
        <Sub key={n}>{n}</Sub>
      ))}
    </Section>
  );
}

const W = 800;
const H = 220;
const PAD = { l: 34, r: 16, t: 12, b: 24 };

export function ScoreChart({ pts }: { pts: RoundPoint[] }) {
  const [hover, setHover] = useState<number | null>(null);
  if (pts.length < 2) return <Empty>{S.empty.scores}</Empty>;
  const lo = Math.max(0, Math.floor((Math.min(...pts.map((p) => p.score)) - 4) / 5) * 5);
  const hi = Math.min(100, Math.ceil((Math.max(...pts.map((p) => p.score)) + 2) / 5) * 5);
  const x = (i: number) => PAD.l + (i / (pts.length - 1)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo || 1)) * (H - PAD.t - PAD.b);
  const ticks = [lo, Math.round((lo + hi) / 2), hi];
  // Scores measured against different goldens are not comparable: mark every change of golden.
  const breaks = pts.flatMap((p, i) => (i > 0 && p.golden && p.golden !== pts[i - 1]!.golden ? [{ i, golden: p.golden }] : []));
  const labelEvery = Math.ceil(pts.length / 12);
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-label={`Score per round: ${pts.map((p) => `${p.label} ${p.score}`).join(", ")}`}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - r.left) / r.width) * W;
          setHover(Math.max(0, Math.min(pts.length - 1, Math.round(((px - PAD.l) / (W - PAD.l - PAD.r)) * (pts.length - 1)))));
        }}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth="1" />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" className="fill-muted-foreground text-xs">{t}</text>
          </g>
        ))}
        {breaks.map((b) => (
          <g key={b.i}>
            <line x1={x(b.i - 0.5)} x2={x(b.i - 0.5)} y1={PAD.t} y2={H - PAD.b} className="stroke-muted-foreground" strokeWidth="1" strokeDasharray="3 3" />
            <text x={x(b.i - 0.5) + 4} y={PAD.t + 9} className="fill-muted-foreground text-xs">golden {b.golden}</text>
          </g>
        ))}
        <polyline points={pts.map((p, i) => `${x(i)},${y(p.score)}`).join(" ")} fill="none" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" className="stroke-primary" />
        {pts.map((p, i) => (
          <circle key={i} cx={x(i)} cy={y(p.score)} r={hover === i ? 5 : 4} className="fill-primary stroke-card" strokeWidth="2" />
        ))}
        {pts.map((p, i) => (i % labelEvery === 0 || i === pts.length - 1 ? <text key={i} x={x(i)} y={H - 6} textAnchor="middle" className="fill-muted-foreground text-xs">{p.label}</text> : null))}
        <text x={x(pts.length - 1)} y={y(pts.at(-1)!.score) - 10} textAnchor="end" className="fill-foreground text-[12px] font-semibold">{pts.at(-1)!.score}</text>
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={H - PAD.b} className="stroke-foreground/30" strokeWidth="1" />}
      </svg>
      {hover !== null && (
        <div className="pointer-events-none absolute top-1 rounded-md border border-border bg-popover px-2 py-1 text-xs shadow-sm" style={{ left: `${(x(hover) / W) * 100}%`, transform: "translateX(-50%)" }}>
          <b>{pts[hover]!.label}</b> <span className="font-mono">{pts[hover]!.score}</span>
          {pts[hover]!.golden && <span className="text-muted-foreground"> · golden {pts[hover]!.golden}</span>}
        </div>
      )}
    </div>
  );
}

const SERIES: Array<{ key: Bucket; label: string; fill: string }> = [
  { key: "done", label: "done", fill: "fill-success" },
  { key: "accepted", label: "accepted", fill: "fill-warning" },
  { key: "remaining", label: "remaining", fill: "fill-muted-foreground/30" },
];

export function ComponentsChart({ series, total, measure }: { series: ReturnType<typeof componentSeries>; total: number; measure: ComponentMeasure }) {
  if (series.moves < 2 || !total) {
    // No history to draw: the shared measure is all we know.
    return <SplitBar total={measure.inUse} segments={SEGMENTS.map((x) => ({ label: x.label, n: measure.segments[x.key], cls: x.cls }))} />;
  }
  const { pts } = series;
  const t0 = pts[0]!.t;
  const t1 = pts.at(-1)!.t;
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0 || 1)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - v / total) * (H - PAD.t - PAD.b);
  // Step after each move: the split holds until the next event.
  const edge = (f: (p: (typeof pts)[number]) => number) => pts.flatMap((p, i) => (i === 0 ? [[x(p.t), y(f(p))]] : [[x(p.t), y(f(pts[i - 1]!))], [x(p.t), y(f(p))]]));
  const layers = SERIES.map((s, k) => {
    const upper = edge((p) => SERIES.slice(0, k + 1).reduce((a, q) => a + p[q.key], 0));
    const lower = edge((p) => SERIES.slice(0, k).reduce((a, q) => a + p[q.key], 0)).reverse();
    return { ...s, d: `M${[...upper, ...lower].map((q) => q.map((n) => n.toFixed(1)).join(",")).join("L")}Z` };
  });
  const day = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`Components over time: ${SERIES.map((s) => `${series.now[s.key]} ${s.label}`).join(", ")}`}>
        {[0, total / 2, total].map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth="1" />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" className="fill-muted-foreground text-xs">{Math.round(t)}</text>
          </g>
        ))}
        {layers.map((l) => <path key={l.key} d={l.d} className={`${l.fill} stroke-card`} strokeWidth="2" />)}
        <text x={PAD.l} y={H - 6} className="fill-muted-foreground text-xs">{day(t0)}</text>
        <text x={W - PAD.r} y={H - 6} textAnchor="end" className="fill-muted-foreground text-xs">{day(t1)}</text>
      </svg>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {SERIES.map((s) => (
          <li key={s.key} className="flex items-center gap-1.5">
            <svg width="10" height="10" aria-hidden><rect width="10" height="10" rx="2" className={s.fill} /></svg>
            <span className="font-mono text-foreground">{series.now[s.key]}</span> {s.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── activity ────────────────────────────────────────────────────────────────────────────────────

/** Bookkeeping the table leaves out; "agent runs" brings the starts and stops back. */
const NOISE = new Set(["work", "measure", "build", "test", "check", "setup", "agent-backgrounded", "run", "parity", "plan-mutation"]);
const RUNS = new Set(["agent-start", "agent-stop"]);
const str = (v: unknown, n = 160) => (typeof v === "string" ? v.slice(0, n) : v === undefined || v === null ? "" : String(v).slice(0, n));

function what(e: HubEvent): string {
  switch (e.type) {
    case "decision": return str(e.text);
    case "commit": return `${str(e.page) ? `${str(e.page)} · ` : ""}${str(e.message ?? e.sha ?? "committed", 100)}`;
    case "phase-change": return `phase → ${str(e.phase)}${e.round ? ` (round ${str(e.round)})` : ""}`;
    case "score": return `score ${str(e.score)} on ${str(e.page)}${e.trend ? ` · ${str(e.trend, 90)}` : ""}`;
    case "status": return `${str(e.name)}: ${str(e.from)} → ${str(e.to)}`;
    case "agent-start": return `started: ${str(e.task)}`;
    case "agent-stop": return e.ok === false ? "stopped with an error" : "finished";
    case "question-parked": return `question parked (${str(e.id)})`;
    case "loop-stop": case "run-parked": case "paused": case "resumed": return str(e.detail ?? e.reason ?? e.type);
    default: return ["text", "reason", "task", "name", "page"].map((k) => str(e[k], 90)).filter(Boolean).join(" · ") || e.type;
  }
}

export function ActivityTable({ events }: { events: HubEvent[] }) {
  // `feed.*`, not `act.*`: the Activity screen filters the same events with its own controls.
  const [typeRaw, setType] = useUrlState("feed.type", text);
  const [agentRaw, setAgent] = useUrlState("feed.agent", text);
  const [q, setQ] = useUrlState("feed.q", text);
  const [runs, setRuns] = useUrlState("feed.runs", flag);
  const [limit, setLimit] = useState(25);
  const base = useMemo(() => events.filter((e) => !NOISE.has(e.type) && (runs || !RUNS.has(e.type))), [events, runs]);
  const types = useMemo(() => [...new Set(base.map((e) => e.type))].sort(), [base]);
  const agents = useMemo(() => [...new Set(base.map((e) => str(e.agent ?? e.by)).filter(Boolean))].sort(), [base]);
  const type = pickFrom(typeRaw, types);
  const agent = pickFrom(agentRaw, agents);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return base
      .filter((e) => (!type || e.type === type) && (!agent || str(e.agent ?? e.by) === agent) && (!needle || what(e).toLowerCase().includes(needle)))
      .reverse();
  }, [base, type, agent, q]);
  const shown = rows.slice(0, limit);
  const fresh = useFresh(shown.map((e) => `${e.ts}-${e.type}`));
  const today = new Date().toDateString();
  const when = (ts: string) => {
    const d = new Date(ts);
    return d.toDateString() === today ? d.toLocaleTimeString([], { hour12: false }) : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit" })}`;
  };
  const ctl = "h-8 rounded-lg border border-input bg-background px-2 text-xs";
  return (
    <Section
      title={S.section.activity}
      right={
        <div className="flex flex-wrap items-center gap-2">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search activity" className={`${ctl} w-40`} />
          <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Event type" className={ctl}>
            <option value="">All events</option>
            {types.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <select value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agent" className={ctl}>
            <option value="">Any agent</option>
            {agents.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={runs} onChange={(e) => setRuns(e.target.checked)} /> agent runs</label>
        </div>
      }
    >
      {shown.length ? (
        <>
          <table className="w-full table-fixed text-sm">
            <thead className="text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr><th className="w-32 pb-2 font-medium">Time</th><th className="w-44 pb-2 font-medium">Agent</th><th className="pb-2 font-medium">What</th></tr>
            </thead>
            <tbody>
              {shown.map((e, i) => (
                <tr key={`${e.ts}-${e.type}-${rows.length - i}`} className={`border-t border-border ${fresh.has(`${e.ts}-${e.type}`) ? "anim-row" : ""}`}>
                  <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">{when(e.ts)}</td>
                  <td className="py-2 pr-3 text-xs">{(() => { const a = str(e.agent ?? e.by); return a ? <span className="flex items-center gap-2"><AgentAvatar agent={a} size="sm" /><span className="truncate">{agentName(a)}</span></span> : "—"; })()}</td>
                  <td className="py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant="outline" className="shrink-0 text-xs">{e.type}</Badge>
                      <span className="min-w-0 truncate" title={what(e)}>{what(e)}</span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > shown.length && (
            <button type="button" onClick={() => setLimit(limit + 50)} className="mt-3 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent">Show more ({rows.length - shown.length} older)</button>
          )}
        </>
      ) : (
        <Empty>{S.empty.noEvents}</Empty>
      )}
    </Section>
  );
}

import { useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { foldStatuses } from "../lib/fold.ts";
import { type Agent, type HubEvent, type HubOverview, type LibComponent, type PlanOverview, type Question, type RoundSummary, ago, loadRoundText, tool } from "../lib/hub.ts";
import { Elapsed, Empty, Num, Section, Skeleton, SplitBar, StatusDot, Stepper } from "./hub-parts.tsx";

export const TONE: Record<string, { label: string; ring: string; dot: string }> = {
  running: { label: "RUNNING", ring: "border-success/40", dot: "bg-success animate-pulse" },
  waiting: { label: "WAITING", ring: "border-border", dot: "bg-muted-foreground" },
  paused: { label: "PAUSED", ring: "border-warning/50 bg-warning/10", dot: "bg-warning" },
  stopped: { label: "STOPPED", ring: "border-destructive/50 bg-destructive/10", dot: "bg-destructive" },
  "no-events": { label: "NO EVENTS YET", ring: "border-border", dot: "bg-muted-foreground" },
};

function Trend({ scores }: { scores: HubOverview["scores"] }) {
  const pts = scores.map((s) => s.score).filter((n): n is number => typeof n === "number");
  if (pts.length < 2) return <span className="font-mono text-2xl">{pts[0] ?? "—"}</span>;
  const lo = Math.min(...pts, 0);
  const hi = Math.max(...pts, 100);
  const path = pts.map((p, i) => `${(i / (pts.length - 1)) * 100},${30 - ((p - lo) / (hi - lo)) * 28}`).join(" ");
  const d = pts[pts.length - 1]! - pts[pts.length - 2]!;
  return (
    <span className="flex items-center gap-3">
      <span className="font-mono text-2xl"><Num value={pts[pts.length - 1]!} /></span>
      <span className={`font-mono text-xs ${d >= 0 ? "text-success" : "text-destructive"}`}>{d >= 0 ? "+" : ""}{d}</span>
      <svg viewBox="0 0 100 32" className="h-8 w-24" aria-label={`last scores ${pts.join(", ")}`}>
        <polyline points={path} fill="none" stroke="currentColor" strokeWidth="2" className="text-brand" />
      </svg>
    </span>
  );
}

export function NowAgents({ agents, lost }: { agents: Agent[]; lost: number }) {
  const lostLine = lost > 0 && <p className="mt-1.5 text-xs text-muted-foreground">{lost} lost (session ended)</p>;
  if (!agents.length) return <><p className="text-sm text-muted-foreground">No agent running.</p>{lostLine}</>;
  return (
    <>
    <ul className="space-y-1.5">
      {agents.map((a, i) => (
        <li key={`${a.agent}-${a.startedAt}-${i}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
          <StatusDot status="running" size="size-2" />
          <b>{a.agent}</b>
          {a.component && <Badge variant="outline" className="font-mono text-[10px]">{a.component}</Badge>}
          {a.page && a.page.length <= 48 && <span className="font-mono text-xs text-muted-foreground">{a.page}</span>}
          <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground"><Elapsed since={a.startedAt} /></span>
          {a.task && <span className="w-full truncate text-xs text-muted-foreground">{a.task}</span>}
        </li>
      ))}
    </ul>
    {lostLine}
    </>
  );
}

export function RoundCard({ s, clamp = "line-clamp-2" }: { s: RoundSummary; clamp?: string }) {
  const [full, setFull] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen((o) => !o);
  // The whole rounds/<n>.md is long; it loads only when asked for.
  async function showFile() {
    if (s.file) setFull((await loadRoundText(s.file)) ?? "(file not readable)");
  }
  const d = s.scoreDelta;
  return (
    <article className="anim-in rounded-lg border border-border p-3">
      <button type="button" onClick={toggle} className="flex w-full flex-wrap items-center gap-2 text-left" aria-expanded={open}>
        <b className="text-sm">Round {s.round}</b>
        {s.score !== undefined && <span className="font-mono text-sm">{s.score}</span>}
        {d !== undefined && <span className={`font-mono text-xs ${d >= 0 ? "text-success" : "text-destructive"}`}>{d >= 0 ? "+" : ""}{d}</span>}
        {s.golden && <Badge variant="outline" className="text-[10px]">{s.golden}</Badge>}
        {s.from === "file" && <Badge variant="outline" className="text-[10px] text-muted-foreground">from rounds/{s.file}</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">{s.ts ? `${ago(s.ts)} ago` : ""}</span>
      </button>
      {s.text && <p className={`mt-1.5 text-sm text-muted-foreground ${open ? "" : clamp}`}>{s.text}</p>}
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {s.prs && s.prs.length > 0 && (
          <span>PRs merged: {s.prs.map((p) => <span key={p.n} className="mr-1 font-mono" title={p.title}>#{p.n}</span>)}</span>
        )}
        {(s.cardsClosed !== undefined || s.cardsOpened !== undefined) && <span>cards closed {s.cardsClosed ?? 0} · opened {s.cardsOpened ?? 0}</span>}
        {s.hunt && <span>hunter tested {s.hunt.tested ?? "?"} · found {s.hunt.found ?? 0} · filed {s.hunt.filed ?? 0}</span>}
      </div>
      {open && (
        <div className="mt-2 space-y-2 text-xs">
          {s.prs?.map((p) => <div key={p.n}><span className="font-mono">#{p.n}</span> {p.title}</div>)}
          {s.decisions && s.decisions.length > 0 && (
            <div><div className="font-semibold">Delegated decisions</div>{s.decisions.map((x, i) => <div key={i}><span className="text-muted-foreground">{x.surface}:</span> {x.decision}</div>)}</div>
          )}
          {s.deferred && s.deferred.length > 0 && (
            <div><div className="font-semibold">Deferred</div>{s.deferred.map((x, i) => <div key={i}>{x.item} <span className="text-muted-foreground">— {x.reason}</span></div>)}</div>
          )}
          {s.next && s.next.length > 0 && (
            <div><div className="font-semibold">Next</div><ol className="list-decimal pl-4">{s.next.slice(0, 3).map((x, i) => <li key={i}>{x}</li>)}</ol></div>
          )}
          {s.file && full === null && <button type="button" onClick={showFile} className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent">Show the full round file</button>}
          {full !== null && <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-[11px]">{full}</pre>}
        </div>
      )}
    </article>
  );
}

export function QuestionCard({ q, onAnswered }: { q: Question; onAnswered: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-border">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-start gap-2 p-2.5 text-left">
        <span className={`line-clamp-2 flex-1 text-sm ${open ? "line-clamp-none" : ""}`}>{q.question}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{open ? "less" : "answer"}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-border p-2.5">
          {q.applied && <p className="text-xs text-muted-foreground">Run went on with: {q.applied}</p>}
          <div className="flex flex-wrap gap-1.5">
            {(q.options ?? []).map((o) => (
              <button key={o} type="button" className="rounded-md border border-border px-2 py-1.5 text-left text-xs hover:bg-accent" onClick={async () => { await tool("ANSWER_QUESTION", { id: q.id, answer: o }); onAnswered(); }}>{o}</button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Questions({ qs, onAnswered }: { qs: Question[]; onAnswered: () => void }) {
  const open = qs.filter((q) => q.status === "open");
  if (!open.length) return null;
  return (
    <Section title="Waiting on you" right={`${open.length} open`}>
      <div className="space-y-2">{open.map((q) => <QuestionCard key={q.id} q={q} onAnswered={onAnswered} />)}</div>
    </Section>
  );
}

/** The one glance: is it going, which step, how long, what score. Everything below is detail. */
function StatusCard({ hub }: { hub: HubOverview }) {
  const { status, reason, lastEventAt } = hub.runState;
  const t = TONE[status] ?? TONE.stopped!;
  const s = hub.state;
  const cur = hub.round?.steps.find((x) => x.state === "current")?.label ?? s?.phase;
  const b = s?.budget;
  return (
    <section className={`rounded-xl border bg-card p-3 ${t.ring}`} aria-label="run status">
      <div className="flex items-center gap-2">
        <StatusDot status={status} active={hub.agents.length > 0} />
        <span className="text-sm font-bold tracking-wide">{t.label}</span>
        <span className="ml-auto text-xs text-muted-foreground">last event {ago(lastEventAt)} ago</span>
      </div>
      {reason && <p className="mt-1 text-sm">{reason}</p>}
      <div className="mt-2 flex flex-wrap items-end gap-x-4 gap-y-1">
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Step</div>
          <div className="text-base font-semibold">{cur ?? "—"}{hub.stepSince ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{ago(hub.stepSince)}</span> : null}</div>
        </div>
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Round</div>
          <div className="text-base font-semibold">{s?.round ?? "—"}{b?.fixRounds ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">fix budget {b.used ?? 0}/{b.fixRounds}</span> : null}</div>
        </div>
        <div className="ml-auto"><Trend scores={hub.scores} /></div>
      </div>
    </section>
  );
}

export function OverviewScreen({ hub, plan, library, events, questions, onRefresh }: {
  hub: HubOverview | null;
  plan: PlanOverview | null;
  library: LibComponent[];
  events: HubEvent[];
  questions: Question[];
  onRefresh: () => void;
}) {
  // Status overlay from `status` events, so the bars move between refreshes.
  const comps = useMemo(() => {
    const st = foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events);
    const verified = new Map((plan?.components ?? []).map((c) => [c.name, c.verified]));
    return library.map((c) => ({ name: c.name, status: st.get(c.name)?.status ?? c.status ?? "pending", verified: verified.get(c.name) ?? null }));
  }, [library, events, plan]);
  // Mutually exclusive, by precedence: verified > accepted > done > skipped > partial > remaining.
  const seg = useMemo(() => {
    const o = { verified: 0, accepted: 0, done: 0, skipped: 0, partial: 0, remaining: 0 };
    for (const c of comps) {
      if (c.verified === "pass" && c.status !== "as-is") o.verified++;
      else if (c.status === "as-is" || c.status === "upgrade") o.accepted++;
      else if (c.status === "done") o.done++;
      else if (c.status === "skipped" || c.status === "vanished") o.skipped++;
      else if (c.status === "partial") o.partial++;
      else o.remaining++;
    }
    return o;
  }, [comps]);
  const pagesBy = plan?.progress?.pages.byStatus ?? {};
  const pagesTotal = plan?.progress?.pages.total ?? 0;

  if (!hub) return <div className="mx-auto w-full max-w-5xl space-y-3 p-3 sm:p-4" aria-busy aria-label="Reading the run"><Skeleton className="h-28" /><Skeleton className="h-40" /><Skeleton className="h-24" /></div>;
  const s = hub.state;
  const taskSummary = Object.entries(hub.counts.tasks).map(([k, v]) => `${v} ${k}`).join(" · ");
  return (
    <div className="mx-auto w-full max-w-5xl space-y-3 p-3 sm:p-4">
      <StatusCard hub={hub} />

      <Section title="Where the run is" right={s?.phase ? `phase ${s.phase}` : undefined}>
        <Stepper steps={hub.phases} />
        {hub.round && (
          <div className="mt-3 border-t border-border pt-3">
            <div className="mb-1.5 text-xs text-muted-foreground">This round</div>
            <Stepper steps={hub.round.steps} />
          </div>
        )}
        <div className="mt-3 border-t border-border pt-3">
          <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Now</div>
          <NowAgents agents={hub.agents} lost={hub.lostAgents} />
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Owner tasks: {taskSummary || "none"} · queue {hub.counts.queue}
        </p>
      </Section>

      <Questions qs={questions} onAnswered={onRefresh} />

      <Section title="Rounds" right={`${hub.summaries.length}`}>
        {hub.summaries.length ? <div className="space-y-2">{hub.summaries.map((r) => <RoundCard key={r.round} s={r} />)}</div> : <Empty>No round has closed yet.</Empty>}
      </Section>

      <Section title="Components" right={`${comps.length} total`}>
        <SplitBar
          total={comps.length}
          segments={[
            { label: "verified", n: seg.verified, cls: "bg-success" },
            { label: "done (not verified)", n: seg.done, cls: "bg-chart-1" },
            { label: "accepted (as-is / upgrade)", n: seg.accepted, cls: "bg-warning" },
            { label: "skipped / vanished", n: seg.skipped, cls: "bg-muted-foreground/40" },
            { label: "partial", n: seg.partial, cls: "bg-chart-3" },
            { label: "remaining", n: seg.remaining, cls: "bg-border" },
          ]}
        />
      </Section>
      <Section title="Pages" right={`${pagesTotal} total`}>
        <SplitBar
          total={pagesTotal}
          segments={[
            { label: "done", n: pagesBy.done ?? 0, cls: "bg-success" },
            { label: "code", n: pagesBy.code ?? 0, cls: "bg-chart-1" },
            { label: "skipped", n: pagesBy.skipped ?? 0, cls: "bg-muted-foreground/40" },
            { label: "pending", n: pagesBy.pending ?? 0, cls: "bg-border" },
          ]}
        />
      </Section>
    </div>
  );
}

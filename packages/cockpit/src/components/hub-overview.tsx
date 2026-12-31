import { useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type Agent, type HubEvent, type HubOverview, type LibComponent, type PlanOverview, type Question, type RoundSummary, type Unpublished, ago, loadRoundText } from "../lib/hub.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { SEGMENTS, headline, libraryRows, measureComponents } from "../lib/progress.ts";
import { Elapsed, Empty, Section, Skeleton, SplitBar, StatusDot } from "./hub-parts.tsx";
import { VerdictStrip, WhereSection } from "./hub-verdict.tsx";
import { WaitingList } from "./hub-waiting.tsx";
import { GoLive } from "./hub-golive.tsx";
import { CoverageSection } from "./hub-coverage.tsx";
import { RoutesSection } from "./hub-routes.tsx";
import { CapabilitiesSection } from "./hub-capabilities.tsx";
import { ContractSection } from "./hub-contract.tsx";
import { RunSection } from "./hub-run.tsx";
import { MilestonesPanel, TimePanel, useMilestones } from "./hub-time.tsx";
import { S } from "../lib/strings.ts";
import { LaunchNote } from "./hub-wizard.tsx";
import { lostText, unpublishedText } from "../lib/time.ts";

export const TONE: Record<string, { label: string; ring: string; dot: string }> = {
  running: { label: S.status.running!, ring: "border-success/40", dot: "bg-success animate-pulse" },
  waiting: { label: S.status.waiting!, ring: "border-border", dot: "bg-muted-foreground" },
  paused: { label: S.status.paused!, ring: "border-warning/50 bg-warning/10", dot: "bg-warning" },
  stopped: { label: S.status.stopped!, ring: "border-destructive/50 bg-destructive/10", dot: "bg-destructive" },
  "no-events": { label: S.status["no-events"]!, ring: "border-border", dot: "bg-muted-foreground" },
};

export function NowAgents({ agents, lost, lostDetail, unpublished }: { agents: Agent[]; lost: number; lostDetail?: HubOverview["lost"]; unpublished?: Unpublished[] }) {
  // A lost agent with a recorded halt reads as that halt; the rest stay "perdidos" (nothing recorded why).
  const withHalt = (lostDetail ?? []).filter((a) => a.halt);
  const plain = lost - withHalt.length;
  const lostLine = (
    <>
      {withHalt.map((a, i) => <p key={`${a.agent}-${i}`} className="mt-1.5 text-xs text-tone-warn" data-testid="lost-halt">{agentName(a.agent)}: {lostText(a.halt)}</p>)}
      {plain > 0 && <p className="mt-1.5 text-xs text-muted-foreground">{plain} {S.sub.lost}</p>}
      {(unpublished ?? []).map((w) => <p key={w.worktree} className="mt-1.5 text-xs text-tone-warn" data-testid="unpublished" title={w.worktree}>{unpublishedText(w)} · <span className="font-mono">{w.worktree}</span></p>)}
    </>
  );
  if (!agents.length) return <><p className="text-sm text-muted-foreground">{S.empty.noAgent}</p>{lostLine}</>;
  return (
    <>
    <ul className="space-y-1.5">
      {agents.map((a, i) => (
        <li key={`${a.agent}-${a.startedAt}-${i}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
          <StatusDot status="running" size="size-2" />
          <AgentAvatar agent={a.agent} now={a.component ?? a.task} />
          <b>{agentName(a.agent)}</b>
          {a.component && <Badge variant="outline" className="font-mono text-xs">{a.component}</Badge>}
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
    <article className="anim-in rounded-lg border border-border p-3 [overflow-wrap:anywhere]">
      <button type="button" onClick={toggle} className="flex w-full flex-wrap items-center gap-2 text-left" aria-expanded={open}>
        <b className="text-sm">Round {s.round}</b>
        {s.score !== undefined && <span className="font-mono text-sm">{s.score}</span>}
        {d !== undefined && <span className={`font-mono text-xs ${d >= 0 ? "text-tone-ok" : "text-tone-bad"}`}>{d >= 0 ? "+" : ""}{d}</span>}
        {s.golden && <Badge variant="outline" className="text-xs">{s.golden}</Badge>}
        {s.from === "file" && <Badge variant="outline" className="text-xs text-muted-foreground">from rounds/{s.file}</Badge>}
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
          {full !== null && <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-xs">{full}</pre>}
        </div>
      )}
    </article>
  );
}

export function OverviewScreen({ hub, plan, library, events, questions, onRefresh, onOpen }: {
  onOpen?: (link: string) => void;
  hub: HubOverview | null;
  plan: PlanOverview | null;
  library: LibComponent[];
  events: HubEvent[];
  questions: Question[];
  onRefresh: () => void;
}) {
  const m = useMemo(() => measureComponents(libraryRows(library, events)), [library, events]);
  const pagesBy = plan?.progress?.pages.byStatus ?? {};
  const pagesTotal = plan?.progress?.pages.total ?? 0;
  const ms = useMilestones(hub);

  if (!hub) return <div className="mx-auto w-full max-w-5xl space-y-3 p-3 sm:p-4" aria-busy aria-label={S.empty.reading}><Skeleton className="h-28" /><Skeleton className="h-40" /><Skeleton className="h-24" /></div>;
  const taskSummary = Object.entries(hub.counts.tasks).map(([k, v]) => `${v} ${k}`).join(" · ");
  return (
    <div className="mx-auto w-full max-w-5xl space-y-3 p-3 sm:p-4">
      <LaunchNote />
      <VerdictStrip hub={hub} questions={questions} ms={ms} onRefresh={onRefresh} />
      <WaitingList questions={questions} onAnswered={onRefresh} />
      <GoLive hub={hub} onOpen={onOpen} />
      <CoverageSection hub={hub} onOpen={onOpen} />
      <ContractSection />
      <RunSection />
      <CapabilitiesSection />
      <RoutesSection />
      <WhereSection hub={hub} />
      <Section title={S.section.now}>
        <NowAgents agents={hub.agents} lost={hub.lostAgents} lostDetail={hub.lost} unpublished={hub.unpublished} />
        <p className="mt-3 text-xs text-muted-foreground">
          Suas tarefas: {taskSummary || "nenhuma"} · {hub.counts.queue} {S.sub.queue}
        </p>
      </Section>

      <MilestonesPanel data={ms} />
      <TimePanel hub={hub} />

      <Section title={S.section.rounds} right={`${hub.summaries.length}`}>
        {hub.summaries.length ? <div className="space-y-2">{hub.summaries.map((r) => <RoundCard key={r.round} s={r} />)}</div> : <Empty>{S.empty.noRound}</Empty>}
      </Section>

      <Section title={S.tile.components} right={`${m.inUse} em uso · ${m.total} no total`}>
        <div className="mb-2 text-2xl font-semibold tabular-nums">{headline(m)}</div>
        <SplitBar total={m.inUse} segments={SEGMENTS.map((x) => ({ label: x.label, n: m.segments[x.key], cls: x.cls }))} />
        {m.notSeen > 0 && <p className="mt-2 text-xs text-tone-warn">{m.notSeen} não vistos em nenhuma página — revisar</p>}
      </Section>
      <Section title={S.tile.pages} right={S.total(pagesTotal)}>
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

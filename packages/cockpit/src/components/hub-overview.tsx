/** The agents panel and the round card, shared by the first screen's details and the MCP App. */
import { useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type Agent, type HubOverview, type RoundSummary, type Unpublished, ago, loadRoundText } from "../lib/hub.ts";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { Elapsed, StatusDot } from "./hub-parts.tsx";
import { S } from "../lib/strings.ts";
import { lostText, unpublishedText } from "../lib/time.ts";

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
    if (s.file) setFull((await loadRoundText(s.file)) ?? S.roundCard.unreadable);
  }
  const d = s.scoreDelta;
  return (
    <article className="anim-in rounded-lg border border-border p-3 [overflow-wrap:anywhere]">
      <button type="button" onClick={toggle} className="flex w-full flex-wrap items-center gap-2 text-left" aria-expanded={open}>
        <b className="text-sm">{S.optimize.round(s.round)}</b>
        {s.score !== undefined && <span className="font-mono text-sm">{s.score}</span>}
        {d !== undefined && <span className={`font-mono text-xs ${d >= 0 ? "text-tone-ok" : "text-tone-bad"}`}>{d >= 0 ? "+" : ""}{d}</span>}
        {s.golden && <Badge variant="outline" className="text-xs">{s.golden}</Badge>}
        {s.from === "file" && <Badge variant="outline" className="text-xs text-muted-foreground">{S.roundCard.fromFile(s.file ?? "")}</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">{s.ts ? S.optimize.ago(ago(s.ts)) : ""}</span>
      </button>
      {s.text && <p className={`mt-1.5 text-sm text-muted-foreground ${open ? "" : clamp}`}>{s.text}</p>}
      {s.optimize && <OptimizeRound o={s.optimize} open={open} />}
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {s.prs && s.prs.length > 0 && (
          <span>{S.roundCard.prs} {s.prs.map((p) => <span key={p.n} className="mr-1 font-mono" title={p.title}>#{p.n}</span>)}</span>
        )}
        {(s.cardsClosed !== undefined || s.cardsOpened !== undefined) && <span>{S.roundCard.cards(s.cardsClosed ?? 0, s.cardsOpened ?? 0)}</span>}
        {s.hunt && <span>{S.roundCard.hunt(s.hunt.tested ?? "?", s.hunt.found ?? 0, s.hunt.filed ?? 0)}</span>}
      </div>
      {open && (
        <div className="mt-2 space-y-2 text-xs">
          {s.prs?.map((p) => <div key={p.n}><span className="font-mono">#{p.n}</span> {p.title}</div>)}
          {s.decisions && s.decisions.length > 0 && (
            <div><div className="font-semibold">{S.roundCard.decisions}</div>{s.decisions.map((x, i) => <div key={i}><span className="text-muted-foreground">{x.surface}:</span> {x.decision}</div>)}</div>
          )}
          {s.deferred && s.deferred.length > 0 && (
            <div><div className="font-semibold">{S.roundCard.deferred}</div>{s.deferred.map((x, i) => <div key={i}>{x.item} <span className="text-muted-foreground">— {x.reason}</span></div>)}</div>
          )}
          {s.next && s.next.length > 0 && (
            <div><div className="font-semibold">{S.roundCard.next}</div><ol className="list-decimal pl-4">{s.next.slice(0, 3).map((x, i) => <li key={i}>{x}</li>)}</ol></div>
          )}
          {s.file && full === null && <button type="button" onClick={showFile} className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent">{S.roundCard.showFile}</button>}
          {full !== null && <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-xs">{full}</pre>}
        </div>
      )}
    </article>
  );
}

/** An optimize run's round: what it tried, how it ended, and each page and viewport before and after. */
function OptimizeRound({ o, open }: { o: NonNullable<RoundSummary["optimize"]>; open: boolean }) {
  const T = S.optimize;
  return (
    <div className="mt-1.5 text-sm" data-testid="optimize-round">
      <p>
        <span className="text-muted-foreground">{T.tried}:</span> {o.cause ? <span className="font-mono">{o.causeTitle ?? o.cause}</span> : T.noCause}
        {" · "}
        <span className={o.kept ? "text-tone-ok" : "text-muted-foreground"}>{T.status[o.status] ?? o.status}</span>
        {o.pr !== undefined && <span className="ml-2 font-mono text-xs text-muted-foreground">{T.pr(o.pr)}</span>}
      </p>
      {open && o.pages.length > 0 && (
        <ul className="mt-1 space-y-0.5 font-mono text-xs">
          {o.pages.map((p) => (
            <li key={p.at}>{p.at}: {T.before} {p.before ?? "—"} → {T.after} {p.after ?? "—"}{p.heap && T.heap(p.heap.before, p.heap.after)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

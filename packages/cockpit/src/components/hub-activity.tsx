import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type Row, activityRows, byDay, holdRows, shownLine } from "../lib/activity.ts";
import { askEvent } from "../lib/ask.ts";
import { type HubEvent, lastSeq, tool } from "../lib/hub.ts";
import { agentKey, agentOptions } from "../lib/personas.ts";
import { S, eventWord } from "../lib/strings.ts";
import { flag, pickFrom, text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { AgentAvatar, agentName as personaName } from "./agent-avatar.tsx";
import { AskButton } from "./hub-ask.tsx";
import { Empty, Section, Skeleton, useFresh } from "./hub-parts.tsx";

export { activityRows };

const when = (ts: string) => new Date(ts).toLocaleTimeString([], { hour12: false });
const dayName = (day: string) => {
  const d = new Date();
  if (day === d.toDateString()) return S.activity.today;
  d.setDate(d.getDate() - 1);
  if (day === d.toDateString()) return S.activity.yesterday;
  return new Date(day).toLocaleDateString("pt-BR", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
};

interface Hunt {
  round: number | null;
  rounds?: number[];
  byRound?: Array<{ round: number; found: number }>;
  tested?: { cells?: number; unread?: number } | number | unknown;
  findings: Array<{ id?: string; severity?: string; title?: string; disposition?: string; filed?: unknown }>;
}

/** Below the timeline in the browser only: the App is one file with a size budget. */
export function HunterPanel() {
  const [hunt, setHunt] = useState<Hunt | null>(null);
  const [round, setRound] = useState<string>("");
  // Default: the newest round that found something; an empty latest round is said, not hidden behind "no findings".
  const [failed, setFailed] = useState(false);
  const load = (r?: string) =>
    void tool<Hunt>("HUNT", r ? { round: r } : {}).then((h) => {
      setFailed("error" in h);
      setHunt("error" in h ? null : h);
    });
  useEffect(() => load(round || undefined), [round]);
  const [latest, setLatest] = useState<Hunt | null>(null);
  useEffect(() => void tool<Hunt>("HUNT").then((h) => setLatest("error" in h ? null : h)), []);
  const by = latest?.byRound ?? [];
  const lastWith = by.find((b) => b.found > 0)?.round;
  useEffect(() => {
    if (!round && latest && latest.round !== null && latest.findings.length === 0 && lastWith) setRound(String(lastWith));
  }, [latest, lastWith, round]);
  const tested = hunt?.tested && typeof hunt.tested === "object" ? (hunt.tested as { cells?: number }).cells : typeof hunt?.tested === "number" ? hunt.tested : undefined;
  return (
    <Section
      title="Hunter"
      right={
        by.length ? (
          <select value={round || String(latest?.round ?? "")} onChange={(e) => setRound(e.target.value)} className="h-7 rounded-md border border-input bg-background px-1.5 text-xs" aria-label="Rodada da caça">
            {by.map((b) => <option key={b.round} value={b.round}>rodada {b.round} · {b.found} achados</option>)}
          </select>
        ) : undefined
      }
    >
      {hunt?.findings?.length ? (
        <ul className="space-y-1.5 text-sm">
          {hunt.findings.map((f, i) => (
            <li key={f.id ?? i} className="flex flex-wrap items-center gap-1.5">
              <Badge variant={f.severity === "high" || f.severity === "critical" ? "destructive" : "outline"} className="text-xs">{f.severity ?? "?"}</Badge>
              <span className="min-w-0 flex-1">{f.title}</span>
              {f.disposition && <span className="text-xs text-muted-foreground">{f.disposition}</span>}
            </li>
          ))}
        </ul>
      ) : hunt && hunt.round !== null ? (
        <Empty>Rodada {hunt.round}: nenhum achado{tested !== undefined ? ` (${tested} células testadas)` : ""}.</Empty>
      ) : failed ? (
        <p role="alert" className="py-6 text-center text-sm text-tone-bad">{S.activity.huntFailed}</p>
      ) : (
        <Empty>Nenhum arquivo hunt/round-N.json ainda.</Empty>
      )}
    </Section>
  );
}

/** `read`: what the last read of the log answered. Without it an empty list cannot say why it is empty. */
/** @param words, label the web hub's plain words for events (event-words.ts); the MCP App has no room for them */
export function ActivityScreen({ events, read, children, words, label = eventWord }: { events: HubEvent[]; read: "loading" | "failed" | "ok"; children?: ReactNode; words?: (all: HubEvent[]) => (e: HubEvent) => Partial<Row> | null; label?: (t: string) => string }) {
  const [noise, setNoise] = useUrlState("act.noise", flag);
  const [typeRaw, setType] = useUrlState("act.type", text);
  const [agentRaw, setAgent] = useUrlState("act.agent", text);
  const [q, setQ] = useUrlState("act.q", text);
  const [limit, setLimit] = useState(60);
  const all = useMemo(() => activityRows(events, noise, words?.(events)), [events, noise, words]);
  const types = useMemo(() => [...new Set(all.map((r) => r.type))].sort(), [all]);
  const agentOpts = useMemo(() => agentOptions(all.map((r) => r.agent).filter((a): a is string => !!a)), [all]);
  const agents = useMemo(() => agentOpts.map((o) => o.value), [agentOpts]);
  const type = pickFrom(typeRaw, types);
  const agent = pickFrom(agentRaw, agents);
  const rows = useMemo(() => {
    const n = q.trim().toLowerCase();
    return all.filter((r) => (!type || r.type === type) && (!agent || (r.agent ? agentKey(r.agent) : "") === agent) && (!n || `${r.what} ${r.component ?? ""} ${r.page ?? ""}`.toLowerCase().includes(n)));
  }, [all, type, agent, q]);
  // Nothing is inserted above a reader who scrolled down: what arrives waits, counted, until they ask for it.
  const newest = useMemo(() => lastSeq(events), [events]);
  const [held, setHeld] = useState<number | null>(null);
  const { shown: ready, waiting } = holdRows(rows, held, newest);
  const now = useRef({ newest, waiting });
  now.current = { newest, waiting };
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The page scrolls, not this list, and in a different element in the browser and in the App: hence no scroll listener.
    const io = new IntersectionObserver((seen) =>
      setHeld((h) => (seen.at(-1)?.isIntersecting ? (now.current.waiting ? h : null) : (h ?? (now.current.newest || null)))),
    );
    if (top.current) io.observe(top.current);
    return () => io.disconnect();
  }, []);
  const showNew = () => {
    setHeld(null);
    top.current?.scrollIntoView({ block: "center" });
  };
  const clear = () => {
    setQ("");
    setType("");
    setAgent("");
    if (!all.length) setNoise(true);
  };
  const shown = ready.slice(0, limit);
  const fresh = useFresh(shown.map((r) => r.key));
  const ctl = "h-8 rounded-lg border border-input bg-background px-2 text-xs";
  return (
    <div className="w-full space-y-4 p-3 sm:p-4 xl:p-6">
      <Section
        title="Atividade"
        right={
          <div className="flex flex-wrap items-center gap-2">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar" aria-label="Buscar" className={`${ctl} w-40`} />
            <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Tipo" className={ctl}>
              <option value="">Todos os tipos</option>
              {types.map((t) => <option key={t} value={t}>{label(t)}</option>)}
            </select>
            <select value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agente" className={ctl}>
              <option value="">Qualquer agente</option>
              {agentOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={noise} onChange={(e) => setNoise(e.target.checked)} /> incluir ruído</label>
          </div>
        }
      >
        <div ref={top} className="h-px" />
        {/* No height of its own: neither notice may push the row being read. */}
        <div className="sticky top-2 z-10 flex h-0 items-start justify-center gap-2 text-xs" role="status">
          {waiting > 0 && <button type="button" onClick={showNew} className="shrink-0 rounded-full bg-primary px-3 py-1.5 font-medium text-primary-foreground shadow-md">{S.activity.waiting(waiting)}</button>}
          {read === "failed" && events.length > 0 && <span className="rounded-full border border-border bg-popover px-3 py-1.5 text-tone-warn shadow-md">{S.activity.stale}</span>}
        </div>
        {shown.length ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-sm">
                <thead className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr><th className="w-28 pb-2 font-medium">Quando</th><th className="w-44 pb-2 font-medium">Agente</th><th className="pb-2 font-medium">O quê</th><th className="w-56 pb-2 font-medium">Alvo</th><th className="w-24 pb-2 font-medium">Resultado</th></tr>
                </thead>
                {byDay(shown).map((g) => (
                <tbody key={g.day}>
                  <tr className="border-t border-border"><th colSpan={5} scope="rowgroup" className="pt-4 pb-1.5 text-left text-xs font-semibold">{dayName(g.day)}</th></tr>
                  {g.rows.map((r) => (
                    <tr key={r.key} className={`border-t border-border align-top ${fresh.has(r.key) ? "anim-row" : ""}`}>
                      <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">{when(r.ts)}</td>
                      <td className="py-2 pr-3"><span className="flex items-center gap-2 text-xs">{r.agent ? <AgentAvatar agent={r.agent} now={r.component ?? r.page} /> : <span className="size-6" />}{r.agent ? personaName(r.agent) : "—"}</span></td>
                      <td className="py-2 pr-3"><Badge variant="outline" className="mr-1.5 text-xs" title={r.type}>{label(r.type)}</Badge><span className="break-words">{shownLine(r.type, r.what)}</span>{r.n > 1 && <span className="ml-1 text-xs text-muted-foreground">×{r.n}</span>}</td>
                      <td className="py-2 pr-3"><span className="flex flex-wrap gap-1">{r.component && <Badge variant="outline" className="font-mono text-xs">{r.component}</Badge>}{r.page && <span className="font-mono text-xs text-muted-foreground">{r.page}</span>}</span></td>
                      <td className="py-2 text-xs">{r.result ? <span className={r.result.ok ? "text-tone-ok" : "text-tone-bad"}>{r.result.text}</span> : <span className="text-muted-foreground">{r.type === "agent-start" ? "em andamento" : ""}</span>}<AskButton id={`event:${r.key}`} text={() => askEvent(r)} compact /></td>
                    </tr>
                  ))}
                </tbody>
                ))}
              </table>
            </div>
            {ready.length > shown.length && <button type="button" onClick={() => setLimit(limit + 100)} className="mt-3 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent">Mostrar mais ({ready.length - shown.length})</button>}
          </>
        ) : events.length ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            <p>{S.activity.noMatch(events.length)}</p>
            <button type="button" onClick={clear} className="mt-2 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent">{all.length ? S.activity.clear : S.activity.showNoise}</button>
          </div>
        ) : read === "loading" ? (
          <Skeleton />
        ) : read === "failed" ? (
          <p role="alert" className="py-6 text-center text-sm text-tone-bad">{S.activity.failed}</p>
        ) : <Empty>{S.activity.none}</Empty>}
      </Section>
      {children}
    </div>
  );
}

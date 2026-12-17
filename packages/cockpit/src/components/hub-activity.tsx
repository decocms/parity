import { useEffect, useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type HubEvent, tool } from "../lib/hub.ts";
import { agentKey, agentOptions } from "../lib/personas.ts";
import { flag, pickFrom, text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { AgentAvatar, agentName as personaName } from "./agent-avatar.tsx";
import { Empty, Section, useFresh } from "./hub-parts.tsx";

/** Bookkeeping that would bury the signal; ticked on, it all shows. */
const NOISE = new Set(["work", "measure", "build", "test", "check", "setup", "agent-backgrounded", "run", "parity", "plan-mutation", "section", "context-restart"]);

const str = (v: unknown, n = 200) => (typeof v === "string" ? v.slice(0, n) : v === undefined || v === null ? "" : String(v).slice(0, n));
const agentName = (e: HubEvent) => str(e.agent ?? e.by).replace(/^parity:/, "");
/** Only a path is a page: older events carry the run's free-text `currentPage` here. */
export const pageOf = (v: unknown) => (typeof v === "string" && /^\/\S*$/.test(v.trim()) ? v.trim() : "");

/** The commit message out of the logged git command, when the event carries no `message`. */
const commitMessage = (e: HubEvent) => str(e.message) || /-m\s+(?:"([^"]+)"|'([^']+)')/.exec(str(e.cmd, 400))?.slice(1).find(Boolean) || str(e.sha) || str(e.cmd, 400).replace(/^cd \S+ && /, "").slice(0, 110) || "commit";

export interface Row {
  key: string;
  ts: string;
  type: string;
  agent: string;
  what: string;
  component?: string;
  page?: string;
  result?: { ok: boolean; text: string };
  n: number;
}

/** Events to rows: a start is paired with its stop (one row, with the result), repeats fold into ×n. */
export function activityRows(events: HubEvent[], noise: boolean): Row[] {
  const idToAgent = new Map<string, string>();
  for (const e of events) if (e.type === "agent-backgrounded" && typeof e.id === "string" && typeof e.agentId === "string") idToAgent.set(e.id, e.agentId);
  const stops = new Map<string, HubEvent>();
  for (const e of events) if (e.type === "agent-stop") for (const k of [e.id, e.agentId]) if (typeof k === "string" && !stops.has(k)) stops.set(k, e);
  const paired = new Set<HubEvent>();
  const out: Row[] = [];
  for (const e of events) {
    if (e.type === "agent-stop") continue; // shown on its start's row; an unpaired stop is not worth a row
    if (!noise && NOISE.has(e.type)) continue;
    const base = { key: `${e.ts}-${e.type}-${out.length}`, ts: e.ts, type: e.type, agent: agentName(e), page: pageOf(e.page) || undefined, component: str(e.component) || undefined, n: 1 };
    let row: Row;
    switch (e.type) {
      case "agent-start": {
        const stop = stops.get(str(e.id)) ?? stops.get(idToAgent.get(str(e.id)) ?? "");
        if (stop) paired.add(stop);
        row = { ...base, what: str(e.task), result: stop ? { ok: stop.ok !== false, text: stop.ok === false ? "erro" : "terminou" } : undefined };
        break;
      }
      case "decision": row = { ...base, what: `${str(e.surface)} → ${str(e.decision)}`, agent: agentName(e) || "orquestrador" }; break;
      case "commit": row = { ...base, what: commitMessage(e) + (e.pr ? ` · PR #${str(e.pr)}` : "") }; break;
      case "phase-change": row = { ...base, what: `fase → ${str(e.phase ?? e.to)}${e.round ? ` (round ${str(e.round)})` : ""}${e.note ? ` · ${str(e.note, 120)}` : ""}`, agent: "orquestrador" }; break;
      case "score": row = { ...base, what: `score ${str(e.score)}${e.trend ? ` · ${str(e.trend, 100)}` : ""}`, result: { ok: true, text: str(e.score) } }; break;
      case "status": row = { ...base, what: `${str(e.name)}: ${str(e.from) || "—"} → ${str(e.to)}`, component: str(e.kind) === "component" ? str(e.name) : undefined }; break;
      case "question-parked": row = { ...base, what: `pergunta registrada (${str(e.id)})${e.question ? `: ${str(e.question, 140)}` : ""}` }; break;
      case "loop-stop": case "run-parked": case "paused": case "resumed": row = { ...base, what: str(e.detail ?? e.reason ?? e.type), agent: "orquestrador" }; break;
      case "ref-read": row = { ...base, what: `leu ${str(e.path)}` }; break;
      default: row = { ...base, what: ["text", "reason", "task", "name"].map((k) => str(e[k], 100)).filter(Boolean).join(" · ") || e.type };
    }
    const prev = out.at(-1);
    if (prev && prev.type === row.type && prev.agent === row.agent && prev.what === row.what) {
      prev.n++;
      prev.ts = row.ts;
    } else out.push(row);
  }
  return out.reverse();
}

const when = (ts: string) => {
  const d = new Date(ts);
  const today = d.toDateString() === new Date().toDateString();
  return today ? d.toLocaleTimeString([], { hour12: false }) : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit" })}`;
};

interface Hunt {
  round: number | null;
  rounds?: number[];
  byRound?: Array<{ round: number; found: number }>;
  tested?: { cells?: number; unread?: number } | number | unknown;
  findings: Array<{ id?: string; severity?: string; title?: string; disposition?: string; filed?: unknown }>;
}

function HunterPanel() {
  const [hunt, setHunt] = useState<Hunt | null>(null);
  const [round, setRound] = useState<string>("");
  // Default: the newest round that found something; an empty latest round is said, not hidden behind "no findings".
  const load = (r?: string) => void tool<Hunt>("HUNT", r ? { round: r } : {}).then((h) => setHunt("error" in h ? null : h));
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
          <select value={round || String(latest?.round ?? "")} onChange={(e) => setRound(e.target.value)} className="h-7 rounded-md border border-input bg-background px-1.5 text-xs" aria-label="Hunt round">
            {by.map((b) => <option key={b.round} value={b.round}>round {b.round} · {b.found} achados</option>)}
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
        <Empty>Round {hunt.round}: nenhum achado{tested !== undefined ? ` (${tested} células testadas)` : ""}.</Empty>
      ) : (
        <Empty>Nenhum arquivo hunt/round-N.json ainda.</Empty>
      )}
    </Section>
  );
}

export function ActivityScreen({ events }: { events: HubEvent[] }) {
  const [noise, setNoise] = useUrlState("act.noise", flag);
  const [typeRaw, setType] = useUrlState("act.type", text);
  const [agentRaw, setAgent] = useUrlState("act.agent", text);
  const [q, setQ] = useUrlState("act.q", text);
  const [limit, setLimit] = useState(60);
  const all = useMemo(() => activityRows(events, noise), [events, noise]);
  const types = useMemo(() => [...new Set(all.map((r) => r.type))].sort(), [all]);
  const agentOpts = useMemo(() => agentOptions(all.map((r) => r.agent).filter((a): a is string => !!a)), [all]);
  const agents = useMemo(() => agentOpts.map((o) => o.value), [agentOpts]);
  const type = pickFrom(typeRaw, types);
  const agent = pickFrom(agentRaw, agents);
  const rows = useMemo(() => {
    const n = q.trim().toLowerCase();
    return all.filter((r) => (!type || r.type === type) && (!agent || (r.agent ? agentKey(r.agent) : "") === agent) && (!n || `${r.what} ${r.component ?? ""} ${r.page ?? ""}`.toLowerCase().includes(n)));
  }, [all, type, agent, q]);
  const shown = rows.slice(0, limit);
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
              {types.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <select value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agente" className={ctl}>
              <option value="">Qualquer agente</option>
              {agentOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={noise} onChange={(e) => setNoise(e.target.checked)} /> incluir ruído</label>
          </div>
        }
      >
        {shown.length ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-sm">
                <thead className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr><th className="w-28 pb-2 font-medium">Quando</th><th className="w-44 pb-2 font-medium">Agente</th><th className="pb-2 font-medium">O quê</th><th className="w-56 pb-2 font-medium">Alvo</th><th className="w-24 pb-2 font-medium">Resultado</th></tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.key} className={`border-t border-border align-top ${fresh.has(r.key) ? "anim-row" : ""}`}>
                      <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">{when(r.ts)}</td>
                      <td className="py-2 pr-3"><span className="flex items-center gap-2 text-xs">{r.agent ? <AgentAvatar agent={r.agent} now={r.component ?? r.page} /> : <span className="size-6" />}{r.agent ? personaName(r.agent) : "—"}</span></td>
                      <td className="py-2 pr-3"><Badge variant="outline" className="mr-1.5 text-xs">{r.type}</Badge><span className="break-words">{r.what}</span>{r.n > 1 && <span className="ml-1 text-xs text-muted-foreground">×{r.n}</span>}</td>
                      <td className="py-2 pr-3"><span className="flex flex-wrap gap-1">{r.component && <Badge variant="outline" className="font-mono text-xs">{r.component}</Badge>}{r.page && <span className="font-mono text-xs text-muted-foreground">{r.page}</span>}</span></td>
                      <td className="py-2 text-xs">{r.result ? <span className={r.result.ok ? "text-tone-ok" : "text-tone-bad"}>{r.result.text}</span> : <span className="text-muted-foreground">{r.type === "agent-start" ? "em andamento" : ""}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {rows.length > shown.length && <button type="button" onClick={() => setLimit(limit + 100)} className="mt-3 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent">Mostrar mais ({rows.length - shown.length})</button>}
          </>
        ) : <Empty>Nenhum evento.</Empty>}
      </Section>
      <HunterPanel />
    </div>
  );
}

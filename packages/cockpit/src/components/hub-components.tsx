import { useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import type { HubEvent, LibComponent, PlanOverview, SiteIndexSummary } from "../lib/hub.ts";
import { SEGMENTS, headline, libraryRows, measureComponents } from "../lib/progress.ts";
import { Empty, SplitBar } from "./hub-parts.tsx";

const VERDICT: Record<string, string> = { pass: "text-success", fail: "text-destructive", inconclusive: "text-muted-foreground" };

/** The whole plan inventory: what the Board no longer lists as work. Coverage on top, one row per component. */
/** The crawler's own line: how far it got, whether it is alive, and why a count may still move. */
function IndexStrip({ index: i }: { index: SiteIndexSummary }) {
  const state = i.complete ? "varredura completa" : i.running ? `em andamento${i.etaMin ? `, ~${i.etaMin} min restantes` : ""}` : "parada (retoma ao reiniciar)";
  return (
    <section className="rounded-xl border border-border bg-card p-4 text-sm">
      <p><span className="font-medium">Varredura do site:</span> {i.scanned} de {i.total} páginas · {state}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        {i.located} componentes vistos{i.complete ? "" : `, ${i.unseen} ainda não vistos (não é o mesmo que ausentes)`}
        {i.unreadable ? ` · ${i.unreadable} páginas ilegíveis, nunca contadas como ausência` : ""}
        {i.bounded && !i.complete ? " · varredura limitada: não gera candidatos a legado" : ""}
      </p>
      {i.complete && (
        <div className="mt-3">
          <p className="text-xs font-medium">Candidatos a legado (após varredura completa): {i.legacyCandidates.length}</p>
          <p className="text-xs text-muted-foreground">Nenhuma página do site renderiza estes. A decisão é sua; nada foi marcado.</p>
          {i.legacyCandidates.length > 0 && <p className="mt-1 break-words font-mono text-xs">{i.legacyCandidates.join(", ")}</p>}
        </div>
      )}
    </section>
  );
}

export function ComponentsScreen({ plan, library, events, index }: { plan: PlanOverview | null; library: LibComponent[]; events: HubEvent[]; index?: SiteIndexSummary | null }) {
  const [q, setQ] = useState("");
  const [byReach, setByReach] = useState(false);
  const [status, setStatus] = useState("");
  // all | in use | not seen on any page. The Overview's "revisar" link lands on the last one.
  const [seen, setSeen] = useState(() => (/seen=no/.test(location.hash) ? "no" : ""));
  const rows = useMemo(() => {
    const folded = libraryRows(library, events);
    const at = new Map((plan?.components ?? []).map((c) => [c.name, c.verifiedAt]));
    return library.map((c, i) => ({ ...c, status: folded[i]!.status, measuredAt: at.get(c.name) ?? c.verifiedAt, notSeen: measureComponents([folded[i]!]).notSeen === 1 }));
  }, [library, events, plan]);
  const m = useMemo(() => measureComponents(libraryRows(library, events)), [library, events]);
  if (!rows.length) return <Empty>No components in the plan yet.</Empty>;
  const needle = q.trim().toLowerCase();
  const shown = rows.filter((r) => (!status || r.status === status) && (!needle || r.name.toLowerCase().includes(needle)) && (seen === "" || (seen === "no") === r.notSeen));
  if (byReach) shown.sort((a, b) => (b.reach ?? -1) - (a.reach ?? -1));
  const ctl = "h-8 rounded-lg border border-input bg-background px-2 text-xs";
  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-3 sm:p-4 lg:p-6">
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-3xl font-semibold tabular-nums">{headline(m)}</span>
          <span className="text-sm text-muted-foreground">{m.inUse ? `of ${m.inUse} components in use are identical, accepted or skipped` : "no component located on a page yet"}</span>
          {m.notSeen > 0 && (
            <button type="button" onClick={() => setSeen("no")} className="ml-auto text-sm text-warning underline-offset-2 hover:underline">{m.notSeen} não vistos em nenhuma página — revisar</button>
          )}
        </div>
        <SplitBar total={m.inUse} segments={SEGMENTS.map((s) => ({ label: s.label, n: m.segments[s.key], cls: s.cls }))} />
      </section>
      {index && <IndexStrip index={index} />}
      <div className="flex flex-wrap gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search components" aria-label="Search components" className={`${ctl} w-56`} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className={ctl}>
          <option value="">Any status</option>
          {[...new Set(rows.map((r) => r.status))].sort().map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={seen} onChange={(e) => setSeen(e.target.value)} aria-label="Seen on a page" className={ctl}>
          <option value="">In use and not seen</option>
          <option value="yes">In use</option>
          <option value="no">Not seen on any page</option>
        </select>
        <span className="ml-auto self-center text-xs text-muted-foreground">{shown.length} shown</span>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full min-w-[34rem] text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 font-medium">Component</th><th className="px-3 py-2 font-medium">Status</th><th className="px-3 py-2 font-medium"><button type="button" onClick={() => setByReach((v) => !v)} title="Ordenar por alcance: em quantas páginas do site o componente aparece">Reach{byReach ? " ↓" : ""}</button></th><th className="px-3 py-2 font-medium">Pages</th><th className="px-3 py-2 font-medium">Last verdict</th></tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.name} className="border-t border-border">
                <td className="px-3 py-1.5 font-mono text-xs">{r.name}</td>
                <td className="px-3 py-1.5"><Badge variant={r.status === "done" ? "success" : "outline"} className="text-[10px]">{r.status}</Badge></td>
                <td className="px-3 py-1.5 text-xs tabular-nums">{r.reach === null ? "—" : r.reach}{r.reach === 1 && <Badge variant="outline" className="ml-1 text-[10px]">página única</Badge>}</td>
                <td className="px-3 py-1.5 text-xs text-muted-foreground">{r.scope === "global" ? "global" : r.pages.slice(0, 2).join(", ") || "not seen"}{r.pages.length > 2 && r.scope !== "global" ? ` +${r.pages.length - 2}` : ""}</td>
                <td className={`px-3 py-1.5 text-xs ${VERDICT[String(r.verdict)] ?? "text-muted-foreground"}`}>{r.verdict ?? "not measured"}{r.measuredAt ? <span className="ml-1 text-muted-foreground">{r.measuredAt.slice(0, 10)}</span> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}


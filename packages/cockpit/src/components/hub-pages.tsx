import { useEffect, useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip.tsx";
import type { HubEvent, HubOverview, LibComponent, PlanOverview } from "../lib/hub.ts";
import { SEGMENTS, libraryRows, measureComponents } from "../lib/progress.ts";
import { Empty, SplitBar, StatusChip } from "./hub-parts.tsx";
import { statusTone, statusWord } from "../lib/strings.ts";

const VERDICT: Record<string, string> = { pass: "text-tone-ok", fail: "text-tone-bad", inconclusive: "text-muted-foreground" };

/** Two rulers, said on every card: the page's own gate, and how much of its components was measured. */
const RULERS = "Página: o gate da página inteira passou (status da página). Componentes: quantos dos componentes desta página foram medidos contra a produção e saíram idênticos. Uma página pode estar pronta com poucos componentes medidos.";

const gate = (status: string) => (status === "done" ? "gate ok" : status === "skipped" ? "dispensada" : status === "code" ? "código pronto, sem gate" : "sem gate");

/** `#lens=pages&page=<path>` opens a worksheet directly: the coverage list and the go-live item link here. */
const fromHash = () => {
  const m = /[#&]page=([^&]+)/.exec(location.hash);
  return m ? decodeURIComponent(m[1] as string) : null;
};

export function PagesScreen({ plan, library, events, hub, onOpen }: { plan: PlanOverview | null; library: LibComponent[]; events: HubEvent[]; hub?: HubOverview | null; onOpen: (path: string) => void }) {
  const [open, setOpen] = useState<string | null>(fromHash);
  useEffect(() => {
    const on = () => setOpen(fromHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const rows = useMemo(() => {
    const all = libraryRows(library, events);
    return (plan?.pages ?? []).map((p) => {
      const mine = all.filter((_, i) => library[i]!.pages.includes(p.path));
      return { ...p, measure: measureComponents(mine) };
    });
  }, [plan, library, events]);
  if (!rows.length) return <Empty>O plano ainda não tem páginas.</Empty>;
  const sel = open ? rows.find((r) => r.path === open) : null;
  if (sel) return <PageDetail page={sel} plan={plan} library={library} events={events} hub={hub ?? null} onBack={() => { if (fromHash()) history.replaceState(null, "", "#lens=pages"); setOpen(null); }} onSide={() => onOpen(sel.path)} />;
  return (
    <ul className="mx-auto w-full max-w-4xl space-y-2 p-3 sm:p-4">
      {rows.map((r) => (
        <li key={r.path}>
          <button type="button" onClick={() => setOpen(r.path)} className="w-full rounded-xl border border-border bg-card p-3 text-left hover:bg-accent/40">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-sm">{r.path}</span>
              <Badge variant="outline" className="text-xs">{r.kind}</Badge>
              <StatusChip tone={statusTone(r.status)}>{statusWord(r.status)}</StatusChip>
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  página: {gate(r.status)} · componentes: {r.measure.inUse ? `${r.measure.segments.identical} de ${r.measure.inUse} medidos idênticos` : "nenhum localizado"}
                </p>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">{RULERS}</TooltipContent>
            </Tooltip>
            {r.measure.inUse > 0 && (
              <div className="mt-2">
                <SplitBar total={r.measure.inUse} segments={SEGMENTS.map((s) => ({ label: s.label, n: r.measure.segments[s.key], cls: s.cls }))} />
              </div>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

function PageDetail({ page, plan, library, events, hub, onBack, onSide }: { page: { path: string; kind: string; status: string; measure: ReturnType<typeof measureComponents> }; plan: PlanOverview | null; library: LibComponent[]; events: HubEvent[]; hub: HubOverview | null; onBack: () => void; onSide: () => void }) {
  const folded = libraryRows(library, events);
  const at = new Map((plan?.components ?? []).map((c) => [c.name, c.verifiedAt]));
  const mine = library.map((c, i) => ({ c, r: folded[i]! })).filter((x) => x.c.pages.includes(page.path));
  // The last score the loop recorded for this page (the gate's reading), if any.
  const score = [...(hub?.scores ?? [])].reverse().find((s) => s.page === page.path);
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onBack} className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent">← páginas</button>
        <span className="min-w-0 flex-1 truncate font-mono text-sm">{page.path}</span>
        <Badge variant="outline" className="text-xs">{page.kind}</Badge>
        <button type="button" onClick={onSide} className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">ver lado a lado</button>
      </div>
      <section className="rounded-xl border border-border bg-card p-4 text-sm">
        <p><span className="text-muted-foreground">página:</span> {gate(page.status)}{score?.score !== undefined ? <> · último score <span className="font-mono">{score.score}</span>{score.trend ? <span className="text-muted-foreground"> ({score.trend})</span> : null}</> : <span className="text-muted-foreground"> · nenhum gate/heatmap registrado para esta página</span>}</p>
        <p className="mt-1"><span className="text-muted-foreground">componentes:</span> {page.measure.inUse ? `${page.measure.segments.identical} de ${page.measure.inUse} medidos idênticos` : "nenhum localizado"}</p>
        <p className="mt-2 text-xs text-muted-foreground">{RULERS}</p>
        {page.measure.inUse > 0 && <div className="mt-3"><SplitBar total={page.measure.inUse} segments={SEGMENTS.map((s) => ({ label: s.label, n: page.measure.segments[s.key], cls: s.cls }))} /></div>}
      </section>
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full min-w-[30rem] text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2 font-medium">Componente</th><th className="px-3 py-2 font-medium">Status</th><th className="px-3 py-2 font-medium">Último veredito</th><th className="px-3 py-2 font-medium">Medido em</th></tr>
          </thead>
          <tbody>
            {mine.map(({ c, r }) => (
              <tr key={c.name} className="border-t border-border">
                <td className="px-3 py-1.5 font-mono text-xs">{c.name}</td>
                <td className="px-3 py-1.5"><StatusChip tone={statusTone(r.status)}>{statusWord(r.status)}</StatusChip></td>
                <td className={`px-3 py-1.5 text-xs ${VERDICT[String(r.verdict)] ?? "text-muted-foreground"}`}>{r.verdict ? ({ pass: "idêntico", fail: "difere", inconclusive: "inconclusivo" } as Record<string, string>)[r.verdict] ?? r.verdict : "sem medição"}</td>
                <td className="px-3 py-1.5 text-xs text-muted-foreground">{at.get(c.name)?.slice(0, 16).replace("T", " ") ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

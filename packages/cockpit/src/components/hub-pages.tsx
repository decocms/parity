import { useMemo } from "react";
import { text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { Badge } from "@ui/components/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip.tsx";
import type { Read } from "../lib/app-screens.ts";
import { type HubEvent, type HubOverview, type LibComponent, type PageVaries, type PlanOverview, inHost } from "../lib/hub.ts";
import { SEGMENTS, libraryRows, measureComponents, notPorted, shownStatus } from "../lib/progress.ts";
import { ComponentVerdict } from "./hub-component-verdict.tsx";
import { GroupScores } from "./hub-page-scores.tsx";
import { Empty, ReadFailed, Skeleton, SplitBar, StatusChip } from "./hub-parts.tsx";
import { S, statusTone, statusWord } from "../lib/strings.ts";

/** Two rulers, said on every card: the page's own gate, and how much of its components was measured. */
const RULERS = "Página: o gate da página inteira passou (status da página). Componentes: quantos dos componentes desta página foram medidos contra a produção e saíram idênticos. Uma página pode estar pronta com poucos componentes medidos.";

/** Production's own variation, from the recording: "not checked" never reads as "does not vary". */
const variesWord = (v: PageVaries) => {
  const V = S.pages.varies;
  return v.state === "varies" ? V.varies(v.regions) : v.state === "unsteady" ? V.unsteady : v.state === "steady" ? V.steady : V.unchecked;
};
const VARIES_TONE: Record<PageVaries["state"], string> = { steady: "text-muted-foreground", varies: "text-muted-foreground", unsteady: "text-tone-warn", unchecked: "text-muted-foreground" };
/** Its own line: appended to the rulers' line it ran past a phone's width into a third wrapped row of one sentence. */
const VariesLine = ({ v }: { v?: PageVaries }) => (v ? <p className={`mt-1 text-xs ${VARIES_TONE[v.state] ?? "text-muted-foreground"}`} data-testid="page-varies">{variesWord(v)}</p> : null);

/** The page's own numbers now; with none, why there is none. A page nobody ported is not one that failed. */
function PageScore({ path, hub, library, events }: { path: string; hub: HubOverview | null; library: LibComponent[]; events: HubEvent[] }) {
  const row = hub?.where?.scores?.find((s) => s.path === path);
  if (row) return <GroupScores row={row} />;
  return <p className="text-xs text-muted-foreground">{notPorted(path, library, events) ? S.pages.notStarted : S.pages.noScore}</p>;
}

const gate = (status: string) => (status === "done" ? "gate ok" : status === "skipped" ? "dispensada" : status === "code" ? "código pronto, sem gate" : "sem gate");

export function PagesScreen({ plan, library, events, hub, onOpen, read = "ok", start }: {
  plan: PlanOverview | null;
  library: LibComponent[];
  events: HubEvent[];
  hub?: HubOverview | null;
  /** Absent: there is no address to open the page at. */
  onOpen?: (path: string) => void;
  /** What the plan's read answered, from the caller that knows it: a plan that is `null` does not say why. */
  read?: Read;
  /** The page to open on. */
  start?: string;
}) {
  // `?lens=pages&sheet=<path>` opens a worksheet directly: the coverage list and the go-live item
  // link here, and a reload stays on it. A path the plan no longer has shows the list.
  const [open, setOpen] = useUrlState("sheet", text, start);
  const rows = useMemo(() => {
    const all = libraryRows(library, events);
    return (plan?.pages ?? []).map((p) => {
      const mine = all.filter((_, i) => library[i]!.pages.includes(p.path));
      return { ...p, measure: measureComponents(mine) };
    });
  }, [plan, library, events]);
  if (read === "loading") return <div className="mx-auto w-full max-w-4xl space-y-2 p-3 sm:p-4" aria-busy aria-label={S.empty.reading}><Skeleton className="h-20" /><Skeleton className="h-20" /></div>;
  if (read === "failed") return <ReadFailed />;
  if (read === "none") return <Empty>{S.pages.none}</Empty>;
  if (!rows.length) return <Empty>O plano ainda não tem páginas.</Empty>;
  const sel = open ? rows.find((r) => r.path === open) : null;
  if (sel) return <PageDetail page={sel} plan={plan} library={library} events={events} hub={hub ?? null} onBack={() => setOpen("")} onSide={onOpen && (() => onOpen(sel.path))} />;
  return (
    <ul className="mx-auto w-full max-w-4xl space-y-2 p-3 sm:p-4">
      {rows.map((r) => (
        <li key={r.path}>
          <button type="button" onClick={() => setOpen(r.path)} className="w-full rounded-xl border border-border bg-card p-3 text-left hover:bg-accent/40">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-sm" title={r.path}>{r.path}</span>
              <Badge variant="outline" className="text-xs">{r.kind}</Badge>
              <StatusChip tone={statusTone(r.status)}>{statusWord(r.status)}</StatusChip>
            </div>
            <div className="mt-1.5"><PageScore path={r.path} hub={hub ?? null} library={library} events={events} /></div>
            <Tooltip>
              <TooltipTrigger asChild>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  página: {gate(r.status)} · componentes: {r.measure.inUse ? `${r.measure.segments.identical} de ${r.measure.inUse} medidos idênticos` : "nenhum localizado"}
                </p>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">{RULERS}</TooltipContent>
            </Tooltip>
            <VariesLine v={r.varies} />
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

function PageDetail({ page, plan, library, events, hub, onBack, onSide }: { page: { path: string; kind: string; status: string; measure: ReturnType<typeof measureComponents>; varies?: PageVaries }; plan: PlanOverview | null; library: LibComponent[]; events: HubEvent[]; hub: HubOverview | null; onBack: () => void; onSide?: () => void }) {
  const folded = libraryRows(library, events);
  const at = new Map((plan?.components ?? []).map((c) => [c.name, c.verifiedAt]));
  const mine = library.map((c, i) => ({ c, r: folded[i]! })).filter((x) => x.c.pages.includes(page.path));
  // The last score the loop recorded for this page (the gate's reading), if any.
  const score = [...(hub?.scores ?? [])].reverse().find((s) => s.page === page.path);
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onBack} className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent">← páginas</button>
        <span className="min-w-0 flex-1 truncate font-mono text-sm" title={page.path}>{page.path}</span>
        <Badge variant="outline" className="text-xs">{page.kind}</Badge>
        {inHost() && <span className="text-xs text-muted-foreground">{S.pages.sideInBrowser}</span>}
        {onSide && <button type="button" onClick={onSide} className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">{inHost() ? S.pages.openInBrowser : "ver lado a lado"}</button>}
      </div>
      <section className="rounded-xl border border-border bg-card p-4 text-sm">
        <div className="mb-2"><PageScore path={page.path} hub={hub} library={library} events={events} /></div>
        <p><span className="text-muted-foreground">página:</span> {gate(page.status)}{score?.score !== undefined ? <> · último score <span className="font-mono">{score.score}</span>{score.trend ? <span className="text-muted-foreground"> ({score.trend})</span> : null}</> : null}</p>
        <p className="mt-1"><span className="text-muted-foreground">componentes:</span> {page.measure.inUse ? `${page.measure.segments.identical} de ${page.measure.inUse} medidos idênticos` : "nenhum localizado"}</p>
        <VariesLine v={page.varies} />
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
                <td className="px-3 py-1.5"><StatusChip tone={statusTone(shownStatus(r))}>{statusWord(shownStatus(r))}</StatusChip></td>
                <td className="px-3 py-1.5 text-xs"><ComponentVerdict c={c} /></td>
                <td className="px-3 py-1.5 text-xs text-muted-foreground">{at.get(c.name)?.slice(0, 16).replace("T", " ") ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

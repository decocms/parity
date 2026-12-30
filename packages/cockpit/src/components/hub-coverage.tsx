/**
 * Coverage (#770, #810): which plan pages were compared on both sides. The go-live gate blocks on
 * every page that was not, so this list is the next work queue. Three rules the screen keeps:
 * - no inventory is "nada comparado", never 0% and never 100%;
 * - a waived page is listed apart and never counted as covered;
 * - the waive control renders only when `/api/context` says `writes` (the loopback cockpit). On the
 *   hub the route does not exist, so a button there could only fail.
 */
import { useContext, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type Coverage, type CoverageRow, type HubOverview, contextOnce, inHost, loadCoverage, waiveCoveragePage } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { Empty, ReadFailed, Section, Skeleton, SplitBar, StatusChip } from "./hub-parts.tsx";
import { HostReads } from "./hub-time.tsx";

const LISTED = 50;

export const coverageSegments = (p: { covered: number; partial: number; unseen: number; waived?: number }) => [
  { label: "cobertas", n: p.covered, cls: "bg-success" },
  { label: "parciais", n: p.partial, cls: "bg-warning" },
  { label: "nunca comparadas", n: p.unseen, cls: "bg-destructive/70" },
  { label: "dispensadas", n: p.waived ?? 0, cls: "bg-muted-foreground/40" },
];

const why = (r: CoverageRow) =>
  r.state === "unseen"
    ? "nunca comparada"
    : r.gap?.side
      ? `só ${r.gap.side === "prod" ? "produção" : "candidata"}`
      : r.gap?.viewports?.length
        ? `faltam viewports: ${r.gap.viewports.join(", ")}`
        : "parcial";

function WaiveForm({ path, onDone }: { path: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  if (!open)
    return (
      <Button variant="outline" size="sm" className="shrink-0" onClick={() => setOpen(true)}>Dispensar</Button>
    );
  async function send() {
    const r = await waiveCoveragePage(path, reason);
    if ("error" in r) return setMsg(r.error);
    setOpen(false);
    onDone();
  }
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Por que esta página não precisa ser comparada antes do go-live?" aria-label={`Motivo para dispensar ${path}`} className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
      <Button variant="outline" size="sm" onClick={() => setOpen(false)}>Cancelar</Button>
      <Button variant="brand" size="sm" disabled={!reason.trim()} onClick={send}>Dispensar</Button>
      {msg && <p role="alert" className="w-full text-xs text-tone-bad">{msg}</p>}
    </div>
  );
}

/** The ledger's rows: uncovered pages (click → page worksheet), waived pages, site-index routes never compared. */
export function CoverageSection({ hub, onOpen }: { hub: HubOverview; onOpen?: (link: string) => void }) {
  const [c, setC] = useState<Coverage | null | undefined>(undefined);
  const [writes, setWrites] = useState(false);
  const [tick, setTick] = useState(0);
  const host = useContext(HostReads);
  const p = hub.coverage?.pages;
  // Re-read when the polled counts move, or after a waiver: the rows are not polled on their own.
  const key = `${p?.covered}|${p?.partial}|${p?.unseen}|${p?.waived}|${hub.coverage?.runs}|${tick}|${host}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: key is the trigger
  useEffect(() => {
    void loadCoverage().then(setC);
  }, [key]);
  useEffect(() => {
    void contextOnce().then((x) => setWrites(x?.writes === true));
  }, []);

  const score = hub.coverage?.score;
  const right = c && !c.inconclusive ? `${c.pages.covered} de ${c.pages.total} páginas · ${c.runs} run(s)` : undefined;
  return (
    <Section title={`${S.tile.coverage}: a próxima fila`} right={right} id="coverage-list">
      {c === null ? (
        <ReadFailed />
      ) : !c ? (
        <div aria-busy aria-label={S.ready.reading} className="space-y-2"><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
      ) : c.inconclusive ? (
        <>
          <StatusChip tone="bad">nada comparado</StatusChip>
          <Empty>
            {c.runs === 0 && (c.pages.total > 0 || (c.routes?.total ?? 0) > 0)
              ? `Nenhum relatório de run desta prod foi lido (procurado em ${c.sources.map((s) => s.root).join(", ")}): isso não é 0% nem 100%.`
              : "Sem páginas no plano e sem rotas no mapa do site: não há sobre o que medir cobertura, e isso não é 0% nem 100%."}
          </Empty>
        </>
      ) : (
        <CoverageRows c={c} score={score ?? null} scoreRun={hub.coverage?.scoreRun ?? null} writes={writes} onOpen={onOpen} onWaived={() => setTick((t) => t + 1)} />
      )}
    </Section>
  );
}

function CoverageRows({ c, score, scoreRun, writes, onOpen, onWaived }: { c: Coverage; score: number | null; scoreRun: string | null; writes: boolean; onOpen?: (link: string) => void; onWaived: () => void }) {
  const open = c.pages.rows.filter((r) => r.state !== "covered" && !r.waived);
  const waived = c.pages.rows.filter((r) => r.waived);
  const routes = c.routes;
  return (
    <div className="space-y-4">
      <div>
        <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
          <span>
            páginas do plano: <b className="font-mono">{c.pages.covered}</b> de <b className="font-mono">{c.pages.total}</b> cobertas nos dois lados
          </span>
          <span className="text-xs text-muted-foreground">nota {score === null ? "—" : <span className="font-mono text-foreground">{score}</span>} sobre esta amostra{scoreRun ? <> · run <span className="font-mono">{scoreRun}</span></> : null}</span>
        </div>
        {c.pages.total > 0 ? <SplitBar total={c.pages.total} segments={coverageSegments(c.pages)} /> : <p className="text-xs text-muted-foreground">o plano não tem páginas: o gate de go-live falha como "nada comparado"</p>}
      </div>

      {open.length > 0 ? (
        <ul className="divide-y divide-border">
          {open.map((r) => (
            <li key={r.path} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <button type="button" onClick={() => onOpen?.(`page:${r.path}`)} className="min-w-0 truncate text-left font-mono hover:underline" title="Abrir a página">{r.path}</button>
              <StatusChip tone={r.state === "unseen" ? "bad" : "warn"}>{r.state === "unseen" ? "nunca" : "parcial"}</StatusChip>
              <span className="min-w-0 flex-1 text-xs text-muted-foreground">{why(r)}{r.run ? ` · run ${r.run}` : ""}</span>
              {writes && <WaiveForm path={r.path} onDone={onWaived} />}
            </li>
          ))}
        </ul>
      ) : (
        c.pages.total > 0 && <p className="text-sm text-tone-ok">Todas as páginas do plano foram comparadas nos dois lados{waived.length ? ", ou dispensadas" : ""}.</p>
      )}

      {inHost() && open.length > 0 && <p className="text-xs text-muted-foreground">{S.ownerOnly.waive}</p>}

      {waived.length > 0 && (
        <div>
          <div className="pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Dispensadas · {waived.length} · não contam como cobertas</div>
          <ul className="divide-y divide-border">
            {waived.map((r) => (
              <li key={r.path} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <button type="button" onClick={() => onOpen?.(`page:${r.path}`)} className="truncate font-mono hover:underline">{r.path}</button>
                <StatusChip tone="neutral">dispensada{r.waived?.delegated ? " (delegada)" : ""}</StatusChip>
                <span className="min-w-0 flex-1 text-xs text-muted-foreground">{r.waived?.why}{r.waived?.date ? ` · ${r.waived.date}` : ""}{r.waived?.by ? ` · ${r.waived.by}` : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {routes && (
        <details className="group">
          <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 text-sm">
            <span>rotas do mapa do site: <b className="font-mono">{routes.covered}</b> de <b className="font-mono">{routes.total}</b> comparadas</span>
            {routes.unseen > 0 && <span className="text-xs text-muted-foreground">{routes.unseen} nunca comparadas</span>}
            <span className="text-xs text-muted-foreground transition-transform group-open:rotate-90">›</span>
          </summary>
          <ul className="mt-1 columns-1 gap-4 font-mono text-xs text-muted-foreground sm:columns-2">
            {routes.unseenPaths.slice(0, LISTED).map((p) => <li key={p} className="truncate">{p}</li>)}
          </ul>
          {routes.unseen > LISTED && <p className="mt-1 text-xs text-muted-foreground">… e mais {routes.unseen - LISTED} (parity coverage --json)</p>}
        </details>
      )}
    </div>
  );
}

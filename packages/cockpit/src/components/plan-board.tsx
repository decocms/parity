/**
 * The Quadro as the whole plan (#908): every step the run will take, in its order, in four lanes. Web only: App.tsx
 * hands it to the Quadro screen through `EmptyNote.work`, so the MCP bundle (at its size budget) keeps `StudioBoard`.
 * Where the hub cannot read the plan's board (a migration on another machine), this falls back to that board.
 *
 * Big plans stay readable: cards grouped by where they belong or by kind, a count per lane, the tail of a lane
 * collapsed ("mais 120"), and the search and filters of the old board.
 */
import { useEffect, useMemo, useState } from "react";
import { CheckCircle, Circle, Eye, Loading02, SearchMd } from "@untitledui/icons";
import type { BoardCard } from "../lib/studio-board.ts";
import {
  KINDS,
  KIND_WORD,
  LANE,
  LANES,
  type PlanBoardData,
  type PlanFilters,
  type PlanLane,
  type Row,
  filterRows,
  headline,
  laneGroups,
  loadPlanBoard,
  portingLine,
  rowsOf,
} from "../lib/plan-board.ts";
import { flag, oneOf, pickFrom, setOf, text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { Skeleton, StatusChip } from "./hub-parts.tsx";
import { PriorityChip, StudioBoard } from "./studio-board.tsx";

export interface WorkProps {
  cards: BoardCard[];
  pages: string[];
  agents: Array<{ value: string; label: string }>;
  onOpen?: (c: BoardCard) => void;
  loading?: boolean;
}

const LANE_ICON: Record<PlanLane, { Icon: typeof Circle; cls: string }> = {
  todo: { Icon: Circle, cls: "text-muted-foreground" },
  doing: { Icon: Loading02, cls: "text-primary" },
  in_review: { Icon: Eye, cls: "text-tone-warn" },
  done: { Icon: CheckCircle, cls: "text-tone-ok" },
};
/** Cards drawn per lane before "mais N": 300 cards in four lanes stay one screen of work to read. */
const STEP = 40;

function Card({ r, onOpen }: { r: Row; onOpen?: (r: Row) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      data-card-id={r.id}
      data-next={r.next || undefined}
      className={`flex flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left ${r.next ? "bg-card shadow-edge ring-2 ring-primary/40" : r.status === "failed" ? "bg-destructive/5 shadow-edge-destructive" : "bg-card shadow-edge"}`}
    >
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 text-[13.5px] font-[450] leading-snug wrap-anywhere">{r.title}</span>
        {r.working && <Loading02 className="size-3.5 shrink-0 animate-spin text-primary" aria-label="fazendo agora" />}
        {r.next && <StatusChip tone="info">próximo</StatusChip>}
      </div>
      {r.rated?.priority && <div><PriorityChip c={r.rated} /></div>}
      {r.lines.map((l) => (
        <p key={l} className="text-xs leading-snug text-muted-foreground">{l}</p>
      ))}
      <div className="flex items-center gap-3 text-xs">
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="text-muted-foreground underline-offset-2 hover:underline max-md:min-h-11">
          {open ? "menos" : "detalhes"}
        </button>
        {r.ref && onOpen && (
          <button type="button" onClick={() => onOpen(r)} className="text-primary underline-offset-2 hover:underline max-md:min-h-11">abrir</button>
        )}
      </div>
      {open && <p className="break-all font-mono text-[11px] text-muted-foreground">id: {r.raw}</p>}
    </div>
  );
}

function Lane({ lane, data, onOpen, onMore }: { lane: PlanLane; data: ReturnType<typeof laneGroups>[PlanLane]; onOpen?: (r: Row) => void; onMore: () => void }) {
  return (
    <div className="flex flex-col gap-2 md:rounded-2xl md:bg-muted/40 md:p-2">
      {data.groups.map((g) => (
        <section key={g.key} aria-label={g.title} className="flex flex-col gap-2">
          <h4 className="flex items-center gap-2 px-1 pt-1 text-xs font-medium text-muted-foreground">
            <span className="truncate">{g.title}</span>
            <span className="font-mono">{g.rows.length}</span>
          </h4>
          {g.rows.map((r) => <Card key={r.id} r={r} onOpen={onOpen} />)}
        </section>
      ))}
      {data.hidden > 0 && (
        <button type="button" onClick={onMore} className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground hover:bg-accent/40 max-md:min-h-11">
          mais {data.hidden}
        </button>
      )}
      {!data.count && <p className="px-1 py-3 text-center text-xs text-muted-foreground">{lane === "todo" ? "Nada a fazer." : "Nada aqui."}</p>}
    </div>
  );
}

export function PlanBoard(props: WorkProps) {
  const { cards, pages, agents, onOpen } = props;
  // `undefined` until the first read: an empty board before it is "loading", never "nothing".
  const [plan, setPlan] = useState<PlanBoardData | null | undefined>(undefined);
  // Read again whenever the queue's cards change (a new event, a merge): the lanes follow the run.
  useEffect(() => {
    let on = true;
    void loadPlanBoard().then((p) => on && setPlan((was) => p ?? (was === undefined ? null : was)));
    return () => {
      on = false;
    };
  }, [cards]);
  const [search, setSearch] = useUrlState("board.q", text);
  const [kinds, setKinds] = useUrlState("board.type", setOf(KINDS));
  const [pageRaw, setPage] = useUrlState("board.page", text);
  const [agentRaw, setAgent] = useUrlState("board.agent", text);
  const [showHidden, setShowHidden] = useUrlState("board.hidden", flag);
  const [by, setBy] = useUrlState("board.group", oneOf(["step", "kind"] as const, "step"));
  const [lane, setLane] = useState<PlanLane>("todo");
  const [limit, setLimit] = useState<Record<PlanLane, number>>({ todo: STEP, doing: STEP, in_review: STEP, done: STEP });
  const f: PlanFilters = useMemo(
    () => ({ search, kinds, page: pickFrom(pageRaw, pages), agent: pickFrom(agentRaw, agents.map((a) => a.value)), showHidden }),
    [search, kinds, pageRaw, pages, agentRaw, agents, showHidden],
  );
  const rows = useMemo(() => (plan ? rowsOf(plan, cards) : []), [plan, cards]);
  const shown = useMemo(() => filterRows(rows, f), [rows, f]);
  const lanes = useMemo(() => laneGroups(shown, by, limit), [shown, by, limit]);

  if (plan === null) return <StudioBoard {...props} />;
  if (plan === undefined)
    return (
      <div className="grid gap-3 p-3 md:grid-cols-4" aria-busy aria-label="Carregando o plano">
        {LANES.map((l) => <div key={l} className="space-y-2"><Skeleton className="h-5 w-24" /><Skeleton className="h-20" /><Skeleton className="h-20" /></div>)}
      </div>
    );
  const hiddenCount = rows.filter((r) => r.hidden).length;
  const onRow = onOpen ? (r: Row) => onOpen({ ref: r.ref } as BoardCard) : undefined;
  const toggle = (k: (typeof KINDS)[number]) => {
    const next = new Set(kinds);
    if (!next.delete(k)) next.add(k);
    setKinds(next);
  };
  const more = (l: PlanLane) => setLimit((m) => ({ ...m, [l]: m[l] + 120 }));
  return (
    <div className="flex flex-col md:min-h-0 md:flex-1" data-testid="plan-board">
      <div className="border-b border-border px-3 py-2">
        <p className="text-sm font-medium" data-testid="plan-headline">{headline(plan, rows)}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {LANES.map((l) => `${LANE[l].label}: ${rows.filter((r) => r.lane === l && !r.hidden).length}`).join(" · ")}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <label className="relative min-w-0 flex-1 basis-40 sm:max-w-xs">
          <SearchMd className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input value={f.search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar tarefa" aria-label="Buscar no quadro" className="h-8 w-full rounded-lg border border-input bg-background pr-2 pl-8 text-sm outline-none focus:ring-2 focus:ring-ring/20 max-md:h-11" />
        </label>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Tipo de tarefa">
          {KINDS.map((k) => (
            <button key={k} type="button" aria-pressed={f.kinds.has(k)} onClick={() => toggle(k)} className={`rounded-full border px-2.5 py-1 text-xs max-md:min-h-11 ${f.kinds.has(k) ? "border-primary/50 bg-primary/10 text-foreground" : "border-border text-muted-foreground"}`}>
              {KIND_WORD[k]}
            </button>
          ))}
        </div>
        <select value={f.page} onChange={(e) => setPage(e.target.value)} aria-label="Página" className="h-8 max-w-[40vw] rounded-lg border border-input bg-background px-2 font-mono text-xs max-md:h-11">
          <option value="">Todas as páginas</option>
          {pages.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        {agents.length > 0 && (
          <select value={f.agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agente" className="h-8 rounded-lg border border-input bg-background px-2 text-xs max-md:h-11">
            <option value="">Qualquer agente</option>
            {agents.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
          </select>
        )}
        {hiddenCount > 0 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={f.showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
            dispensados ({hiddenCount})
          </label>
        )}
        <div className="ml-auto flex rounded-lg bg-muted p-0.5" role="tablist" aria-label="Agrupar por">
          {(["step", "kind"] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={by === v} onClick={() => setBy(v)} className={`rounded-md px-2.5 py-1 text-xs max-md:min-h-11 ${by === v ? "bg-background font-semibold shadow-sm" : "text-muted-foreground"}`}>
              {v === "step" ? "Por página" : "Por tipo"}
            </button>
          ))}
        </div>
      </div>
      {/* Phone: one lane at a time, picked by its tab. */}
      <div className="flex gap-1 overflow-x-auto border-b border-border px-2 py-1.5 md:hidden" role="tablist" aria-label="Colunas">
        {LANES.map((l) => (
          <button key={l} type="button" role="tab" aria-selected={lane === l} onClick={() => setLane(l)} className={`shrink-0 rounded-full px-2.5 py-1 text-xs min-h-11 ${lane === l ? "bg-muted font-semibold" : "text-muted-foreground"}`}>
            {LANE[l].label} <span className="font-mono">{lanes[l].count}</span>
          </button>
        ))}
      </div>
      <div className="md:hidden p-3">
        <p className="pb-2 text-xs text-muted-foreground">{LANE[lane].guide}</p>
        <Lane lane={lane} data={lanes[lane]} onOpen={onRow} onMore={() => more(lane)} />
      </div>
      <div className="hidden gap-3 p-3 md:flex md:min-h-0 md:flex-1 md:overflow-auto">
        {LANES.map((l) => {
          const { Icon, cls } = LANE_ICON[l];
          return (
            <div key={l} className="min-w-[240px] flex-1">
              <div className="flex items-center gap-2 px-1 pb-2" title={LANE[l].guide}>
                <Icon className={`size-4 ${cls}`} />
                <span className="text-sm font-medium">{LANE[l].label}</span>
                <span className="font-mono text-xs text-muted-foreground">{lanes[l].count}</span>
              </div>
              <Lane lane={l} data={lanes[l]} onOpen={onRow} onMore={() => more(l)} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The overview's line while porting runs: how many components are done of how many, and which are written now. The
 * setup's own lines only say what comes after porting ("Depois: instalação e build"), which read as nothing
 * happening while a porter wrote the header. Nothing is drawn outside porting, or where the plan cannot be read.
 */
export function PortingNow({ beat }: { beat: unknown }) {
  const [plan, setPlan] = useState<PlanBoardData | null>(null);
  const [at, setAt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `beat` (the event log) is the trigger
  useEffect(() => {
    // The plan's board reads the run's whole record: once per 15 s is enough for a line, however fast events come.
    // Later, never skipped: the event inside the 15 s may be the last one for minutes, while an agent writes.
    const t = setTimeout(
      () =>
        void loadPlanBoard().then((p) => {
          setPlan(p);
          setAt(Date.now());
        }),
      plan ? Math.max(0, 15_000 - (Date.now() - at)) : 0,
    );
    return () => clearTimeout(t);
  }, [beat]);
  const line = portingLine(plan?.porting ?? null, plan);
  return line ? <p className="mt-1.5 text-sm font-medium text-foreground" data-testid="porting-now">{line}</p> : null;
}

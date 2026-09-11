import { useEffect, useRef, useState } from "react";
import { CheckCircle, ChevronDown, Play, RefreshCcw01 } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import { type AnchoredNote, ComparePanes } from "./compare-panes.tsx";
import { Panel } from "./panel.tsx";
import { type ComponentBench, type PageData, dirtyFirst } from "../data/components.ts";

type Status = "pending" | "porting" | "measuring" | "settled";

/** A component in the build loop: its bench data plus where it is in the loop. */
interface Row extends ComponentBench {
  status: Status;
  provenance?: "library" | "built";
}

/** Seed each component's loop status from its bench result — clean ones are
 *  already settled, the rest start queued (the loop is paused until Play). */
function seed(components: ComponentBench[]): Row[] {
  return dirtyFirst(components).map((c) => ({
    ...c,
    status: (c.settled ?? c.deltas.length === 0) ? "settled" : "pending",
    provenance: c.provenance ?? (c.scope === "global" ? "library" : "built"),
  }));
}

function DeltaCell({ d }: { d: number | null }) {
  if (d == null) return <span className="text-muted-foreground">—</span>;
  return <span className={`font-medium ${d < 0 ? "text-destructive" : "text-success"}`}>{d > 0 ? `+${d}` : d}</span>;
}

/** Remaining-delta trend over rounds — the convergence, as a tiny SVG. */
function Convergence({ history }: { history: number[] }) {
  const w = 160;
  const h = 28;
  const max = Math.max(...history, 1);
  const pts = history.map((v, i) => {
    const x = history.length === 1 ? 0 : (i / (history.length - 1)) * w;
    const y = h - (v / max) * (h - 4) - 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-7 w-40" preserveAspectRatio="none" aria-label="convergence">
      <polyline
        points={pts.join(" ")}
        fill="none"
        stroke="var(--chart-2)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** The page title doubles as the page switcher — click it to change which page
 *  you are watching. Minimal dropdown (no extra dep). */
interface PagePick {
  path: string;
  kind: string;
}

function PageSwitcher({
  page,
  pages,
  onSelect,
}: {
  page: PageData;
  pages: PagePick[];
  onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-sm font-semibold transition-colors hover:bg-accent"
      >
        {page.path}
        <ChevronDown className="size-3.5 text-muted-foreground" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <ul className="absolute left-0 top-full z-50 mt-1 w-72 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg">
            {pages.map((p) => (
              <li key={p.path}>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(p.path);
                    setOpen(false);
                  }}
                  data-active={p.path === page.path}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent data-[active=true]:bg-accent"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{p.path}</span>
                  <Badge variant="outline" className="text-[10px] text-muted-foreground">
                    {p.kind}
                  </Badge>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Join a site base with the page path, so switching pages navigates the
 *  iframe. Sample fallback is a single file — left as-is. */
function withPath(base: string, path: string): string {
  if (/^https?:\/\//.test(base)) {
    try {
      return new URL(path, base).href;
    } catch {
      /* bad path */
    }
  }
  return base;
}

function StatusIcon({ status }: { status: Status }) {
  if (status === "settled") return <CheckCircle className="size-4 text-success" />;
  if (status === "measuring") return <Spinner size="2xs" />;
  if (status === "porting") return <span className="size-2 animate-pulse-brightness rounded-full bg-special" />;
  return <span className="size-2 rounded-full border border-muted-foreground/40" />;
}

export function PageView({
  page,
  pages,
  onSelectPage,
  prodUrl,
  candUrl,
}: {
  page: PageData;
  pages: PagePick[];
  onSelectPage: (path: string) => void;
  prodUrl: string;
  candUrl: string;
}) {
  const [rows, setRows] = useState<Row[]>(() => seed(page.components));
  const [selected, setSelected] = useState(() => dirtyFirst(page.components)[0]?.name ?? "");
  const [notes, setNotes] = useState<AnchoredNote[]>([]);
  const [playing, setPlaying] = useState(false);
  const [history, setHistory] = useState<number[]>(() => [
    seed(page.components).reduce((s, c) => s + (c.status === "settled" ? 0 : c.deltas.length), 0),
  ]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const settled = rows.filter((r) => r.status === "settled").length;
  const remaining = rows.reduce((s, r) => s + (r.status === "settled" ? 0 : r.deltas.length), 0);
  const done = settled === rows.length;
  const score = Math.round(72 + 26 * (settled / rows.length));
  const sel = rows.find((r) => r.name === selected) ?? rows[0]!;
  // A settled component has resolved its deltas; show the loop, not history.
  const selDeltas = sel.status === "settled" ? [] : sel.deltas;
  const selMotion = sel.status === "settled" ? [] : sel.motion;

  // The build→measure loop, one nudge at a time.
  useEffect(() => {
    if (!playing || done) return;
    timer.current = setTimeout(() => {
      setRows((prev) => {
        const next = prev.map((r) => ({ ...r }));
        const active = next.find((r) => r.status === "porting" || r.status === "measuring");
        if (active?.status === "porting") active.status = "measuring";
        else if (active?.status === "measuring") active.status = "settled";
        else {
          const queued = next.find((r) => r.status === "pending");
          if (queued) queued.status = "porting";
        }
        setHistory((h) => [
          ...h,
          next.reduce((s, r) => s + (r.status === "settled" ? 0 : r.deltas.length), 0),
        ]);
        return next;
      });
    }, 1500);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [rows, playing, done]);

  function replay() {
    setRows(seed(page.components));
    setHistory([seed(page.components).reduce((s, c) => s + (c.status === "settled" ? 0 : c.deltas.length), 0)]);
    setPlaying(true);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top strip — page + verdict + convergence, compact */}
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2.5">
        <PageSwitcher page={page} pages={pages} onSelect={onSelectPage} />
        <Badge variant="outline">{page.kind}</Badge>
        <Badge variant={done ? "success" : "secondary"}>
          {settled} of {rows.length} settled
        </Badge>

        <div className="ml-2 flex items-center gap-2">
          <span className={`text-sm font-semibold tabular-nums ${score >= 90 ? "text-success" : "text-warning"}`}>
            {score}
          </span>
          <span className="text-xs text-muted-foreground">score</span>
        </div>

        <div className="flex items-center gap-2">
          <Convergence history={history} />
          <span className="text-xs text-muted-foreground">{remaining} Δ left</span>
        </div>

        <div className="ml-auto flex gap-2">
          {done ? (
            <Button variant="outline" size="sm" onClick={replay}>
              <RefreshCcw01 className="size-4" /> Replay
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={() => setPlaying((p) => !p)}>
              <Play className="size-4" /> {playing ? "Pause" : "Resume"}
            </Button>
          )}
        </div>
      </div>

      {/* Master (components) + detail (compare over deltas), adjacent */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto p-4 lg:grid-cols-[260px_minmax(0,1fr)] lg:overflow-hidden">
        {/* The one component list: build status AND picker */}
        <Panel title="Components" className="flex min-h-0 flex-col">
          <ul className="min-h-0 flex-1 overflow-auto">
            {rows.map((r) => (
              <li key={r.name}>
                <button
                  type="button"
                  onClick={() => setSelected(r.name)}
                  data-active={selected === r.name}
                  className="flex w-full items-center gap-2.5 border-b border-border/50 px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-accent/60 data-[active=true]:bg-accent data-[active=true]:shadow-[inset_2px_0_0_var(--primary)]"
                >
                  <span className="grid size-5 shrink-0 place-items-center">
                    <StatusIcon status={r.status} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium">{r.name}</span>
                      {r.provenance === "library" && (
                        <Badge variant="outline" className="border-success/40 text-[10px] text-success">
                          lib
                        </Badge>
                      )}
                    </div>
                    {r.status === "porting" && (
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div className="h-full animate-preview-ramp rounded-full bg-brand" />
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {r.status === "settled" ? <span className="text-success">0 Δ</span> : `${r.deltas.length} Δ`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Panel>

        {/* Detail: the visual on top, the numbers right under it */}
        <div className="flex min-h-0 flex-col gap-4">
          <div className="min-h-0 flex-1">
            <ComparePanes
              prodUrl={withPath(prodUrl, page.path)}
              candUrl={withPath(candUrl, page.path)}
              focusSelector={sel.selector ?? null}
              onNote={(n) => setNotes((prev) => [n, ...prev])}
            />
          </div>

          <Panel title={`${sel.name} — details`} className="flex max-h-[42%] min-h-0 flex-col">
            <Tabs defaultValue="deltas" className="flex min-h-0 flex-1 flex-col">
              <TabsList variant="underline" className="px-3">
                <TabsTrigger variant="underline" value="deltas">
                  Box-tree {selDeltas.length > 0 && <span className="ml-1 text-destructive">{selDeltas.length}</span>}
                </TabsTrigger>
                <TabsTrigger variant="underline" value="motion">
                  Motion {selMotion.length > 0 && <span className="ml-1 text-warning">{selMotion.length}</span>}
                </TabsTrigger>
                <TabsTrigger variant="underline" value="notes">
                  Notes {notes.length > 0 && <span className="ml-1 text-special">{notes.length}</span>}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="deltas" className="m-0 min-h-0 flex-1 overflow-auto">
                {selDeltas.length === 0 ? (
                  <p className="p-3 text-xs text-muted-foreground">
                    {sel.status === "settled" ? "Settled — deltas resolved." : "Geometry clean."}
                  </p>
                ) : (
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border text-left text-muted-foreground">
                        <th className="px-3 py-2 font-medium">selector</th>
                        <th className="px-3 py-2 font-medium">property</th>
                        <th className="px-3 py-2 text-right font-medium">prod</th>
                        <th className="px-3 py-2 text-right font-medium">cand</th>
                        <th className="px-3 py-2 text-right font-medium">Δ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selDeltas.map((r) => (
                        <tr key={`${r.key}-${r.prop}`} className="border-b border-border/50 last:border-0">
                          <td className="px-3 py-2 font-mono">{r.key}</td>
                          <td className="px-3 py-2 font-mono text-muted-foreground">{r.prop}</td>
                          <td className="px-3 py-2 text-right font-mono text-muted-foreground">{r.prod}</td>
                          <td className="px-3 py-2 text-right font-mono">{r.cand}</td>
                          <td className="px-3 py-2 text-right font-mono">
                            <DeltaCell d={r.d} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </TabsContent>

              <TabsContent value="motion" className="m-0 min-h-0 flex-1 overflow-auto p-3">
                {selMotion.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No motion findings.</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {selMotion.map((m) => (
                      <div key={m.key} className="rounded-lg border border-border p-2.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs">{m.key}</span>
                          <Badge variant="destructive" className="text-[10px]">
                            {m.kind}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">{m.detail}</p>
                      </div>
                    ))}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="notes" className="m-0 min-h-0 flex-1 overflow-auto p-3">
                {notes.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Turn on <span className="text-special">Annotate</span> in the compare toolbar, then
                    click any element to leave a note anchored to it.
                  </p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {notes.map((n, i) => (
                      <li key={i} className="rounded-lg border border-border p-2.5">
                        <div className="mb-1 flex items-center gap-2">
                          <Badge variant="outline" className="border-special/40 text-[10px] text-special">
                            {n.side}
                          </Badge>
                          <code className="truncate font-mono text-[11px] text-muted-foreground">{n.selector}</code>
                        </div>
                        <p className="text-sm">{n.text}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </TabsContent>
            </Tabs>
          </Panel>
        </div>
      </div>
    </div>
  );
}

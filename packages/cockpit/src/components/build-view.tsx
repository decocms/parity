import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle, Play, RefreshCcw01 } from "@untitledui/icons";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { Spinner } from "@ui/components/spinner.tsx";
import { Panel } from "./panel.tsx";

type Status = "pending" | "porting" | "measuring" | "settled";

interface Comp {
  name: string;
  scope?: "global" | "page";
  provenance?: "library" | "built";
  deltas: number;
  status: Status;
}

/** Initial state of one page mid-migration — some settled, one active, rest queued. */
const INITIAL: Comp[] = [
  { name: "Header", scope: "global", provenance: "library", deltas: 0, status: "settled" },
  { name: "Footer", scope: "global", provenance: "library", deltas: 0, status: "settled" },
  { name: "HeroBanner", provenance: "built", deltas: 3, status: "porting" },
  { name: "ShelfProducts", provenance: "built", deltas: 5, status: "pending" },
  { name: "Newsletter", provenance: "built", deltas: 1, status: "pending" },
];

const CHECKS = [
  { name: "visual-regression", status: "warn" as const },
  { name: "console-errors", status: "pass" as const },
  { name: "cache-coverage", status: "pass" as const },
  { name: "web-vitals-mobile", status: "pass" as const },
  { name: "seo-deep-audit", status: "pass" as const },
];

const STATUS_META: Record<Status, { label: string; cls: string }> = {
  pending: { label: "queued", cls: "text-muted-foreground" },
  porting: { label: "porting", cls: "text-special" },
  measuring: { label: "measuring", cls: "text-warning" },
  settled: { label: "settled", cls: "text-success" },
};

/** A quarter-turn conic score ring, coloured by band. */
function ScoreRing({ score }: { score: number }) {
  const color = score >= 90 ? "var(--success)" : score >= 75 ? "var(--warning)" : "var(--destructive)";
  return (
    <div
      className="relative grid size-24 place-items-center rounded-full"
      style={{ background: `conic-gradient(${color} ${score * 3.6}deg, var(--muted) 0)` }}
    >
      <div className="grid size-[76px] place-items-center rounded-full bg-card">
        <div className="text-2xl font-semibold tabular-nums">{score}</div>
        <div className="text-[10px] text-muted-foreground">/ 100</div>
      </div>
    </div>
  );
}

/** Remaining-delta trend over rounds — the convergence, as a tiny SVG. */
function Convergence({ history }: { history: number[] }) {
  const w = 300;
  const h = 56;
  const max = Math.max(...history, 1);
  const pts = history.map((v, i) => {
    const x = history.length === 1 ? 0 : (i / (history.length - 1)) * w;
    const y = h - (v / max) * (h - 6) - 3;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-14 w-full" preserveAspectRatio="none" aria-label="convergence">
      <polyline
        points={pts.join(" ")}
        fill="none"
        stroke="var(--chart-2)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      {history.length > 0 && (
        <circle
          cx={history.length === 1 ? 0 : w}
          cy={h - (history[history.length - 1]! / max) * (h - 6) - 3}
          r="3"
          fill="var(--chart-2)"
        />
      )}
    </svg>
  );
}

export function BuildView({ onOpen }: { onOpen?: (name: string) => void }) {
  const [comps, setComps] = useState<Comp[]>(INITIAL);
  const [playing, setPlaying] = useState(true);
  const [history, setHistory] = useState<number[]>([
    INITIAL.reduce((s, c) => s + c.deltas, 0),
  ]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const settledCount = comps.filter((c) => c.status === "settled").length;
  const remaining = comps.reduce((s, c) => s + c.deltas, 0);
  const done = settledCount === comps.length;
  const score = Math.round(72 + 26 * (settledCount / comps.length));

  // The build→measure loop, one nudge at a time: a queued component starts
  // porting, a porting one flips to measuring, a measuring one settles (deltas
  // resolve to 0). Real events replace this in the activity wave.
  useEffect(() => {
    if (!playing || done) return;
    timer.current = setTimeout(() => {
      setComps((prev) => {
        const next = prev.map((c) => ({ ...c }));
        const active = next.find((c) => c.status === "porting" || c.status === "measuring");
        if (active?.status === "porting") active.status = "measuring";
        else if (active?.status === "measuring") {
          active.status = "settled";
          active.deltas = 0;
        } else {
          const queued = next.find((c) => c.status === "pending");
          if (queued) queued.status = "porting";
        }
        setHistory((h) => [...h, next.reduce((s, c) => s + c.deltas, 0)]);
        return next;
      });
    }, 1400);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [comps, playing, done]);

  function replay() {
    setComps(INITIAL.map((c) => ({ ...c })));
    setHistory([INITIAL.reduce((s, c) => s + c.deltas, 0)]);
    setPlaying(true);
  }

  const trend = useMemo(() => history[0]! - remaining, [history, remaining]);

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">/new-in-roseira-jacquard</h2>
        <Badge variant="outline">plp</Badge>
        <Badge variant={done ? "success" : "secondary"}>
          {settledCount} of {comps.length} settled
        </Badge>
        {!done && (
          <Badge variant="outline" className="gap-1.5">
            <Spinner size="2xs" /> {remaining} deltas remaining
          </Badge>
        )}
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

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* The build loop */}
        <Panel title="Building this page" badge={<Badge variant="secondary">{comps.length} components</Badge>}>
          <ul className="flex flex-col">
            {comps.map((c) => {
              const meta = STATUS_META[c.status];
              return (
                <li key={c.name}>
                  <button
                    type="button"
                    onClick={() => onOpen?.(c.name)}
                    className="flex w-full items-center gap-3 border-b border-border/50 px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-accent/60"
                  >
                  <span className="grid size-5 shrink-0 place-items-center">
                    {c.status === "settled" ? (
                      <CheckCircle className="size-4 text-success" />
                    ) : c.status === "measuring" ? (
                      <Spinner size="2xs" />
                    ) : c.status === "porting" ? (
                      <span className="size-2 animate-pulse-brightness rounded-full bg-special" />
                    ) : (
                      <span className="size-2 rounded-full border border-muted-foreground/40" />
                    )}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{c.name}</span>
                      {c.scope === "global" && (
                        <Badge variant="outline" className="text-[10px]">
                          global
                        </Badge>
                      )}
                      {c.provenance === "library" && (
                        <Badge variant="outline" className="border-success/40 text-[10px] text-success">
                          library
                        </Badge>
                      )}
                    </div>
                    {/* preview-ramp bar while a porter works (real deco keyframe) */}
                    {c.status === "porting" && (
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div className="h-full animate-preview-ramp rounded-full bg-brand" />
                      </div>
                    )}
                  </div>

                  <span className={`shrink-0 text-xs ${meta.cls}`}>{meta.label}</span>
                  <span className="w-16 shrink-0 text-right font-mono text-xs">
                    {c.status === "settled" ? (
                      <span className="text-success">0 Δ</span>
                    ) : (
                      <span className="text-muted-foreground">{c.deltas} Δ</span>
                    )}
                  </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Panel>

        {/* Verdict + convergence */}
        <div className="flex min-h-0 flex-col gap-4">
          <Panel title="Run verdict">
            <div className="flex items-center gap-4 p-4">
              <ScoreRing score={score} />
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className={`text-sm font-semibold ${score >= 90 ? "text-success" : "text-warning"}`}>
                    {score >= 90 ? "Excellent" : "Warnings"}
                  </span>
                  {trend > 0 && (
                    <span className="text-xs text-success">▲ {trend} Δ resolved</span>
                  )}
                </div>
                <span className="text-xs text-muted-foreground">
                  {settledCount} settled · {comps.length - settledCount} in flight
                </span>
              </div>
            </div>
            <div className="flex flex-col gap-1.5 px-4 pb-4">
              {CHECKS.map((ck) => (
                <div key={ck.name} className="flex items-center gap-2 text-xs">
                  <span
                    className={`size-1.5 rounded-full ${
                      ck.status === "pass" ? "bg-success" : ck.status === "warn" ? "bg-warning" : "bg-destructive"
                    }`}
                  />
                  <span className="font-mono text-muted-foreground">{ck.name}</span>
                  <span className={`ml-auto ${ck.status === "pass" ? "text-success" : "text-warning"}`}>
                    {ck.status}
                  </span>
                </div>
              ))}
            </div>
          </Panel>

          <Panel title="Convergence" badge={<Badge variant="secondary">{remaining} Δ left</Badge>}>
            <div className="p-4">
              <Convergence history={history} />
              <p className="mt-2 text-xs text-muted-foreground">
                Total box-tree deltas remaining, per round. The loop is done when it reaches zero
                — no person comparing pixels.
              </p>
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}

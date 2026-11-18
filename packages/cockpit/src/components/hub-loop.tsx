/**
 * "Where the run is": setup as a line while the run is in setup (a "setup ✓" chip afterwards), the
 * rounds as a timeline, and the selected round as a loop of triagem → correção → verificação with
 * the finding sources on the last arc. Drawn from `HubOverview.loop`, which the hub folds from the
 * run's own files; whatever the log does not carry reads "não registrado".
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { type LoopCard, type LoopRound, type LoopView, fromLabel, routeNodes, sourceState, sourceStatusText } from "../lib/loop.ts";
import { LOOP_STEPS, NOT_RECORDED, PHASES, SOURCES, SOURCE_ORDER, type SourceId } from "../lib/loop-copy.ts";

const W = 1220;
const CX = 640;
const CY = 195;
const R = 135;
const rad = (d: number) => (d * Math.PI) / 180;
const pt = (r: number, d: number): [number, number] => [CX + r * Math.cos(rad(d)), CY + r * Math.sin(rad(d))];
/** Arc spans in degrees: triagem, correção, verificação (which holds the sources). */
const ARCS: Array<[number, number]> = [[-90, -30], [-30, 90], [90, 270]];
const SRC_ANGLE = [118, 140, 206, 224, 242, 256];

type Tip = { x: number; y: number; node: ReactNode; wide?: boolean } | null;

function useTip() {
  const [tip, setTip] = useState<Tip>(null);
  const on = (node: () => ReactNode, wide?: boolean) => ({
    onMouseMove: (e: React.MouseEvent) => setTip({ x: e.clientX, y: e.clientY, node: node(), wide }),
    onMouseLeave: () => setTip(null),
  });
  const view = tip && (
    <div
      className={`pointer-events-none fixed z-50 rounded-xl border border-border bg-popover p-3 text-xs shadow-xl ${tip.wide ? "w-[34rem]" : "w-72"}`}
      style={{
        left: Math.max(8, Math.min(tip.x + 16, innerWidth - (tip.wide ? 560 : 300))),
        top: Math.max(8, Math.min(tip.y + 16, innerHeight - (tip.wide ? 460 : 240))),
      }}
    >
      {tip.node}
    </div>
  );
  return { on, view };
}

const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="my-0.5 flex gap-1.5 text-foreground/80"><i className="w-16 shrink-0 not-italic text-muted-foreground">{k}</i><span className="min-w-0">{children}</span></div>
);

function RoundTip({ r }: { r: LoopRound }) {
  const ran = SOURCE_ORDER.filter((s) => r.ran[s]).map((s) => SOURCES[s].label);
  const found = SOURCE_ORDER.filter((s) => r.found[s]).map((s) => `${r.found[s]} de ${SOURCES[s].label}`);
  const unknown = SOURCE_ORDER.every((s) => r.ran[s] === null);
  return (
    <>
      <h4 className="mb-1 flex justify-between text-[13px] font-semibold">Round {r.round}<span className="font-normal text-muted-foreground">{r.score !== undefined ? `score ${r.score}` : "score não registrado"}</span></h4>
      <Row k="PRs">{r.prs ?? NOT_RECORDED}</Row>
      <Row k="cards">{r.cards.length ? `${r.cards.length} (${r.cards.filter((c) => c.status === "done").length} fechados)` : NOT_RECORDED}</Row>
      <Row k="achados de">{found.join(", ") || (unknown ? NOT_RECORDED : "nenhum")}</Row>
      <Row k="verificou">{unknown ? NOT_RECORDED : ran.join(", ") || "nenhuma fonte registrada"}</Row>
      {r.state !== "upcoming" && <div className="mt-1.5 text-muted-foreground">clique para abrir</div>}
    </>
  );
}

function SourceTip({ s, v, r }: { s: SourceId; v: LoopView; r: LoopRound }) {
  const c = SOURCES[s];
  return (
    <>
      <h4 className="mb-1 flex justify-between text-[13px] font-semibold">{c.label}<span className="font-normal text-muted-foreground">{c.who}</span></h4>
      <p className="text-foreground/80">{c.what}</p>
      <div className="mt-2" />
      <Row k="gera">{c.gives}</Row>
      <Row k="como"><code className="text-foreground/70">{c.how}</code></Row>
      <Row k="quando">{c.when}</Row>
      <Row k={`round ${r.round}`}>{sourceStatusText(v, r, s)}</Row>
    </>
  );
}

/** The correção popover: Studio-style cards with the card's real route. */
export function CardsList({ cards, round }: { cards: LoopCard[]; round: number }) {
  if (!cards.length) return <p className="text-muted-foreground">Cards deste round: {NOT_RECORDED}.</p>;
  const doing = cards.filter((c) => c.status === "in_progress" || c.status === "in_review").length;
  return (
    <>
      <h4 className="mb-1 flex justify-between text-[13px] font-semibold">Cards do round {round}<span className="font-normal text-muted-foreground">{doing} em andamento · {cards.filter((c) => c.status === "done").length} merged</span></h4>
      {cards.slice(0, 12).map((c) => {
        const nodes = routeNodes(c);
        const cur = nodes?.find((n) => n.state === "cur");
        return (
          <div key={c.id} className="mt-2 rounded-lg border border-border bg-card p-2.5">
            <div className="flex justify-between gap-2">
              <b className="text-[13px] leading-snug">{c.title}</b>
              <span className="shrink-0 text-[11px] text-muted-foreground">{c.status === "done" ? "merged" : cur ? `em ${cur.label}` : c.status === "deferred" ? "adiado" : c.status === "unknown" ? "status não registrado" : c.status === "todo" ? "na fila" : "em andamento"}</span>
            </div>
            <div className="my-1 flex flex-wrap gap-1 text-[11px] text-muted-foreground">
              <span className="max-w-48 truncate rounded border border-border px-1.5">{c.id}</span>
              {c.component && <span className="rounded border border-border px-1.5">{c.component}</span>}
              {c.where && <span className="rounded border border-border px-1.5">{c.where}</span>}
              {c.from && <span className="rounded border border-warning/50 px-1.5 text-warning">de: {fromLabel(c.from)}</span>}
            </div>
            {nodes ? (
              <div className="flex items-start">
                {nodes.map((n, i) => (
                  <div key={i} className="flex flex-1 items-start last:flex-none">
                    <div className="flex w-14 flex-col items-center gap-0.5">
                      <span className={`relative rounded-full ${n.state === "todo" ? "opacity-40 grayscale" : ""}`}>
                        <AgentAvatar agent={n.agent} size="md" now={n.state === "cur" ? c.title : undefined} className={`ring-2 ${n.state === "done" ? "ring-(--loop-ok)" : n.state === "cur" ? "ring-brand" : "ring-border"}`} />
                        {n.state === "cur" && <span className="absolute -inset-1 animate-ping rounded-full border-2 border-brand" />}
                      </span>
                      <span className={`whitespace-nowrap text-[10px] ${n.state === "cur" ? "font-semibold text-brand" : n.state === "done" ? "text-(--loop-ok)" : "text-muted-foreground"}`}>{agentName(n.agent)}</span>
                    </div>
                    {i < nodes.length - 1 && <span className={`mt-[5px] h-0.5 min-w-1.5 flex-1 ${n.state === "done" ? "bg-(--loop-ok)/60" : "bg-border"}`} />}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">rota {NOT_RECORDED}</p>
            )}
            {c.backs.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {c.backs.map((b) => <span key={b.gate} className="rounded border border-warning/50 px-1.5 text-[10.5px] text-warning">↺ {b.gate} reprovou {b.n}× → {b.doer.replace(/^parity:/, "")}</span>)}
              </div>
            )}
          </div>
        );
      })}
      {cards.length > 12 && <p className="mt-2 text-muted-foreground">+ {cards.length - 12} cards</p>}
    </>
  );
}

function useWide() {
  const [w, setW] = useState(() => matchMedia("(min-width: 900px)").matches);
  useEffect(() => {
    const q = matchMedia("(min-width: 900px)");
    const f = () => setW(q.matches);
    q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, []);
  return w;
}

const pulse = (x: number, y: number, r: number) => <circle cx={x} cy={y} r={r} className="fill-brand loop-pulse" opacity={0.6} />;

export function LoopPanel({ loop, phase }: { loop: LoopView | null; phase?: string }) {
  const wide = useWide();
  const { on, view } = useTip();
  const live = loop?.current?.round;
  const [picked, setPicked] = useState<number | null>(null);
  const [openSetup, setOpenSetup] = useState(false);
  // Follow the run while nobody picked a round; a pick sticks.
  const sel = picked ?? live ?? loop?.rounds.filter((r) => r.state === "done").at(-1)?.round ?? 1;
  const round = loop?.rounds.find((r) => r.round === sel);
  if (!loop || !loop.rounds.length && loop.setup.done) return <p className="py-6 text-center text-sm text-muted-foreground">O loop de rounds ainda não começou.</p>;

  if (!loop.setup.done) return <SetupLine loop={loop} phase={phase} />;
  if (!round) return null;
  const isCur = live === round.round;
  const stepNow = isCur ? loop.current?.step ?? -1 : round.state === "done" ? 3 : -1;
  const budget = Math.max(loop.budget ?? 0, loop.rounds.length);

  return (
    <div>
      {wide ? (
        <LoopSvg loop={loop} sel={sel} round={round} isCur={isCur} stepNow={stepNow} budget={budget} openSetup={openSetup} setOpenSetup={setOpenSetup} onPick={setPicked} on={on} />
      ) : (
        <CompactTimeline loop={loop} sel={sel} onPick={setPicked} openSetup={openSetup} setOpenSetup={setOpenSetup} />
      )}
      <RoundDetail loop={loop} round={round} isCur={isCur} stepNow={stepNow} wide={wide} on={on} />
      {view}
    </div>
  );
}

function SetupLine({ loop, phase }: { loop: LoopView; phase?: string }) {
  const ph = loop.setup.phases;
  const at = Math.max(0, ph.findIndex((p) => p.state === "current"));
  return (
    <div className="overflow-x-auto pb-1">
      <p className="mb-2 text-sm font-semibold">Setup · passo {at + 1} de {ph.length}{phase ? <span className="ml-2 font-normal text-muted-foreground">{phase}</span> : null}</p>
      <ol className="flex min-w-max items-start">
        {ph.map((p, i) => (
          <li key={p.id} className="flex items-start">
            <div className="flex w-24 flex-col items-center gap-1.5">
              <span className={`relative size-3.5 rounded-full border-2 ${p.state === "done" ? "border-(--loop-ok) bg-(--loop-ok)" : p.state === "current" ? "border-brand bg-brand" : "border-border bg-card"}`}>
                {p.state === "current" && <span className="absolute -inset-1 animate-ping rounded-full border-2 border-brand" />}
              </span>
              <span className={`text-[11px] ${p.state === "current" ? "font-semibold text-brand" : p.state === "done" ? "text-foreground" : "text-muted-foreground"}`}>{p.label}</span>
            </div>
            {i < ph.length - 1 && <span className={`mt-1.5 h-0.5 w-6 ${p.state === "done" ? "bg-(--loop-ok)/60" : "bg-border"}`} />}
          </li>
        ))}
        <li className="ml-2 mt-[-4px] flex flex-col items-center gap-1 text-[10px] text-muted-foreground"><span className="grid size-6 place-items-center rounded-full border border-dashed border-border">↻</span>loop de rounds</li>
      </ol>
      <p className="mt-3 text-xs text-muted-foreground">As fases de setup só aparecem aqui; depois de prontas viram um chip “setup ✓”.</p>
    </div>
  );
}

function SetupChip({ loop, open, toggle }: { loop: LoopView; open: boolean; toggle: () => void }) {
  return (
    <button type="button" onClick={toggle} aria-expanded={open} className="rounded-full border border-(--loop-ok)/40 bg-(--loop-ok)/10 px-3 py-1 text-xs text-(--loop-ok)">
      setup ✓
    </button>
  );
}

function LoopSvg(p: {
  loop: LoopView; sel: number; round: LoopRound; isCur: boolean; stepNow: number; budget: number;
  openSetup: boolean; setOpenSetup: (b: boolean) => void; onPick: (r: number) => void; on: ReturnType<typeof useTip>["on"];
}) {
  const { loop, sel, round, isCur, stepNow, budget, on } = p;
  const total = budget;
  const lgap = Math.min(74, (CX - R - 28 - 210) / Math.max(1, sel - 1));
  const rgap = Math.min(74, (W - 90 - (CX + R + 28)) / Math.max(1, total - sel));
  const X = (r: number) => (r === sel ? CX : r < sel ? CX - R - 28 - (sel - 1 - r) * lgap : CX + R + 28 + (r - sel - 1) * rgap);
  const sx = X(1) - 110;
  const endX = Math.min(W - 60, X(total) + 80);
  const liveRound = loop.current?.round ?? (loop.finished ? total + 1 : 0);
  const curText = isCur ? `${LOOP_STEPS[loop.current?.step ?? 0] ?? "—"}${stepNow === 2 && loop.current?.source ? ` · ${SOURCES[loop.current.source].label}` : ""}` : round.score !== undefined ? `score ${round.score}` : "score não registrado";
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} 390`} className="h-[390px] w-full overflow-visible" role="img" aria-label={`Round ${sel} de ${total}`}>
        <g className="cursor-pointer" onClick={() => p.setOpenSetup(!p.openSetup)} {...on(() => <><h4 className="mb-1 text-[13px] font-semibold">Setup <span className="font-normal text-muted-foreground">{loop.setup.phases.length} fases ✓</span></h4><p className="text-muted-foreground">{loop.setup.phases.map((x) => x.label).join(" → ")}</p><p className="mt-1.5 text-muted-foreground">clique para abrir</p></>)}>
          <rect x={sx - 48} y={CY - 15} width={96} height={30} rx={15} className="fill-(--loop-ok)/10 stroke-(--loop-ok)/40" />
          <text x={sx} y={CY + 4} textAnchor="middle" className="fill-(--loop-ok) text-[12px]">setup ✓</text>
        </g>
        {p.openSetup && loop.setup.phases.map((x, i) => <text key={x.id} x={sx - 40} y={CY + 40 + i * 15} className="fill-muted-foreground text-[11px]">✓ {x.label}</text>)}
        <line x1={sx + 48} y1={CY} x2={endX} y2={CY} className="stroke-border" strokeWidth={3} />
        <line x1={sx + 48} y1={CY} x2={loop.finished ? endX : Math.min(X(liveRound), sel === liveRound ? CX - R : X(liveRound))} y2={CY} className="stroke-(--loop-ok)/60" strokeWidth={3} />
        <path d={`M ${endX} ${CY} L ${endX} ${CY - 34} L ${endX + 22} ${CY - 27} L ${endX} ${CY - 20}`} fill={loop.finished ? "currentColor" : "none"} className={`${loop.finished ? "text-(--loop-ok)" : "text-muted-foreground"} stroke-current`} strokeWidth={1.5} />
        <text x={endX} y={CY + 26} textAnchor="middle" className={`text-[12px] ${loop.finished ? "fill-(--loop-ok)" : "fill-muted-foreground"}`}>{loop.finished ? "go-live ✓" : "go-live"}</text>

        {loop.rounds.filter((r) => r.round !== sel).map((r) => {
          const x = X(r.round);
          const cur = r.state === "current";
          const done = r.state === "done";
          return (
            <g key={r.round}>
              {cur && pulse(x, CY, 11)}
              <circle cx={x} cy={CY} r={cur ? 13 : 11} strokeWidth={2} strokeDasharray={done || cur ? undefined : "3 3"} className={`${done ? "fill-(--loop-ok)/10 stroke-(--loop-ok)" : cur ? "fill-brand stroke-brand" : "fill-card stroke-border"} ${r.state !== "upcoming" ? "cursor-pointer" : ""}`} onClick={() => r.state !== "upcoming" && p.onPick(r.round)} {...on(() => <RoundTip r={r} />)} />
              <text x={x} y={CY + 4} textAnchor="middle" className={`text-[12px] ${cur ? "fill-brand-foreground" : "fill-foreground"}`}>{r.round}</text>
              <text x={x} y={CY + 32} textAnchor="middle" className="fill-muted-foreground text-[12px]">{r.score ?? ""}</text>
            </g>
          );
        })}

        <circle cx={CX} cy={CY} r={R} className="fill-card stroke-border" strokeWidth={2} />
        {ARCS.map(([a0, a1], i) => {
          const st = stepNow > i ? "done" : stepNow === i ? "cur" : "todo";
          const [x0, y0] = pt(R, a0);
          const [x1, y1] = pt(R, a1);
          const d = `M ${x0} ${y0} A ${R} ${R} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
          const am = rad(i === 2 ? 103 : (a0 + a1) / 2);
          const lx = CX + (R + 26) * Math.cos(am);
          const ly = CY + (R + 26) * Math.sin(am) + 6;
          const tipFor = i === 1
            ? on(() => <CardsList cards={round.cards} round={round.round} />, true)
            : on(() => <><h4 className="mb-1 flex justify-between text-[13px] font-semibold">{PHASES[i]!.n}<span className="font-normal text-muted-foreground">{PHASES[i]!.who}</span></h4><p className="text-foreground/80">{PHASES[i]!.what}</p></>);
          return (
            <g key={i}>
              <path d={d} fill="none" strokeLinecap="round" strokeWidth={st === "todo" ? 3 : 7} className={st === "done" ? "stroke-(--loop-ok)" : st === "cur" ? "stroke-brand" : "stroke-border"} />
              <path d={d} fill="none" stroke="transparent" strokeWidth={i === 2 ? 10 : 28} className="cursor-pointer" {...tipFor} />
              <text x={lx} y={ly} textAnchor={Math.cos(am) > 0.3 ? "start" : Math.cos(am) < -0.3 ? "end" : "middle"} className={`text-[17px] font-semibold ${st === "cur" ? "fill-brand" : st === "todo" ? "fill-muted-foreground" : "fill-foreground"}`}>{LOOP_STEPS[i]}</text>
            </g>
          );
        })}
        {SOURCE_ORDER.map((s, i) => {
          const st = sourceState(loop, round, s);
          const a = rad(SRC_ANGLE[i]!);
          const x = CX + R * Math.cos(a);
          const y = CY + R * Math.sin(a);
          return (
            <g key={s}>
              {st === "current" && pulse(x, y, 12)}
              <circle cx={x} cy={y} r={st === "current" ? 11 : 8} strokeDasharray={st === "off" || st === "unknown" ? "2 2" : undefined} strokeWidth={st === "off" || st === "unknown" ? 1.5 : 0} className={`cursor-pointer ${st === "current" ? "fill-brand" : st === "done" ? "fill-(--loop-ok)" : "fill-card stroke-muted-foreground/60"}`} {...on(() => <SourceTip s={s} v={loop} r={round} />)} />
              <text x={CX + (R + 18) * Math.cos(a)} y={CY + (R + 18) * Math.sin(a) + 5} textAnchor="end" className={`text-[13px] ${st === "current" ? "fill-brand font-bold" : st === "done" ? "fill-foreground" : "fill-muted-foreground"}`}>{SOURCES[s].label}</text>
            </g>
          );
        })}
        <circle cx={CX} cy={CY - R} r={13} className="fill-card" />
        <path d={`M ${CX - 5} ${CY - R - 8} L ${CX + 5} ${CY - R} L ${CX - 5} ${CY - R + 8}`} fill="none" strokeWidth={3.5} strokeLinecap="round" strokeLinejoin="round" className="stroke-(--loop-ok)/80" />
        <text x={CX} y={CY - 16} textAnchor="middle" className="fill-foreground text-[32px] font-bold">round {sel}</text>
        <text x={CX} y={CY + 12} textAnchor="middle" className={`text-[15px] ${isCur ? "fill-brand" : "fill-muted-foreground"}`}>{curText}</text>
        <text x={CX} y={CY + 34} textAnchor="middle" className="fill-muted-foreground text-[13px]">{isCur && loop.stage ? loop.stage : "estágio não registrado"} · de {total}</text>
      </svg>
    </div>
  );
}

/** Phone: the same timeline as a scrolling row of dots, no circle. */
function CompactTimeline({ loop, sel, onPick, openSetup, setOpenSetup }: { loop: LoopView; sel: number; onPick: (r: number) => void; openSetup: boolean; setOpenSetup: (b: boolean) => void }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    row.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [sel]);
  return (
    <div>
      <div ref={row} className="hscroll flex items-center gap-2 pb-2">
        <SetupChip loop={loop} open={openSetup} toggle={() => setOpenSetup(!openSetup)} />
        {loop.rounds.map((r) => (
          <button key={r.round} type="button" disabled={r.state === "upcoming"} aria-current={r.round === sel} onClick={() => onPick(r.round)} className={`flex shrink-0 flex-col items-center rounded-lg border px-2.5 py-1 text-xs ${r.round === sel ? "border-brand" : "border-border"} ${r.state === "done" ? "text-(--loop-ok)" : r.state === "current" ? "text-brand" : "text-muted-foreground opacity-60"}`}>
            <b>{r.round}</b>
            <span className="text-[10px] text-muted-foreground">{r.score ?? "—"}</span>
          </button>
        ))}
        <span className={`shrink-0 text-xs ${loop.finished ? "text-(--loop-ok)" : "text-muted-foreground"}`}>⚑ go-live</span>
      </div>
      {openSetup && <p className="mb-2 text-xs text-muted-foreground">✓ {loop.setup.phases.map((p) => p.label).join(" → ")}</p>}
    </div>
  );
}

function RoundDetail({ loop, round, isCur, stepNow, wide, on }: { loop: LoopView; round: LoopRound; isCur: boolean; stepNow: number; wide: boolean; on: ReturnType<typeof useTip>["on"] }) {
  const [openCards, setOpenCards] = useState(false);
  const st = (i: number) => (stepNow > i ? "done" : stepNow === i ? "cur" : "");
  const tile = (s: string) => `relative min-w-0 overflow-hidden rounded-xl border p-2.5 ${s === "done" ? "border-(--loop-ok)/40 bg-(--loop-ok)/10" : s === "cur" ? "border-brand" : "border-border bg-card"}`;
  const title = (s: string, n: string) => <b className={`block text-xs ${s === "done" ? "text-(--loop-ok)" : s === "cur" ? "text-brand" : ""}`}>{n}{s === "done" ? " ✓" : ""}</b>;
  const min = (n?: number) => (n !== undefined ? `${n} min` : "");
  const cards = round.cards;
  const doing = cards.filter((c) => c.status === "in_progress" || c.status === "in_review").length;
  return (
    <div className="grid gap-4 border-t border-border pt-4 md:grid-cols-[15rem_1fr] md:gap-6">
      <div>
        <div className="flex items-center gap-2 text-lg font-bold">Round {round.round} <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${isCur ? "border-brand bg-brand text-brand-foreground" : "border-border font-normal text-muted-foreground"}`}>{isCur ? "agora" : round.state === "done" ? "concluído" : "adiante"}</span></div>
        <div className="mt-1 text-xs text-muted-foreground">{round.score !== undefined ? `score ${round.score}` : "score não registrado"}{isCur && loop.stage ? ` · estágio ${loop.stage}` : ""}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">{round.closed !== undefined || round.prs !== undefined ? `${round.closed ?? "?"} cards fechados · ${round.prs ?? "?"} PRs` : cards.length ? `${doing} em andamento · ${cards.filter((c) => c.status === "done").length} merged` : `cards ${NOT_RECORDED}`}</div>
        <div className="mt-2 text-xs text-muted-foreground">Os achados da verificação viram cards na triagem do round seguinte.</div>
      </div>
      <div className="grid gap-1.5 md:grid-cols-[1fr_1.4fr_2fr]">
        <div className={tile(st(0))}>{title(st(0), "triagem")}<small className="text-[11px] text-muted-foreground">{min(round.minutes.triage)}</small></div>
        <div
          className={`${tile(st(1))} cursor-pointer hover:border-brand/50`}
          onClick={() => setOpenCards(!openCards)}
          {...(wide ? on(() => <CardsList cards={cards} round={round.round} />, true) : {})}
        >
          {title(st(1), "correção")}
          <small className="text-[11px] text-muted-foreground">{[min(round.minutes.fix), cards.length ? `${cards.length} cards` : `cards ${NOT_RECORDED}`].filter(Boolean).join(" · ")}</small>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {cards.map((c) => (
              <span key={c.id} title={c.title} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background px-1.5 py-px text-[10.5px] text-muted-foreground">
                <i className={`size-1.5 shrink-0 rounded-full ${c.status === "done" ? "bg-(--loop-ok)" : c.status === "in_progress" || c.status === "in_review" ? "bg-brand shadow-[0_0_0_3px_color-mix(in_oklab,var(--brand)_30%,transparent)]" : "bg-border"}`} />
                <span className="truncate">{c.id.split(":").at(-1)?.slice(0, 22)}</span>
              </span>
            ))}
          </div>
          <div className="mt-1.5 text-[10.5px] text-muted-foreground">{wide ? "passe o mouse para ver os cards" : "toque para ver os cards"}</div>
          {!wide && openCards && <div className="mt-2 text-xs" onClick={(e) => e.stopPropagation()}><CardsList cards={cards} round={round.round} /></div>}
        </div>
        <div className={tile(st(2))}>
          {title(st(2), "verificação")}
          <small className="text-[11px] text-muted-foreground">{min(round.minutes.verify) || (st(2) === "cur" ? "rodando" : "")} · fontes de achados</small>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {SOURCE_ORDER.map((s) => {
              const state = sourceState(loop, round, s);
              const f = round.found[s];
              return (
                <span key={s} {...(wide ? on(() => <SourceTip s={s} v={loop} r={round} />) : {})} title={wide ? undefined : sourceStatusText(loop, round, s)} className={`rounded-full border px-2 py-px text-[10px] ${f ? "border-warning text-warning" : state === "current" ? "border-brand bg-brand text-brand-foreground" : state === "done" ? "border-(--loop-ok)/40 text-(--loop-ok)" : "border-border text-muted-foreground"} ${state === "off" ? "line-through opacity-40" : ""} ${state === "unknown" ? "opacity-50" : ""}`}>
                  {SOURCES[s].label}{f ? ` · ${f}` : state === "unknown" ? " · ?" : ""}
                </span>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}


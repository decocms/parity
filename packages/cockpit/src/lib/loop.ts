import { type SourceId, SOURCES } from "./loop-copy.ts";

/** Mirrors `packages/parity/src/hub/loop.ts`: the server folds, the client only draws. */
export interface LoopCard {
  id: string;
  title: string;
  component?: string;
  where?: string;
  from?: string;
  status: "todo" | "in_progress" | "in_review" | "done" | "deferred" | "unknown";
  route: Array<{ step: string; agent?: string }> | null;
  at: number;
  pr?: string;
  backs: Array<{ gate: string; n: number; doer: string }>;
}
export interface LoopRound {
  round: number;
  state: "done" | "current" | "upcoming";
  score?: number;
  golden?: string;
  prs?: number;
  closed?: number;
  opened?: number;
  minutes: { triage?: number; fix?: number; verify?: number };
  ran: Record<SourceId, boolean | null>;
  found: Partial<Record<SourceId, number>>;
  cards: LoopCard[];
}
export interface LoopView {
  setup: { done: boolean; phases: Array<{ id: string; label: string; state: string }> };
  stage?: string;
  budget: number | null;
  finished: boolean;
  current: { round: number; step: 0 | 1 | 2 | null; source: SourceId | null } | null;
  rounds: LoopRound[];
}

export type SourceState = "current" | "done" | "off" | "unknown";

/** One source's state in the selected round. `current` only when that round is the live one and the run is on it. */
export function sourceState(v: LoopView, r: LoopRound, s: SourceId): SourceState {
  const live = v.current && v.current.round === r.round;
  if (live && v.current?.step === 2 && v.current.source === s) return "current";
  const ran = r.ran[s];
  return ran === null ? "unknown" : ran ? "done" : "off";
}

/** The tooltip's "status nesta rodada" line, honest about what the log does not say. */
export function sourceStatusText(v: LoopView, r: LoopRound, s: SourceId): string {
  const st = sourceState(v, r, s);
  if (st === "current") return "rodando agora";
  if (st === "unknown") return "não registrado (o log não cobre esta rodada)";
  if (st === "off") return "nenhum evento desta fonte nesta rodada";
  const f = r.found[s];
  return f === undefined ? "feito · achados não registrados" : f ? `feito · ${f} achado(s) → cards na rodada ${r.round + 1}` : "feito · nada novo";
}

export const srcLabel = (id: string) => SOURCES[id as SourceId]?.label ?? id;

/** The card's `from` as a label: a known source by its name, anything else as written. */
export const fromLabel = (from?: string) => (from ? srcLabel(from) : undefined);

export type RouteNode = { label: string; agent: string; state: "done" | "cur" | "todo" };
/** Route nodes for a card; null = no route was recorded (the UI says so, it does not invent one). */
export function routeNodes(c: LoopCard): RouteNode[] | null {
  if (!c.route) return null;
  return c.route.map((s, i) => ({
    label: s.agent?.replace(/^parity:/, "") ?? s.step,
    agent: s.agent ?? s.step,
    state: c.at > i || c.status === "done" ? "done" : c.at === i ? "cur" : "todo",
  }));
}

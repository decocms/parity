/** Pure helpers for the time and milestone panels (no React: tested from packages/parity). */
import type { Capacity, Estimate, HaltReason } from "./hub.ts";

export const REASON_LABEL: Record<HaltReason, string> = {
  "usage-limit": "limite de uso",
  auth: "sessão deslogada",
  "machine-down": "máquina fora",
  "waiting-owner": "esperando o dono",
  ci: "CI",
  crash: "sessão caiu",
  stuck: "travado",
  unknown: "sem registro",
};

/** `1h05`, `42min`, `<1min`. Never a negative or NaN. */
export function fmtDur(ms: number): string {
  const m = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 60000));
  if (m < 1) return "<1min";
  return m < 60 ? `${m}min` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

export interface Seg {
  kind: "active" | "halt";
  pct: number;
  label?: string;
  reason?: HaltReason;
}

/** The window cut into active and halted stretches, left to right; percentages sum to 100. */
export function timelineSegments(window: { from: number; to: number }, halts: Array<{ from: number; to: number; reason: HaltReason }>): Seg[] {
  const span = window.to - window.from;
  if (span <= 0) return [];
  const out: Seg[] = [];
  let at = window.from;
  const push = (kind: Seg["kind"], from: number, to: number, reason?: HaltReason) => {
    if (to <= from) return;
    out.push({ kind, pct: ((to - from) / span) * 100, reason, label: reason ? `${REASON_LABEL[reason]} · ${fmtDur(to - from)}` : undefined });
  };
  for (const h of [...halts].sort((a, b) => a.from - b.from)) {
    const from = Math.max(h.from, at);
    const to = Math.min(h.to, window.to);
    if (to <= from) continue;
    push("active", at, from);
    push("halt", from, to, h.reason);
    at = to;
  }
  push("active", at, window.to);
  return out;
}

/** The sentence a tile prints for an estimate. A range is always two numbers; no data is words. */
export function estimateText(e: Estimate): string {
  if (e.status === "none") return e.reason;
  if (e.status === "done") return "nada a fazer no marco";
  const lo = fmtDur(e.lowMs);
  const hi = fmtDur(e.highMs);
  return lo === hi ? `~${lo}` : `${lo} a ${hi}`;
}

/** "This machine fits N agents at once, limited by X": the one sentence about capacity. */
export const capacityText = (c: Capacity): string => {
  const by = { memory: "RAM", cpu: "CPU", swap: "swap", disk: "disco", max: "o teto do orçamento", unknown: "medida incompleta" }[c.limitedBy];
  return c.slots < 1 ? `esta máquina está sem folga agora (limitada por ${by})` : `esta máquina aguenta ${c.slots} ${c.slots === 1 ? "agente" : "agentes"} em paralelo (limitado por ${by})`;
};

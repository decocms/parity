/** Pure helpers for the time and milestone panels (no React: tested from packages/parity). */
import type { Attainment, Capacity, Estimate, HaltReason, LostCause, Unpublished } from "./hub.ts";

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

export interface AttainmentRow {
  path: string;
  /** `below` is the one to look at; `unmeasured` is NEVER shown as passing. */
  state: "below" | "unmeasured" | "ok";
  score: number | null;
  said?: string;
  runId: string | null;
  /** Its number is of the store's previous recording: shown, and counted as not measured. */
  beforeRecording?: true;
}

/**
 * What the milestone card prints for a score target: the pages that need work first (lowest score
 * on top), then those nobody measured, then the ones at target. Counts come from the server so the
 * card and `parity milestones --json` cannot disagree.
 */
export function attainmentView(a: Attainment): { rows: AttainmentRow[]; below: number; unmeasured: number } {
  // A number of the previous recording is neither below nor at target: the page waits to be measured again.
  const rows = a.pages.map((p): AttainmentRow => ({ path: p.path, score: p.score, ...(p.said ? { said: p.said } : {}), runId: p.runId, ...(p.beforeRecording ? { beforeRecording: true as const } : {}), state: p.score === null || p.beforeRecording ? "unmeasured" : p.atTarget ? "ok" : "below" }));
  const order = { below: 0, unmeasured: 1, ok: 2 } as const;
  rows.sort((x, y) => order[x.state] - order[y.state] || (x.score ?? 0) - (y.score ?? 0));
  return { rows, below: rows.filter((r) => r.state === "below").length, unmeasured: rows.filter((r) => r.state === "unmeasured").length };
}

/** Why an agent stopped, in the words the screen uses; the keys are the `halt-start` reasons. */
const LOST_REASON: Record<string, string> = {
  "usage-limit": "parado: limite de gasto da org",
  auth: "parado: sessão deslogada",
  "machine-down": "parado: máquina fora",
  "waiting-owner": "esperando o owner",
  ci: "esperando o CI",
  crash: "parado: sessão caiu",
  stuck: "travado: nada se move",
  unknown: "parado: motivo não registrado",
};

const hm = (iso: string) => {
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "?" : t.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
};

/**
 * What a lost agent reads: the recorded halt and when the loop picks up again, or "perdido" when the
 * log recorded no reason (never a reason made up). An open halt with no reset time says it is still stopped.
 */
export function lostText(h: LostCause | undefined): string {
  if (!h) return "perdido (sessão encerrada)";
  const why = LOST_REASON[h.reason] ?? `parado: ${h.reason}`;
  if (h.resumedAt) return `${why} · o loop retomou às ${hm(h.resumedAt)}`;
  return h.resetAt ? `${why} · deve voltar às ${hm(h.resetAt)}` : `${why} · ainda parado`;
}

/** "3 commits locais não enviados (branch fix/x)" and/or "2 arquivos não commitados"; never empty for a listed worktree. */
export function unpublishedText(w: Unpublished): string {
  const parts: string[] = [];
  if (w.ahead > 0) parts.push(`${w.ahead} ${w.ahead === 1 ? "commit local não enviado" : "commits locais não enviados"} (branch ${w.branch ?? "sem branch"})`);
  if (w.dirty > 0) parts.push(`${w.dirty} ${w.dirty === 1 ? "arquivo não commitado" : "arquivos não commitados"}${w.ahead > 0 ? "" : ` (branch ${w.branch ?? "sem branch"})`}`);
  return parts.join(" · ");
}

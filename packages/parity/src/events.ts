/**
 * The migration event log — the single, sanctioned way anything (a command, a
 * hook, the orchestrator) records that something happened, so the cockpit's
 * activity feed reflects the real process.
 *
 * Append-only JSONL at `<dir>/events.jsonl`. The cockpit daemon tails that file
 * and fans it out over SSE, so an emitter never needs to know a daemon exists —
 * it just appends. This is deliberately the same shape `parity plan set-status`
 * has: a thin, deterministic write, not a prose convention.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEmit } from "./halts.ts";

/** A recorded migration event. `type` groups it; the rest is free-form data. */
export interface MigrationEvent {
  ts: string;
  type: string;
  [key: string]: unknown;
}

/**
 * Append one event to `<dir>/events.jsonl` (dir defaults to `.parity`). The
 * timestamp is stamped here so every emitter is consistent. Never throws — a
 * failed emit must not take a real command down with it.
 */
export function emitEvent(dir: string, type: string, data: Record<string, unknown> = {}): void {
  try {
    const file = join(dir, "events.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const event: MigrationEvent = { ts: new Date().toISOString(), type, ...data };
    appendFileSync(file, `${JSON.stringify(event)}\n`);
    afterEmit(dir, type, data);
  } catch {
    /* an activity-log write must never break the command that emitted it */
  }
}

/**
 * `status {kind, name, from, to, by}` — a plan row moved. Emitted by the callers
 * of the plan setters (they have the `.parity` dir; the setters are pure), once
 * per move, and never for a no-op: a card that "moves" to its own column is
 * noise the board would animate. `from` is null for a row the call created.
 * `by` is the agent type when the caller exported `PARITY_AGENT`, else the
 * surface that made the change.
 */
export function emitStatusChange(
  dir: string,
  ev: { kind: "component" | "page"; name: string; page?: string; from: string | null; to: string },
  surface = "cli",
): void {
  if (ev.from === ev.to) return;
  emitEvent(dir, "status", { ...ev, by: process.env.PARITY_AGENT || surface });
}

/**
 * Where a follow-up card came from: the gate or the person that found the defect the origin card
 * shipped. `review`/`qa`/`security` are the merge gates (agents/reviewer.md, qa.md, security.md),
 * `parity-compare` a parity measurement (`parity run`, `gate`, `heatmap`, the plan audit), `hunt`
 * the hunter, `human` the owner (a task or a card comment). `unknown`: a queue row that names its
 * origin but not who found the defect (queue sync writes it so; say who when you know).
 */
export const FOLLOWUP_SOURCES = [
  "review",
  "qa",
  "security",
  "parity-compare",
  "hunt",
  "human",
  "unknown",
] as const;
type FollowupSource = (typeof FOLLOWUP_SOURCES)[number];
const SOURCE_ALIASES: Record<string, FollowupSource> = {
  reviewer: "review",
  "code-review": "review",
  parity: "parity-compare",
  compare: "parity-compare",
  gate: "parity-compare",
  audit: "parity-compare",
  hunter: "hunt",
  owner: "human",
  user: "human",
};

/** A known source, or undefined. Case-insensitive, with the agent names as aliases. */
export function followupSource(v: unknown): FollowupSource | undefined {
  if (typeof v !== "string") return undefined;
  const k = v.trim().toLowerCase();
  return (FOLLOWUP_SOURCES as readonly string[]).includes(k)
    ? (k as FollowupSource)
    : SOURCE_ALIASES[k];
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * The two learning events have a contract (skills/parity-events/SKILL.md), so `parity event` checks
 * them instead of appending whatever it is given: a `card-followup` without `of` is the guess
 * `parity learn` exists to stop making. Other types pass through untouched.
 *  - `card-followup {card, of, foundBy, reason}`: `card` was opened because `of` shipped a defect.
 *  - `review-verdict {card, verdict: approve|changes, by, reasons[]}`.
 */
export function checkContractEvent(
  type: string,
  data: Record<string, unknown>,
): { data: Record<string, unknown> } | { error: string } {
  if (type === "card-followup") {
    const card = text(data.card);
    const of = text(data.of);
    if (!card || !of) return { error: "card-followup needs `card` and `of` (the origin card)" };
    if (card === of) return { error: "card-followup: `card` and `of` are the same card" };
    const foundBy = followupSource(data.foundBy);
    if (!foundBy)
      return { error: `card-followup: \`foundBy\` must be one of ${FOLLOWUP_SOURCES.join(", ")}` };
    return { data: { ...data, card, of, foundBy, reason: text(data.reason) ?? "" } };
  }
  if (type === "review-verdict") {
    const verdict = text(data.verdict);
    if (verdict !== "approve" && verdict !== "changes")
      return { error: "review-verdict: `verdict` must be approve or changes" };
    const by = text(data.by);
    if (!by) return { error: "review-verdict needs `by` (reviewer, qa, security, human…)" };
    const reasons = Array.isArray(data.reasons)
      ? data.reasons.filter((r): r is string => typeof r === "string" && !!r)
      : text(data.reasons)
        ? [text(data.reasons) as string]
        : [];
    return { data: { ...data, verdict, by, reasons } };
  }
  return { data };
}

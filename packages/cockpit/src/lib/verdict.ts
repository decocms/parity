/**
 * The three answers at the top of the Overview, as data: is it running, what blocks me, when does it
 * end. Pure on purpose (no React): the mapping is what the owner reads first, so it is what a test pins.
 */
import type { HubOverview, MilestonesReport, MilestoneView, ReportedScore } from "./hub.ts";
import { REASON_LABEL, estimateText, fmtDur } from "./time.ts";
import { RUN_TONE, S, type Tone } from "./strings.ts";

export interface Blocker {
  kind: "questions" | "budget" | "halt";
  /** Short noun phrase, joined into the headline ("5 perguntas e o orçamento"). */
  label: string;
}

export interface Verdict {
  run: { status: string; tone: Tone; label: string; since: string | null; sinceKind: "phase" | "event" | null; lastEventAt: string | null; phase?: string; round?: number; total?: number; reason: string | null };
  blockers: Blocker[];
  blockTitle: string;
  blockSub: string;
  eta: { kind: "loading" | "range" | "done" | "none"; text: string; qualifier: string; milestone?: string; batches?: string };
  score: { value: number; delta: number | null; runId?: string; declared?: boolean; reported?: ReportedScore } | null;
}

type Input = Pick<HubOverview, "runState" | "state" | "round" | "stepSince" | "scores"> & Partial<Pick<HubOverview, "scoreOfRecord">>;

const minutesSince = (iso: string | null | undefined, now: number) => (iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 60000)) : null);

/**
 * Spent = every round the budget allows has been consumed AND the run is not working. `round` is the
 * round number, not the rounds consumed: round 10 of 10 is the last round *running*, not a spent
 * budget, so the strip must not tell the owner a live run is blocked. Without `used` we cannot tell,
 * so it is not spent (the old fallback to `round` is exactly the false alarm).
 */
export function budgetSpent(state: Input["state"], runStatus?: string): boolean {
  const total = state?.budget?.fixRounds;
  const used = state?.budget?.used ?? 0;
  return typeof total === "number" && total > 0 && used >= total && runStatus !== "running";
}

export function buildVerdict(hub: Input, openQuestions: number, ms: MilestonesReport | null | undefined, now = Date.now()): Verdict {
  const rs = hub.runState;
  const halts = rs.halts ?? [];
  // How long it has been in this state: the open halt's own clock when there is one, else the age of the last event.
  const stepMin = rs.status === "running" ? minutesSince(hub.stepSince, now) : null;
  const min = halts[0]?.sinceMin ?? stepMin ?? rs.ageMin ?? minutesSince(rs.lastEventAt, now);
  // "Na fase há X" is only true when the phase's own clock gave X; the last event's age is a different claim.
  const sinceKind = min === null ? null : halts[0] || stepMin === null ? "event" : "phase";

  const blockers: Blocker[] = [];
  if (openQuestions > 0) blockers.push({ kind: "questions", label: S.verdict.questions(openQuestions) });
  if (budgetSpent(hub.state, rs.status)) blockers.push({ kind: "budget", label: S.verdict.budget });
  // A halt for "waiting on the owner" is the questions again, said by another source: not a second blocker.
  for (const h of halts) if (!(h.reason === "waiting-owner" && openQuestions > 0)) blockers.push({ kind: "halt", label: REASON_LABEL[h.reason as keyof typeof REASON_LABEL] ?? h.reason });

  const sub = blockers.some((b) => b.kind === "budget" || b.kind === "questions") ? (blockers.some((b) => b.kind === "budget") ? `${S.verdict.budgetSub} ${S.verdict.blockedSub}` : S.verdict.blockedSub) : halts[0]?.sentence ?? S.verdict.blockedSub;

  const active = ms?.milestones.find((m) => m.id === ms.active) ?? ms?.milestones[0];
  const scores = hub.scores.map((s) => s.score).filter((n): n is number => typeof n === "number");
  return {
    run: {
      status: rs.status,
      tone: RUN_TONE[rs.status] ?? "neutral",
      label: S.status[rs.status] ?? rs.status,
      since: min === null ? null : fmtDur(min * 60000),
      sinceKind,
      lastEventAt: rs.lastEventAt,
      phase: hub.state?.phase,
      round: hub.state?.round,
      total: hub.state?.budget?.fixRounds,
      reason: rs.reason,
    },
    blockers,
    blockTitle: blockers.length ? S.verdict.blockedBy(blockers.map((b) => b.label)) : S.verdict.nothingBlocks,
    blockSub: blockers.length ? sub : S.verdict.nothingBlocksSub,
    eta: etaOf(ms, active, blockers.length > 0),
    score: scoreOf(hub, scores),
  };
}

/**
 * The score of record when the server sends one (#816): the last `score` event can be a reference
 * comparison against the old site, so it never stands in, not even when the record is empty. No
 * delta then: the events are a different series. Only an older server falls back to the events.
 */
export function scoreOf(hub: Pick<Input, "scoreOfRecord">, scores: number[]): Verdict["score"] {
  const sr = hub.scoreOfRecord;
  if (sr) return sr.measured && sr.score !== null ? { value: sr.score, delta: null, runId: sr.runId, declared: sr.declared, ...(sr.reported ? { reported: sr.reported } : {}) } : null;
  const last = scores.at(-1);
  return last === undefined ? null : { value: last, delta: scores.length > 1 ? last - scores.at(-2)! : null };
}

/** `undefined` = still reading; `null` = the read failed (or this host has no such route): "no estimate", never "calculating" forever. */
function etaOf(ms: MilestonesReport | null | undefined, m: MilestoneView | undefined, blocked: boolean): Verdict["eta"] {
  if (ms === undefined) return { kind: "loading", text: "—", qualifier: S.verdict.etaLoading };
  if (ms === null) return { kind: "none", text: "—", qualifier: S.verdict.etaNone };
  if (!m) return { kind: "none", text: "—", qualifier: S.verdict.etaNone };
  const e = m.estimate;
  const qualifier = S.verdict.etaFor(m.name);
  if (e.status === "none") return { kind: "none", text: "—", qualifier: `${qualifier}: ${e.reason}`, milestone: m.name };
  if (e.status === "done") return { kind: "done", text: S.verdict.etaDone, qualifier: "", milestone: m.name };
  return {
    kind: "range",
    text: estimateText(e),
    qualifier: `${blocked ? S.verdict.etaAfterUnblock : S.verdict.etaRemaining} ${qualifier}`,
    milestone: m.name,
    batches: S.verdict.batches(e.batches, e.slots),
  };
}

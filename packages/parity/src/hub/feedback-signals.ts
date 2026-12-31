/**
 * The feedback signals of #606 that the hub can read off its own record, so no agent has to remember to
 * report them. Only what has an objective source on disk, all of it in `events.jsonl`: the page loop's steps
 * and agents, the gate verdicts, the parked questions and the delegated decisions. Each signal points at the
 * events it was read from and never quotes them: a step's output and a gate's reason carry the store's pages,
 * so a reason is compared by its `fingerprint`, never copied.
 *
 * Not taken, because nothing on disk says it: a fixer concluding a finding is not a defect (its result has no
 * such field, and `parity accept` is a person accepting a gap, not ruling the verdict wrong); a pair compared
 * as inconclusive although both sides answered (the step does not record what each side returned); a slow
 * command (no per-command budget exists — the worker's 30-minute kill already reads as a failure here); spend
 * without output and rework (no threshold, and no commit record in `.parity/`); a measurement that drifted
 * on an unchanged candidate (`measure` records no score and no commit).
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { judgedNothing } from "../agent-runtime/parity-result.mjs";
import { brief } from "../agent-runtime/redact.mjs";
import type { MigrationEvent } from "../events.ts";
import { type Trigger, fingerprint, readFeedback, recordFeedback } from "../feedback.ts";
import { isApproval } from "../questions.ts";
import { readEvents, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { WRITERS } from "./router.ts";

export interface Signal {
  /** What makes it the same signal on the next read: recorded once per cause, whoever reads it again. */
  cause: string;
  trigger: Trigger;
  reason: string;
  /** Where to look: event numbers (`events.jsonl` lines), step, card, commit, question, dispatch. */
  evidence: string;
}

export interface SignalInput {
  /** As `readEvents` returns them: `seq` set. */
  events: MigrationEvent[];
  /** `autonomy.confirmedAt`, when the contract is confirmed. */
  confirmedAt?: string;
  /** `autonomy.decisions === "delegated"`. */
  delegated: boolean;
}

/** The judging commands parity itself runs on a PR: what they say about the site is parity's verdict. */
const PARITY_JUDGES = new Set(["gate", "deterministic"]);
/**
 * The same delegated call this many times means a default policy is missing (#606 group 4 gives no number:
 * this one is ours — the router's own bound on a card is 2, and two alike can still be a coincidence).
 */
export const REPEATED_DECISIONS = 3;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const cardsOf = (e: MigrationEvent): string[] =>
  Array.isArray(e.cards)
    ? e.cards.map(String)
    : (str(e.card)
        ?.split("+")
        .map((c) => c.trim())
        .filter(Boolean) ?? []);
const at = (es: MigrationEvent[]) => es.map((e) => `#${e.seq}`).join(",");
const short = (sha: unknown) => str(sha)?.slice(0, 12);

interface Judged {
  start: MigrationEvent;
  stop: MigrationEvent;
  step: string;
  sha?: string;
  cards: string[];
  outcome: string;
}

/** Pure: what the record says about parity, one entry per cause. Nothing is read or written. */
export function feedbackSignals(input: SignalInput): Signal[] {
  const { events } = input;
  const out: Signal[] = [];
  const seq = (e: MigrationEvent) => Number(e.seq);

  // ---- the hub's own commands, paired start → stop --------------------------------------------------
  const stops = new Map(events.filter((e) => e.type === "step-stop").map((e) => [e.id, e]));
  const ran: Judged[] = events.flatMap((start) => {
    const stop = start.type === "step-start" ? stops.get(start.id) : undefined;
    if (!stop) return [];
    const r = { start, stop, step: String(start.step), cards: cardsOf(start) };
    return [{ ...r, sha: str(start.sha), outcome: String(stop.outcome) }];
  });
  // `sha` is written only when the command itself ran on a known head: a deploy that failed before it is not its verdict.
  const judged = ran.filter((r) => PARITY_JUDGES.has(r.step) && r.sha);
  const writes = events.filter(
    (e) => e.type === "agent-start" && WRITERS.has(String(e.agent).replace(/^parity:/, "")),
  );
  const wroteBetween = (card: string, a: MigrationEvent, b: MigrationEvent) =>
    writes.some((w) => seq(w) > seq(a) && seq(w) < seq(b) && cardsOf(w).includes(card));

  // ---- one gate refused every attempt at a card for the same reason --------------------------------
  // How the first paid run showed the gate was wrong, not the fixer: each rework answered the gate, and
  // the gate said the same thing again.
  const cards = [...new Set(judged.flatMap((r) => r.cards))].sort();
  for (const step of PARITY_JUDGES)
    for (const card of cards) {
      const verdicts = judged.filter(
        (r) => r.step === step && r.cards.includes(card) && /^(ok|changes)$/.test(r.outcome),
      );
      if (verdicts.length < 2 || verdicts.some((r) => r.outcome !== "changes")) continue;
      const why = new Set(verdicts.map((r) => fingerprint(step, str(r.stop.reason) ?? "")));
      // Each a new attempt: a writer ran in between and the head moved. The same commit judged twice is not a rework.
      const attempts =
        new Set(verdicts.map((r) => r.sha)).size === verdicts.length &&
        verdicts.every(
          (r, i) => i === 0 || wroteBetween(card, (verdicts[i - 1] as Judged).stop, r.start),
        );
      if (why.size !== 1 || !attempts) continue;
      out.push({
        cause: `same-refusal|${step}|${card}|${[...why][0]}`,
        trigger: "false-positive",
        reason: `${step} refused every attempt at a card for the same reason (${verdicts.length} attempts, each a new commit): suspect the ${step}, not the fix`,
        evidence: `card ${card}; ${step} step-stop events ${at(verdicts.map((r) => r.stop))}; commits ${verdicts.map((r) => short(r.sha)).join(",")}`,
      });
    }

  // ---- the same command on the same commit, two verdicts --------------------------------------------
  const same = new Map<string, Judged[]>();
  for (const r of judged.filter((x) => /^(ok|changes)$/.test(x.outcome))) {
    const k = `${r.step}|${r.sha}|${[...r.cards].sort().join("+")}`;
    same.set(k, [...(same.get(k) ?? []), r]);
  }
  for (const [k, rs] of same) {
    if (new Set(rs.map((r) => r.outcome)).size < 2) continue;
    const r = rs[0] as Judged;
    out.push({
      cause: `nondeterminism|${k}`,
      trigger: "nondeterminism",
      reason: `${r.step} gave both a pass and a refusal on one unchanged commit`,
      evidence: `cards ${r.cards.join("+")}; commit ${short(r.sha)}; ${r.step} step-stop events ${rs.map((x) => `#${x.stop.seq}=${x.outcome}`).join(",")}`,
    });
  }

  // ---- a parity command of the hub that errored or ended without a result ---------------------------
  for (const r of ran.filter((x) => x.start.command === "parity" && x.outcome === "failed"))
    out.push({
      cause: `broken|${r.start.id}`,
      trigger: "broken-command",
      reason: `the hub's ${r.step} step (a parity command) failed or ended without a result`,
      evidence: `step ${r.step}, run ${r.start.id}; step-start #${r.start.seq}, step-stop #${r.stop.seq}${r.sha ? `; commit ${short(r.sha)}` : ""}`,
    });

  // ---- qa or reviewer refused what parity's own judges passed ---------------------------------------
  for (const v of events.filter(
    (e) =>
      e.type === "review-verdict" &&
      /^(qa|reviewer)$/.test(String(e.by)) &&
      e.verdict === "changes" &&
      !judgedNothing(e),
  ))
    for (const card of cardsOf(v)) {
      // The attempt it judged: the judges since that card's last write before the verdict.
      const lastWrite = writes.filter((w) => seq(w) < seq(v) && cardsOf(w).includes(card)).at(-1);
      const since = judged.filter(
        (r) =>
          r.cards.includes(card) &&
          seq(r.stop) < seq(v) &&
          (!lastWrite || seq(r.start) > seq(lastWrite)),
      );
      if (!since.length || since.some((r) => r.outcome !== "ok")) continue;
      out.push({
        cause: `missed|${v.seq}|${card}`,
        trigger: "missed-defect",
        reason: `${v.by} refused a change that ${[...new Set(since.map((r) => r.step))].join(" and ")} passed`,
        evidence: `card ${card}; review-verdict #${v.seq} (dispatch ${v.id}); passed by step-stop ${at(since.map((r) => r.stop))}; commit ${short(since.at(-1)?.sha)}`,
      });
    }

  // ---- an agent declared the probe it lacked ---------------------------------------------------------
  for (const e of events.filter((x) => x.type === "agent-stop" && str(x.probeGap)?.trim()))
    out.push({
      cause: `probe-gap|${e.id}|${e.seq}`,
      trigger: "missing-command",
      // The agent's own words about parity, cut short; filing scrubs hosts, urls, paths and ids from them.
      reason: `${String(e.agent).replace(/^parity:/, "")} declared a probe gap: ${brief(String(e.probeGap), 200)}`,
      evidence: `agent-stop #${e.seq} (dispatch ${e.id})${e.card ? `; card ${e.card}` : ""}`,
    });

  // ---- the run waited for a person on what the contract had delegated -------------------------------
  // From `question-parked`, not the questions file: there an answer's time replaces the asking time.
  const confirmed = input.confirmedAt ? Date.parse(input.confirmedAt) : Number.NaN;
  if (input.delegated && Number.isFinite(confirmed))
    for (const e of events.filter(
      (x) =>
        x.type === "question-parked" &&
        x.kind === "judgement" &&
        !isApproval(String(x.id)) &&
        // A client's note is the owner's to judge even under a delegation (client-notes.ts): no wait to blame.
        x.phase !== "client-notes" &&
        Date.parse(x.ts) >= confirmed,
    ))
      out.push({
        cause: `waited|${e.id}`,
        trigger: "waited-for-human",
        reason: `a judgement call was parked for a person although the contract delegated judgement calls (phase ${str(e.phase) ?? "?"})`,
        evidence: `question ${e.id}; question-parked #${e.seq}`,
      });

  // ---- the same delegated decision, again and again -------------------------------------------------
  const decided = new Map<string, MigrationEvent[]>();
  for (const e of events.filter((x) => x.type === "decision" && x.delegated === true)) {
    // By what was decided and why, both flattened: one decision on many components is one missing policy.
    const k = fingerprint(
      "decision",
      `${str(e.decision) ?? str(e.text) ?? ""}\n${str(e.why) ?? ""}`,
    );
    decided.set(k, [...(decided.get(k) ?? []), e]);
  }
  for (const [k, es] of decided) {
    if (es.length < REPEATED_DECISIONS) continue;
    out.push({
      cause: `repeated|${k}`,
      trigger: "repeated-decision",
      // Not what was decided: a content mapping's decision starts with a field name of the store.
      reason: `the same delegated decision was taken ${REPEATED_DECISIONS}+ times in one run: a default policy is missing`,
      evidence: `decision events ${at(es.slice(0, 10))}${es.length > 10 ? ` (+${es.length - 10})` : ""}`,
    });
  }
  return out;
}

/** The marker in a record's evidence that says which cause it was: what a second read checks. */
const marker = (cause: string) =>
  `hub-signal:${createHash("sha256").update(cause).digest("hex").slice(0, 12)}`;

/**
 * Read what the hub recorded, record the signals not recorded yet through `parity feedback record`'s code,
 * and return how many were new. Local and offline: nothing is filed (`parity feedback file` stays an
 * explicit act). Never throws: the loop that calls it must not fail or wait because of it.
 */
export function recordFeedbackSignals(dir: string): number {
  try {
    // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
    const state = readJson<Record<string, any>>(join(dir, "migration.json")) ?? {};
    const signals = feedbackSignals({
      events: readEvents(dir),
      confirmedAt: str(state.autonomy?.confirmedAt),
      delegated: state.autonomy?.decisions === "delegated",
    });
    if (!signals.length) return 0;
    // Under the directory's lock: two page loops ending together would otherwise both see a cause as new.
    return withWriteLock(dir, () => {
      const seen = readFeedback(dir).map((f) => f.evidence);
      let n = 0;
      for (const s of signals) {
        const m = marker(s.cause);
        if (seen.some((e) => e.startsWith(m))) continue;
        const r = recordFeedback(dir, {
          trigger: s.trigger,
          agent: "hub",
          reason: s.reason,
          evidence: brief(`${m} ${s.evidence}`, 600),
        });
        if (r.ok) n++;
      }
      return n;
    });
  } catch (e) {
    console.error(`[feedback] signals not recorded: ${(e as Error).message}`);
    return 0;
  }
}

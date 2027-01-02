/**
 * The rest of a round's verification (#965 f): the hunt and the round summary, after the measured part
 * (`round-verify.ts`). It replaces "Source: hunt" and "Closing the round" of `phases/parity.md`.
 *
 *   - The hunter runs once per round, with a deadline (`autonomy.contract.huntMinutes`, default 30; 0 = off,
 *     and the record says so). Killed after it started, it is never dispatched again for that round: what
 *     it wrote is filed, and nothing written is `inconclusive`, never "no findings".
 *   - Its answer is checked in code, and its drafts go through the triager's path (`parity qa file`, then the
 *     queue behind the same proof gate). A draft on no plan page is said, not filed as a card nobody takes.
 *   - The round summary is one `round-summary` event per round, with the fields the hub's screens read,
 *     written from the records, without a model. A field nobody measured is left out, never a zero.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { agentIssues } from "../commands/sweep.ts";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { normPath } from "../migrate/coverage.ts";
import { gapsText } from "../migrate/milestones.ts";
import { loadPlan } from "../migrate/plan.ts";
import { readEvents, readJson } from "./data.ts";
import {
  type DispatchDeps,
  type DispatchInput,
  type DispatchResult,
  dispatch,
} from "./dispatch.ts";
import { type Json, addCards } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";
import {
  type VerifyDeps,
  type VerifyOptions,
  type VerifyRecord,
  lastVerification,
  nextAfterVerification,
  runVerification,
} from "./round-verify.ts";

/** PROVISIONAL, as `AGENT_LIMITS`: the deadline is the hunt's real bound, these stop a runaway. */
const HUNTER_LIMITS = { maxTurns: 150, maxBudgetUsd: 5 };
/** After the deadline, the time the hunter has to write what it has before it is stopped. */
const GRACE_MS = 5 * 60_000;

export interface HuntRecord {
  key: string;
  round: number;
  /** `ran`: it judged (findings, clean or partial). `off`: huntMinutes is 0. */
  status: "ran" | "off" | "inconclusive" | "failed";
  reason?: string;
  verdict?: "findings" | "clean" | "partial" | "inconclusive";
  tested?: number;
  found?: number;
  cards: string[];
  cardPages: string[];
  unfiled: Array<{ what: string; reason: string }>;
  dispatch?: string;
  /**
   * Set only on what `runHunt` returns without a `hunt-end`: why the hunt has not ended (stopped before it
   * started, or findings `parity qa file` could not file). The next call takes it up; never on record.
   */
  pending?: string;
}

const Answer = z.object({
  verdict: z.enum(["findings", "clean", "partial", "inconclusive"]),
  tested: z.number().int().min(0),
  issues_path: z.string().min(1).nullable().optional(),
  deferred: z.number().int().min(0).optional(),
});

type Ev = { type: string; [k: string]: unknown };
const strip = ({ ts: _t, type: _y, seq: _s, ...rest }: Ev) => rest;

/** The last hunt's end, for the run router. */
export function lastHunt(events: Ev[], key?: string): HuntRecord | null {
  const e = events.filter((x) => x.type === "hunt-end" && (!key || x.key === key)).at(-1);
  return e ? (strip(e) as unknown as HuntRecord) : null;
}

export interface HuntOptions {
  dir: string;
  credential?: DispatchInput["credential"];
  tools?: DispatchInput["tools"];
  approvals?: DispatchInput["approvals"];
  signal?: AbortSignal;
}
export interface HuntDeps extends DispatchDeps, VerifyDeps {
  dispatch?: (input: DispatchInput, deps: DispatchDeps) => Promise<DispatchResult>;
  now?: () => number;
}

/** The hunt of the round the last verification measured. Never dispatched twice for one round. */
export async function runHunt(o: HuntOptions, deps: HuntDeps): Promise<HuntRecord> {
  const dir = resolve(o.dir);
  const events = readEvents(dir) as Ev[];
  const v = lastVerification(events);
  const round = v?.round ?? 0;
  const key = `r${round}`;
  const ended = lastHunt(events, key);
  if (ended) return ended;
  // Findings a filing could not take: filed again from the hunter's file, with what it answered.
  const unfiledBefore = events.filter((e) => e.type === "hunt-unfiled" && e.key === key).at(-1);
  const rec: HuntRecord = {
    key,
    round,
    status: "inconclusive",
    cards: [],
    cardPages: [],
    unfiled: [],
  };
  const end = (over: Partial<HuntRecord>): HuntRecord => {
    Object.assign(rec, over);
    emitEvent(dir, "hunt-end", { ...rec });
    // What the screens count: a hunt that could not judge emits no `found`.
    if (rec.status === "ran")
      emitEvent(dir, "source-run", { round, source: "hunt", found: rec.found ?? 0 });
    return rec;
  };

  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const plan = loadPlan(dir);
  const minutes = Number(state.autonomy?.contract?.huntMinutes ?? 30);
  if (minutes === 0) return end({ status: "off", reason: "autonomy.contract.huntMinutes is 0" });
  if (!v || v.status === "inconclusive" || !v.runId)
    return end({
      reason:
        "the round's measurement has not ended with a reading, so there is nothing to hunt against",
    });
  const prod: string | undefined = state.source?.prodUrl ?? plan?.url;
  const cand = candidateOf(state);
  if (!plan || !prod || !cand)
    return end({ reason: "no plan, production or candidate URL is recorded" });
  const issuesPath = join(dir, "qa", `hunt-round-${round}.json`);

  // Started before and never ended: the process died with the hunter. Its work is filed, it is not run again.
  const started = events.some((e) => e.type === "hunt-start" && e.key === key);
  let answer: z.infer<typeof Answer> | null = null;
  const kept = unfiledBefore && Answer.safeParse(unfiledBefore.answer);
  if (kept?.success) answer = kept.data;
  if (typeof unfiledBefore?.dispatch === "string") rec.dispatch = unfiledBefore.dispatch;
  if (!started) {
    // Stopped before it began (between the measurement and here): no record, so the resume hunts. A
    // `hunt-start` now would hand the hunter a dead signal and end the round's only hunt as `inconclusive`.
    if (o.signal?.aborted)
      return { ...rec, pending: "the run was stopped before the hunter was dispatched" };
    const now = deps.now ?? Date.now;
    const deadline = new Date(now() + minutes * 60_000).toISOString();
    emitEvent(dir, "hunt-start", { key, round, deadline });
    const timeout = AbortSignal.timeout(minutes * 60_000 + GRACE_MS);
    const prompt = [
      `task: hunt round=${round}`,
      "",
      skillPart("dispatch", "hunt", {
        ...{
          targetDir: dirname(dir),
          prodUrl: prod,
          candUrl: cand,
          round,
          budget: minutes,
          deadline,
        },
        ...{ auditPath: v.audit?.file ?? "none", issuesPath },
        ...{
          runId: v.runId,
          repo: state.target?.repo ?? "none",
          routesFile: join(dir, "routes.json"),
        },
      }),
    ].join("\n");
    let res: DispatchResult;
    try {
      res = await (deps.dispatch ?? dispatch)(
        {
          ...{
            dir,
            agent: "hunter",
            prompt,
            cwd: state.target?.dir ?? dirname(dir),
            ...HUNTER_LIMITS,
          },
          task: { phase: "parity", round },
          ...{ credential: o.credential, tools: o.tools, approvals: o.approvals },
          signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
        },
        { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
      );
    } catch (e) {
      return end({
        status: "failed",
        reason: `hunter could not be dispatched: ${(e as Error).message}`,
      });
    }
    rec.dispatch = res.dispatchId;
    const line = String(res.text ?? "")
      .split("\n")
      .reverse()
      .find((l) => /PARITY_RESULT:\s*\{/.test(l));
    const parsed = line ? Answer.safeParse(json(line.replace(/^.*?PARITY_RESULT:\s*/, ""))) : null;
    if (parsed?.success) answer = parsed.data;
    else if (res.status === "done")
      return end({
        reason: `hunter ended with ${line ? "an answer that is not its result's shape" : "no PARITY_RESULT line"}`,
      });
    // Stopped at its deadline, or by the usage limit: what it wrote is a partial hunt, never a clean one.
    else if (!existsSync(issuesPath))
      return end({
        reason: `hunter ${res.status}: ${res.reason ?? "no reason given"}, and wrote nothing`,
      });
  } else if (!existsSync(issuesPath))
    return end({
      reason:
        "the hunt was interrupted before it wrote its findings; it is not run twice in a round",
    });

  // ---- what it says, against what it wrote ----------------------------------------------------------
  const verdict = answer?.verdict ?? "partial";
  if (verdict === "inconclusive")
    return end({ verdict, reason: "the hunter could not judge (its result says inconclusive)" });
  if (verdict === "clean" && !answer?.tested)
    return end({ verdict, reason: "the hunter says clean having tested nothing" });
  // Relative to the target's root, as `agents/hunter.md` writes it.
  const at = answer?.issues_path ? resolve(dirname(dir), answer.issues_path) : issuesPath;
  if (at !== issuesPath)
    return end({
      verdict,
      reason: `the hunter wrote its findings to ${answer?.issues_path}, not ${issuesPath}`,
    });
  let issues: ReturnType<typeof agentIssues.parse> = [];
  if (existsSync(issuesPath)) {
    const raw = json(readFileSync(issuesPath, "utf8"));
    const r = agentIssues.safeParse(Array.isArray(raw) ? raw : raw?.issues);
    if (!r.success)
      return end({
        verdict,
        reason: `${issuesPath} is not a list of findings: ${r.error.issues[0]?.message}`,
      });
    issues = r.data;
  }
  if (verdict === "findings" && !issues.length)
    return end({ verdict, reason: "the hunter says it found something and wrote no finding" });

  const onPlan = (p?: string) =>
    p && plan.pages.find((x) => normPath(x.path) === normPath(p))?.path;
  const placed = issues.flatMap((i) => {
    const page = onPlan(i.page);
    if (!page) rec.unfiled.push({ what: i.id, reason: `on no plan page (${i.page ?? "no page"})` });
    return page ? [{ ...i, page }] : [];
  });
  rec.verdict = verdict;
  rec.tested = answer?.tested;
  rec.found = issues.length;
  if (placed.length) {
    // Next to the hunter's file, so the evidence paths it wrote relative to it still resolve.
    const file = issuesPath.replace(/\.json$/, ".cards.json");
    writeFileSync(file, JSON.stringify({ issues: placed }));
    const r = await deps.parity(
      [
        ...["qa", "file", "--issues", file, "--url", cand, "--min-severity", "low", "--yes"],
        ...["--dir", dir, "--round", String(round), "--source", "hunt", "--json"],
        ...(typeof state.target?.repo === "string" ? ["--repo", state.target.repo] : []),
      ],
      o.signal ?? new AbortController().signal,
    );
    // Not an end: a final record here would drop findings the hunter paid for, and the round would advance
    // without them. Said, and filed again from the same file on the next call; the hunter is not run again.
    if (r.exit !== 0 || !json(r.out.slice(r.out.indexOf("{")))) {
      const reason = `parity qa file did not file the hunt's ${placed.length} finding(s) (exit ${r.exit})`;
      emitEvent(dir, "hunt-unfiled", { key, round, reason, answer, dispatch: rec.dispatch });
      return { ...rec, status: "failed", reason, pending: reason };
    }
    const pageOf = (id: string) =>
      placed.find((i) => id === i.id || id.startsWith(`${i.id}@r`))?.page ?? "";
    rec.cards = addCards(dir, file, placed[0]?.page ?? "", round, "hunt");
    rec.cardPages = [...new Set(rec.cards.map(pageOf))];
  }
  return end({
    status: "ran",
    ...(verdict === "partial"
      ? { reason: "the deadline or the budget stopped it with scope left" }
      : {}),
  });
}

/** One `round-summary` per round, from the records; the fields `roundSummaries` (`data.ts`) reads. */
export function writeRoundSummary(dir: string, v: VerifyRecord, hunt: HuntRecord | null): boolean {
  const events = readEvents(dir) as Ev[];
  if (events.some((e) => e.type === "round-summary" && e.round === v.round)) return false;
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const prev = events
    .filter((e) => e.type === "round-summary" && typeof e.score === "number")
    .at(-1);
  const measured = events.find(
    (e) => e.type === "source-run" && e.source === "measure" && e.runId === v.runId,
  );
  const ran = hunt?.status === "ran";
  const next = nextAfterVerification(v, hunt);
  const deferred = [
    ...v.unmeasured.map((u) => ({ item: u.what, reason: `not measured: ${u.reason}` })),
    ...v.excluded.map((x) => ({
      item: `flow ${x.flow}`,
      reason: `capability ${x.capability} is off: ${x.reason}`,
    })),
    ...[...v.unfiled, ...(hunt?.unfiled ?? [])].map((u) => ({ item: u.what, reason: u.reason })),
    ...(hunt && !ran ? [{ item: "hunt", reason: `${hunt.status}: ${hunt.reason ?? ""}` }] : []),
  ];
  const cards = v.cards.length + (hunt?.cards.length ?? 0);
  const text = [
    `Round ${v.round} verified ${v.milestone ? `milestone ${v.milestone}` : "the site"} (${v.pages.length} pages): ${v.status}.`,
    typeof v.score === "number" ? `The closing run ${v.runId} scores ${v.score}.` : "",
    v.fell.length
      ? `Below target: ${v.fell.map((f) => (f.below?.length ? `${f.page} (${gapsText(f.below)})` : `${f.page} ${f.score}/${f.target}`)).join(", ")}.`
      : "",
    v.failing.length ? `Failing: ${v.failing.join(", ")}.` : "",
    cards ? `${cards} card(s) filed for the next round.` : "",
    ran
      ? `The hunt tested ${hunt?.tested ?? "?"} and found ${hunt?.found}.`
      : hunt
        ? `The hunt did not judge: ${hunt.reason}.`
        : "",
  ].filter(Boolean);
  emitEvent(dir, "round-summary", {
    round: v.round,
    ...(typeof v.score === "number" ? { score: v.score, runId: v.runId } : {}),
    ...(typeof v.score === "number" && typeof prev?.score === "number"
      ? { scoreDelta: v.score - prev.score }
      : {}),
    ...(typeof state.golden?.recordedAt === "string" ? { golden: state.golden.recordedAt } : {}),
    cardsOpened: cards,
    ...(ran
      ? { hunt: { tested: hunt?.tested, found: hunt?.found, filed: hunt?.cards.length } }
      : {}),
    ...(v.audit
      ? {
          audit: {
            identical: v.audit.identical,
            differs: v.audit.differs,
            inconclusive: v.audit.inconclusive,
            located: v.audit.located,
          },
        }
      : {}),
    sources: [
      {
        id: "measure",
        ran: !!measured,
        ...(typeof measured?.found === "number" ? { found: measured.found } : {}),
      },
      { id: "hunt", ran, ...(ran ? { found: hunt?.found } : {}) },
      { id: "performance", ran: !!v.perf, ...(v.perf ? { found: v.perf.findings } : {}) },
      ...["benchmark", "qa-sweep", "drift"].map((id) => ({ id, ran: false })),
    ],
    ...(v.perf ? { perf: { regressions: v.perf.findings, optimization: "not-yet" } } : {}),
    deferred,
    next: [next.reason],
    text: text.join(" "),
    by: "hub",
  });
  return true;
}

/**
 * The whole verification of a round: the measured part, then the hunt and the summary. The run router calls
 * it when the active milestone's pages are closed, and reads `nextAfterVerification(lastVerification,
 * lastHunt)` for what comes next.
 */
export async function verifyRound(o: VerifyOptions & HuntOptions, deps: HuntDeps) {
  const v = await runVerification(o, deps);
  if (v.status === "inconclusive")
    return { verification: v, hunt: null, next: nextAfterVerification(v) };
  const hunt = await runHunt(o, deps);
  // A hunt that has not ended has no summary yet: written once, it would count the round without its cards.
  if (!hunt.pending) writeRoundSummary(resolve(o.dir), v, hunt);
  return { verification: v, hunt, next: nextAfterVerification(v, hunt) };
}

function json(s: string): Json | null {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

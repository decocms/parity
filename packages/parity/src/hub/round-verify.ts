/**
 * The verification at the end of a round (#965 f), as steps the run loop calls. It replaces the measured part
 * of `skills/migration-orchestrator/phases/parity.md` ("Running the verification") that an LLM ran in a chat:
 * the closing measurement with flows, the plan audit, the milestone's readiness and the perf regression.
 *
 * What holds:
 *   - Code decides, from files a command left on disk; no model is asked anything here.
 *   - One record per round and scope (`verify-step` per step, one `verify-end`). Killed at any point it goes
 *     on from that record: a step that ended with a reading is not run again, and an ended verification is
 *     returned as it was. The caller moves the round on to verify again.
 *   - An empty or partial reading is `inconclusive` with what was not measured, never `passed`. A flow a
 *     capability turned off is `excluded` with its reason: not run, and not counted as a pass either.
 *   - Findings become cards through the triager's own path (`parity qa file` and `addCards`, behind the same
 *     proof gate), so an open card is never added twice.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { type GroupGap, PAGE_GROUPS, belowTarget, targetScoreOf } from "../migrate/milestones.ts";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { capabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { Issue } from "../types/schema.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import type { Json } from "./page-loop-record.ts";
import { addCards } from "./page-loop-record.ts";
import { candidateOf, goldenDir } from "./page-loop-steps.ts";
import type { PageLoopDeps } from "./page-loop.ts";
import { readiness } from "./readiness.ts";
import { targetOf } from "./router-input.ts";

/**
 * The closing run's flows (`phases/parity.md`, "Source: measurement"): the listing, the product page and the
 * header search pressed in a browser, and the purchase journey the golden is recorded with. `--flows none`
 * would let a filter that does nothing pass every round.
 */
export const CLOSING_FLOWS = ["purchase-journey", "plp", "pdp", "search"] as const;
/**
 * Readiness items a round is judged on: what its pages and flows decide (`--milestone` scopes these). The rest
 * (qa-sweep, drift, the site index, parked questions...) are go-live's, and unknown on every round before it.
 */
const ROUND_ITEMS = new Set([
  "cards",
  "login",
  "checkout",
  "purchase-journey",
  "components",
  "coverage",
]);
/** `phases/parity.md`, "Source: perf regression": the checks that read cand worse than prod (vitals per viewport). */
const PERF = /^(web-vitals-.+|cache-coverage|network-summary-delta)$/;
const isPerf = (name: unknown) => typeof name === "string" && PERF.test(name);
/** Did this run judge any of them? One that did not says nothing about perf, not "no regressions". */
const judgedPerf = (r: Json | null): boolean =>
  (Array.isArray(r?.checks) ? r.checks : []).some(
    (c: Json) => isPerf(c?.name) && c.status !== "inconclusive" && c.status !== "skipped",
  ) ||
  (Array.isArray(r?.issues) ? r.issues : []).some((i: Json) => isPerf(i?.check) && !i.inconclusive);

export type VerifyStatus = "passed" | "failed" | "inconclusive";
type StepName = "measure" | "audit" | "readiness" | "file";
type Said = { what: string; reason: string };

export interface VerifyRecord {
  status: VerifyStatus;
  key: string;
  round: number;
  /** The milestone verified, or null for every page of the plan. */
  milestone: string | null;
  pages: string[];
  /** The closing run, declared as the round's measurement. */
  runId?: string;
  score?: number | null;
  /** Pages of the scope below their target in the closing run: the run router sends them back to their loop. */
  fell: Array<{ page: string; score: number; target: number; below?: GroupGap[] }>;
  /**
   * Links that fail because the page they lead to is `pending` in the plan, by name. Of a milestone: to pages outside
   * it, which a later round builds, so they fail nothing here. With no milestone every page should be built, so they
   * count in the scores and fail the round (`waiting-links` in `failing`).
   */
  waiting?: Array<{ page: string; waitsFor: string }>;
  /** Readiness items of the scope that fail. */
  failing: string[];
  /** Cards this verification added to the queue, and the pages they are on. */
  cards: string[];
  cardPages: string[];
  /** Findings that could not be filed, each with why: said, never dropped. */
  unfiled: Said[];
  /** What was not measured. Not empty = `inconclusive`, unless something failed. */
  unmeasured: Said[];
  /** Flows left out because a capability is off: not run, not passed. */
  excluded: Array<{ flow: string; capability: string; reason: string }>;
  /** `file`: the audit's output, the hunter's `audit_path`. */
  audit?: {
    file: string;
    identical: number;
    differs: number;
    inconclusive: number;
    located: number;
  } | null;
  perf?: { against: string | null; findings: number; new: number };
  budget: { fixRounds: number | null; left: boolean | null };
}

export interface VerifyOptions {
  /** The migration's `.parity/`. */
  dir: string;
  /** Default: `state.activeMilestone`; null or none recorded = every page of the plan. */
  milestone?: string | null;
  output?: string;
  signal?: AbortSignal;
}
export interface VerifyDeps {
  /** `parity <args>`: `parityProcess(dir)` in the hub, a script in tests. */
  parity: PageLoopDeps["parity"];
  /** The real reader unless a test hands one in. */
  readiness?: typeof readiness;
}

type Ev = { type: string; [k: string]: unknown };

/** One verification per round and scope: the run loop finds a round's by it, and so never an older round's. */
export const verifyKey = (round: number, milestone: string | null) =>
  `r${round}:${milestone ?? "site"}`;

/** The last verification's end, for the run router: what is on record, never a guess. */
export function lastVerification(events: Ev[], key?: string): VerifyRecord | null {
  const e = events.filter((x) => x.type === "verify-end" && (!key || x.key === key)).at(-1);
  if (!e) return null;
  const { ts: _ts, type: _type, seq: _seq, ...rec } = e;
  return rec as unknown as VerifyRecord;
}

/**
 * What the run does after a verification (the exit test of `phases/parity.md`), for the run router. Pure.
 * `round`: the pages that fell or got cards go back to their loop, in the next round. `ask`: a person decides.
 */
export function nextAfterVerification(
  measured: VerifyRecord,
  /** The round's hunt (`round-hunt.ts`): its cards send their pages back too. */
  hunt?: { cards: string[]; cardPages: string[]; pending?: string } | null,
):
  | { do: "advance"; reason: string }
  | { do: "round"; round: number; pages: string[]; reason: string }
  | { do: "ask"; reason: string } {
  // Not ended (stopped before it started, or its findings not filed yet): the round is not done either.
  if (hunt?.pending)
    return { do: "ask", reason: `round ${measured.round}'s hunt has not ended: ${hunt.pending}` };
  const v = hunt?.cards.length
    ? {
        ...measured,
        status: measured.status === "inconclusive" ? measured.status : ("failed" as const),
        cards: [...measured.cards, ...hunt.cards],
        cardPages: [...measured.cardPages, ...hunt.cardPages],
      }
    : measured;
  if (v.status === "passed")
    return { do: "advance", reason: `round ${v.round} verified ${v.milestone ?? "the site"}` };
  if (v.status === "inconclusive")
    return {
      do: "ask",
      reason: `the verification of round ${v.round} measured nothing it can stand on: ${v.unmeasured.map((u) => `${u.what} (${u.reason})`).join("; ")}`,
    };
  const pages = [...new Set([...v.fell.map((f) => f.page), ...v.cardPages])].sort();
  const what = `${v.fell.length} page(s) below target, ${v.cards.length} card(s), failing: ${v.failing.join(", ") || "none"}${v.failing.includes("waiting-links") ? `, links to pages never built: ${[...new Set(v.waiting?.map((w) => w.waitsFor))].join(", ")}` : ""}${v.unmeasured.length ? `, not measured: ${v.unmeasured.map((u) => u.what).join(", ")}` : ""}`;
  // The budget is the owner's: spent, the run does not loop again on its own (delegated or not).
  if (v.budget.left === false)
    return {
      do: "ask",
      reason: `round ${v.round} failed (${what}) and the fix-round budget (${v.budget.fixRounds}) is spent`,
    };
  // Something fails that no page loop can work on: another round would end the same.
  if (!pages.length)
    return {
      do: "ask",
      reason: `round ${v.round} failed (${what}) with no page or card to work on`,
    };
  return { do: "round", round: v.round + 1, pages, reason: `round ${v.round} failed: ${what}` };
}

/**
 * Whether another round can change anything. The rounds are each page's (`router.ts`), so a page sent back with none
 * left would stop at once and the site be verified again as it was; and the rounds a verification starts are held to
 * the same number.
 */
function roundsLeft(events: Ev[], v: VerifyRecord, fixRounds: number): boolean {
  const failed = new Set(
    events.flatMap((e) =>
      e.type === "verify-end" && e.status === "failed" && e.milestone === v.milestone
        ? [e.key]
        : [],
    ),
  );
  // The first one judges the pages as they were made: it is what sends them back, and spends no round.
  if (failed.add(v.key).size > fixRounds) return false;
  const ok = new Set(
    events.flatMap((e) => (e.type === "step-stop" && e.outcome === "ok" ? [e.id] : [])),
  );
  const spent = (page: string) =>
    new Set(
      events.flatMap((e) =>
        e.type === "step-start" &&
        e.step === "file-findings" &&
        ok.has(e.id) &&
        normPath(String(e.page)) === normPath(page)
          ? [e.round]
          : [],
      ),
    ).size;
  const back = [...v.fell.map((f) => f.page), ...v.cardPages];
  return !back.length || back.some((p) => spent(p) < fixRounds);
}

/** The record under the budget as it is now: one the owner raised since may have a round left where it had none. */
export function withBudget(events: Ev[], v: VerifyRecord, fixRounds: number): VerifyRecord {
  return v.budget?.left === false && fixRounds > (v.budget.fixRounds ?? 0)
    ? { ...v, budget: { fixRounds, left: roundsLeft(events, v, fixRounds) } }
    : v;
}

/** The measured part of a round's verification. A failure to measure is its record, never a pass. */
export async function runVerification(o: VerifyOptions, deps: VerifyDeps): Promise<VerifyRecord> {
  const dir = resolve(o.dir);
  const output = o.output ?? defaultOutput(dir);
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const round = Number(state.round) || 0;
  const milestone = o.milestone !== undefined ? o.milestone : (state.activeMilestone ?? null);
  const key = verifyKey(round, milestone);
  // Passed or failed is final for the round; an inconclusive one is tried again, its readings kept.
  const ended = lastVerification(readEvents(dir) as Ev[], key);
  if (ended && ended.status !== "inconclusive") return ended;

  const fixRounds = typeof state.budget?.fixRounds === "number" ? state.budget.fixRounds : null;
  const rec: VerifyRecord = {
    ...{ status: "inconclusive", key, round, milestone, pages: [] as string[] },
    ...{
      fell: [],
      failing: [],
      cards: [],
      cardPages: [],
      unfiled: [],
      unmeasured: [],
      excluded: [],
    },
    budget: { fixRounds, left: null },
  };
  let found = 0;
  /** The round's closing run, once: readiness and every screen read the score from it. */
  const isDeclared = () =>
    readEvents(dir).some(
      (e) => e.type === "source-run" && e.source === "measure" && e.runId === rec.runId,
    );
  const declare = () => {
    if (!isDeclared())
      emitEvent(dir, "source-run", { round, source: "measure", runId: rec.runId, found });
  };
  const end = (): VerifyRecord => {
    const failed = rec.fell.length || rec.failing.length || rec.cards.length;
    rec.status = failed ? "failed" : rec.unmeasured.length ? "inconclusive" : "passed";
    if (fixRounds !== null) rec.budget.left = roundsLeft(readEvents(dir) as Ev[], rec, fixRounds);
    if (rec.runId && rec.status !== "inconclusive") declare();
    emitEvent(dir, "verify-end", { ...rec });
    return rec;
  };
  const not = (what: string, reason: string) => {
    rec.unmeasured.push({ what, reason });
    return end();
  };

  const plan = loadPlan(dir);
  if (!plan) return not("pages", "there is no migration-plan.json");
  const { milestones } = loadMilestones(dir, output);
  const m = milestone ? milestones.find((x) => x.id === milestone) : undefined;
  if (milestone && !m)
    return not("pages", `no milestone "${milestone}" (see \`parity milestones\`)`);
  rec.pages = m ? m.resolved : plan.pages.filter((p) => p.status !== "skipped").map((p) => p.path);
  if (!rec.pages.length) return not("pages", `${milestone ?? "the plan"} has no page to measure`);
  const prod: string | undefined = state.source?.prodUrl ?? plan.url;
  const cand = candidateOf(state);
  if (!prod || !cand)
    return not("measure", `no ${prod ? "candidate" : "production"} URL is recorded`);

  // Steps that ended with a reading are taken from the record, not run again.
  const done = new Map<StepName, Json>();
  for (const e of readEvents(dir) as Ev[]) {
    if (e.key !== key) continue;
    if (e.type === "verify-step" && e.outcome === "ok")
      done.set(e.step as StepName, e.data as Json);
    // A try that ended with no perf reading needs another run, or the round could never leave `inconclusive`; and
    // what was read from the old run goes with it. The audit is of the plan, not of a run: it stands.
    if (
      e.type === "verify-end" &&
      (e.unmeasured as Said[] | undefined)?.some((u) => u.what === "perf")
    )
      for (const s of ["measure", "readiness", "file"] as const) done.delete(s);
  }
  const step = async (name: StepName, run: () => Promise<{ ok: boolean; data: Json }>) => {
    const had = done.get(name);
    if (had) return had;
    const r = await run();
    emitEvent(dir, "verify-step", {
      key,
      step: name,
      outcome: r.ok ? "ok" : "inconclusive",
      data: r.data,
    });
    return r.data;
  };

  // ---- 1. the closing measurement, with the flows the capabilities allow --------------------------
  let off: ReturnType<typeof capabilitiesOff>;
  try {
    off = capabilitiesOff(dir);
  } catch (e) {
    return not("flows", (e as Error).message);
  }
  const flows: string[] = [];
  // Readiness (step 3) judges the login and the checkout of this scope (the milestone's flows, or all of the site's)
  // from a run that ran them, and the closing run is the only run a round makes: without them here it reads them
  // "never ran" every round, and the round can only end unknown on them, however good the pages are.
  const judged = m
    ? m.flows.filter((f) => f === "login" || f === "checkout")
    : ["login", "checkout"];
  for (const f of [...CLOSING_FLOWS, ...judged]) {
    const owner = offOwner(off, "flows", f);
    if (owner) rec.excluded.push({ flow: f, capability: owner.capability, reason: owner.reason });
    else flows.push(f);
  }
  const signal = o.signal ?? new AbortController().signal;
  const devServer = /^https?:\/\/(localhost|127\.|0\.0\.0\.0)/.test(cand);
  const measured = await step("measure", async () => {
    // By id, not by time: a run that ended just before this one started is not this one's report.
    const golden = goldenDir(dir, rec.pages);
    const before = new Set(discoverRuns(dir, output).map((x) => x.id));
    const r = await deps.parity(
      [
        ...[
          "run",
          "--cand",
          cand,
          "--pages",
          rec.pages.join(","),
          "--flows",
          flows.join(",") || "none",
        ],
        ...["--vitals-pages", devServer ? "0" : "1", "--llm", "none", "--plan-dir", dir],
        // The one recording of production, as the page loop measures: production is not hit when there is one.
        ...(golden ? ["--golden", golden] : ["--prod", prod]),
      ],
      signal,
    );
    // Exit 1 is a page below its threshold: a reading. What counts is a report that was not there.
    const run = discoverRuns(dir, output)
      .filter((x) => !before.has(x.id))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    const report = run && readJson<Json>(run.reportPath);
    if (!run || !report)
      return {
        ok: false,
        data: { reason: `parity run left no report (exit ${r.exit}): ${tail(r)}` },
      };
    const verdict = report.verdict;
    if (!verdict || verdict.status === "inconclusive" || typeof verdict.score !== "number")
      return {
        ok: false,
        data: { runId: run.id, reason: `run ${run.id} has no verdict to stand on` },
      };
    // A page the run did not compare on both sides is not measured: a retry runs it again, never reuses this.
    const seen = pageScoresOfRecord(dir, output, rec.pages);
    const missed = rec.pages.filter(
      (p) => seen.get(p)?.runId !== run.id || seen.get(p)?.score === null,
    );
    if (missed.length)
      return {
        ok: false,
        data: {
          runId: run.id,
          reason: `run ${run.id} did not compare ${missed.join(", ")} on both sides`,
        },
      };
    // A group nothing judged is a hole in the closing run, and the page loop has nothing to fix for it.
    const holes = rec.pages.flatMap((p) => {
      const none = PAGE_GROUPS.filter((g) => seen.get(p)?.groups[g] === null);
      return none.length ? [`${p} (${none.join(", ")})`] : [];
    });
    if (holes.length)
      return {
        ok: false,
        data: { runId: run.id, reason: `run ${run.id} judged nothing of ${holes.join(", ")}` },
      };
    return {
      ok: true,
      data: {
        ...{ runId: run.id, score: verdict.score },
        found: Array.isArray(report.issues) ? report.issues.length : 0,
        // With no perf reading, its pages are still read: one below target fails the round whatever perf would say.
        // When nothing else fails, perf holds the round (step 4) and the next call runs again. A dev server is never
        // timed, and with the perf capability off nothing is asked of the run.
        ...(off.perf || devServer || judgedPerf(report) ? {} : { noPerf: true }),
      },
    };
  });
  if (!measured.runId || measured.reason) return not("measure", String(measured.reason));
  rec.runId = measured.runId as string;
  rec.score = measured.score as number;
  found = Number(measured.found) || 0;
  // The final review: no link waits for a page this verification closes, which is every page with no milestone.
  const built = m ? rec.pages : ("all" as const);
  const readings = pageScoresOfRecord(dir, output, rec.pages, undefined, undefined, built);
  const waiting = [...(m ? readings : pageScoresOfRecord(dir, output, rec.pages))].flatMap(
    ([page, r]) => (r.waiting ?? []).map((waitsFor) => ({ page, waitsFor })),
  );
  if (waiting.length) rec.waiting = waiting;
  for (const page of rec.pages) {
    const r = readings.get(page);
    const target = targetOf(milestones, state, page);
    if (!r || r.score === null) continue; // checked in the step
    if (target === null)
      rec.unmeasured.push({ what: `page ${page}`, reason: "no target is recorded for it" });
    else {
      const below = belowTarget(r, target);
      if (below.length) rec.fell.push({ page, score: r.score, target, below });
    }
  }
  // Before readiness, which reads the declared run. One with no perf reading is the round's only if the round fails:
  // on a page below target or, over the whole site, on its own score (readiness then says `score`).
  const low = !m && rec.score < (targetScoreOf(state) ?? 0);
  if (!measured.noPerf || off.perf || rec.fell.length || low) declare();

  // ---- 2. the plan audit, on the components of these pages ----------------------------------------
  const names = [
    ...new Set(
      plan.pages
        .filter((p) => rec.pages.some((x) => normPath(x) === normPath(p.path)))
        .flatMap((p) => p.components ?? []),
    ),
  ];
  const audited = names.length
    ? await step("audit", async () => {
        const file = join(dir, "qa", `plan-audit-round-${round}.json`);
        const r = await deps.parity(
          [
            ...["plan", "audit", "--prod", prod, "--cand", cand, "--dir", dir, "--json"],
            ...["--only", names.map((n) => n.replace(/,/g, "\\,")).join(",")],
            ...[
              "--limit",
              "30",
              "--max-minutes",
              "15",
              "--order",
              "never-verified,touched,rotation",
            ],
          ],
          signal,
        );
        const out = parse(r.out);
        if (!out || (r.exit !== 0 && r.exit !== 1))
          return {
            ok: false,
            data: { reason: `plan audit compared nothing (exit ${r.exit}): ${tail(r)}` },
          };
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, r.out);
        const n = (k: string) => (typeof out[k] === "number" ? out[k] : 0);
        return {
          ok: true,
          data: {
            file,
            identical: n("identical"),
            differs: n("differs"),
            inconclusive: n("inconclusive"),
            located: n("located"),
          },
        };
      })
    : { reason: "no component of the plan is on these pages" };
  // The audit writes its verdicts into the plan; readiness's `components` judges them. Its own failure is said.
  rec.audit = audited.reason ? null : (audited as VerifyRecord["audit"]);
  if (audited.reason) rec.unfiled.push({ what: "plan audit", reason: String(audited.reason) });

  // ---- 3. readiness of the scope ---------------------------------------------------------------------
  const runs = discoverRuns(dir, output);
  const reportOf = (id: string | undefined) =>
    readJson<Json>(runs.find((x) => x.id === id)?.reportPath ?? "");
  const ready = await step("readiness", async () => {
    const r = (deps.readiness ?? readiness)(dir, {
      output,
      ...(m ? { pages: m.resolved, flows: m.flows, unresolvedPages: m.missing } : {}),
    });
    // With no milestone the site's score is the round's too; a milestone's pages are judged in `fell`.
    // Undeclared, readiness would read an earlier round's score as this one's: it is judged with the next run.
    const items = r.items.filter(
      (i) => ROUND_ITEMS.has(i.id) || (!m && i.id === "score" && isDeclared()),
    );
    if (!items.length)
      return { ok: false, data: { reason: "readiness judged no item of this scope" } };
    const unknown = items.some((i) => i.status === "unknown");
    // An unknown item is judged again on a retry (a person may have run what it lacks); a reading is kept.
    return {
      ok: !unknown,
      data: {
        failing: items.filter((i) => i.status === "fail").map((i) => i.id),
        unknown: items
          .filter((i) => i.status === "unknown")
          .map((i) => ({ what: `readiness ${i.id}`, reason: i.detail })),
      },
    };
  });
  if (ready.reason) rec.unmeasured.push({ what: "readiness", reason: String(ready.reason) });
  rec.failing = [
    ...((ready.failing as string[] | undefined) ?? []),
    ...(!m && rec.waiting ? ["waiting-links"] : []),
  ];
  // Production's sitemap addresses the closing run left waiting (`seo:sitemap-waiting`): none may wait for a page this
  // verification closes, so here they count.
  const late = (
    (reportOf(rec.runId)?.seo?.sitemap?.waiting ?? []) as Array<{ page: string; urls: number }>
  ).filter((w) => !m || rec.pages.some((p) => normPath(p) === normPath(w.page)));
  if (late.length) {
    rec.failing.push("sitemap");
    const reason = `production's addresses missing for pages never built: ${late.map((w) => `${w.page} (${w.urls})`).join(", ")}`;
    rec.unfiled.push({ what: "sitemap", reason });
  }
  rec.unmeasured.push(...((ready.unknown as Said[] | undefined) ?? []));

  // ---- 4. perf regression, against the last recorded closing run ------------------------------------
  // Against one that judged perf: beside a run that did not, every finding would read as new.
  const before = (readEvents(dir) as Ev[])
    .filter(
      (e) => e.type === "source-run" && e.source === "measure" && e.runId && e.runId !== rec.runId,
    )
    .map((e) => e.runId as string)
    .reverse()
    .find((id) => judgedPerf(reportOf(id)));
  const perfOf = (r: Json | null): Issue[] =>
    (Array.isArray(r?.issues) ? r.issues : []).filter(
      (i: Json) => isPerf(i?.check) && !i.inconclusive && !i.accepted,
    );
  const perf = off.perf ? [] : perfOf(reportOf(rec.runId));
  if (off.perf) rec.excluded.push({ flow: "perf", capability: "perf", reason: off.perf.reason });
  else {
    const judged = judgedPerf(reportOf(rec.runId));
    // A dev server is never timed, and a run hosted only at go-live measures one all along: said in the summary
    // (`phases/parity.md`), it does not hold the round. On a hosted candidate, no reading is a hole in this round:
    // alone it leaves the round `inconclusive`, and the next call measures again.
    if (!judged && !perf.length && devServer)
      rec.unfiled.push({ what: "perf", reason: "not judged: the candidate is a dev server" });
    else if (!judged && !perf.length)
      rec.unmeasured.push({
        what: "perf",
        reason: `the closing run ${rec.runId} judged no web-vitals, cache-coverage or network-summary-delta`,
      });
    const old = new Set(perfOf(reportOf(before)).map((i) => i.id));
    // Absent when nothing was judged: zero findings would read as "no perf regressions".
    if (judged || perf.length)
      rec.perf = {
        against: before ?? null,
        findings: perf.length,
        new: perf.filter((i) => !old.has(i.id)).length,
      };
  }

  // ---- 5. the findings, as cards the page loop takes --------------------------------------------------
  const filed = await step("file", async () => {
    const onPlan = (p?: string) =>
      p && plan.pages.find((x) => normPath(x.path) === normPath(p.replace(/::[^:]*$/, "")))?.path;
    const issues = perf.flatMap((i) => {
      const page = onPlan(i.page);
      if (!page) {
        rec.unfiled.push({ what: i.id, reason: `on no plan page (${i.page ?? "no page"})` });
        return [];
      }
      return [
        {
          ...i,
          page,
          verify: `parity summary ${rec.runId} --json  # lists ${i.id} under ${i.check}`,
        },
      ];
    });
    if (!issues.length) return { ok: true, data: { cards: [], unfiled: rec.unfiled } };
    const file = join(dir, "qa", `verify-r${round}-${milestone ?? "site"}`, "findings.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ issues }));
    const r = await deps.parity(
      [
        ...["qa", "file", "--issues", file, "--url", cand, "--min-severity", "low", "--yes"],
        ...["--dir", dir, "--round", String(round), "--source", "verify", "--json"],
        ...(typeof state.target?.repo === "string" ? ["--repo", state.target.repo] : []),
      ],
      signal,
    );
    if (r.exit !== 0 || !parse(r.out))
      return {
        ok: false,
        data: { reason: `parity qa file did not file (exit ${r.exit}): ${tail(r)}` },
      };
    // Each issue carries its page; an id the queue had closed comes back as `<id>@r<round>`.
    const pageOf = (id: string) =>
      issues.find((i) => id === i.id || id.startsWith(`${i.id}@r`))?.page ?? "";
    const cards = addCards(dir, file, issues[0]?.page ?? "", round, "verify").map((id) => ({
      id,
      page: pageOf(id),
    }));
    return { ok: true, data: { cards, unfiled: rec.unfiled } };
  });
  if (filed.reason) rec.unmeasured.push({ what: "cards", reason: String(filed.reason) });
  const cards = (filed.cards as Array<{ id: string; page: string }> | undefined) ?? [];
  rec.cards = cards.map((c) => c.id);
  rec.cardPages = [...new Set(cards.map((c) => c.page))];
  rec.unfiled = (filed.unfiled as Said[] | undefined) ?? rec.unfiled;
  // A perf finding that could not become a card still fails the round: it was measured.
  if (filed.reason && perf.length) rec.failing.push("perf");
  return end();
}

const tail = (r: { out: string; err?: string }) => `${r.out}\n${r.err ?? ""}`.trim().slice(-300);
function parse(out: string): Json | null {
  try {
    return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
}

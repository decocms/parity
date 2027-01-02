/**
 * The finding sources that run before go-live (#965 g), as steps the run loop calls: source drift, the
 * benchmark, the QA sweep and the automated scenarios (a scenario pass on the milestone's pages). The first three
 * replace "Source: benchmark", "Source: qa-sweep" and "Source: source-drift"
 * of `skills/migration-orchestrator/phases/parity.md` (with `phases/source-drift.md`) that an LLM ran in a chat.
 *
 * What holds, as in the round's verification (`round-verify.ts`):
 *   - Code decides, from what a command printed or left on disk; no model is asked anything here.
 *   - One record per round (`golive-source` per source, one `golive-sources-end`). Killed at any point it goes
 *     on from that record: a source that ended with a reading is not run again in the round.
 *   - A source that could not judge is `inconclusive` with why, and holds the go-live. Never a pass.
 *   - Findings become cards through the triager's own path (`parity qa file`, then `addCards`). A finding no
 *     page loop can take (on no plan page) is said, and holds the go-live too: a person decides it.
 *   - `source.snapshot` is never written. Only `source.reconciledTo` moves, and only once every changed file
 *     since it is a card, or a person said what becomes of the ones no component is built from (`phases/
 *     source-drift.md`, Step 4).
 *
 * Not here: the `sweeper` and `card-reviewer` agents of the sweep (the command's findings are filed as they
 * are), `deco-reconcile`'s manifest (a changed file is mapped to the plan component built from it), and a
 * Figma source's `parity design changes`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { noiseWarning } from "../engine/benchmark.ts";
import type { BenchmarkReport } from "../engine/benchmark.ts";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type MigrationPlan, loadPlan, key as nameKey } from "../migrate/plan.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { Issue } from "../types/schema.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import {
  automatedScenarios,
  ownRun,
  pagesOf,
  readingsDir,
  scenarioArgs,
  scenarioPages,
} from "./measure-now.ts";
import { type Json, addCards, patchState } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";
import type { PageLoopDeps } from "./page-loop.ts";
import { SCENARIO_CHECKS, scenarioMatrix } from "./scenarios.ts";

export type GoLiveSource = "drift" | "benchmark" | "qa-sweep" | "scenarios";
type Said = { what: string; reason: string };

export interface SourceReading {
  source: GoLiveSource;
  /** `excluded`: there is nothing for it to read (a live-only source has no commits), said with why. */
  status: "clean" | "findings" | "inconclusive" | "excluded";
  reason?: string;
  found?: number;
  cards: string[];
  cardPages: string[];
  /** Findings no page loop can take: said, and they hold the go-live. */
  unfiled: Said[];
  /** The run or report it read, for a person to open. */
  ref?: string;
  /**
   * Drift: the source head up to which every changed file a component is built from is a card. The next reading
   * starts there, so a card is not filed twice while the files left over wait on `question`.
   */
  cardedTo?: string;
  /** The question this source parked itself; once answered, the source is read again in the round. */
  question?: string;
}

export interface GoLiveSourcesRecord {
  key: string;
  round: number;
  status: "passed" | "failed" | "inconclusive";
  sources: SourceReading[];
}

export interface GoLiveSourcesOptions {
  /** The migration's `.parity/`. */
  dir: string;
  output?: string;
  signal?: AbortSignal;
}
export interface GoLiveSourcesDeps {
  /** `parity <args>`: `parityProcess(dir)` in the hub, a script in tests. */
  parity: PageLoopDeps["parity"];
}

type Ev = { type: string; [k: string]: unknown };
const strip = ({ ts: _t, type: _y, seq: _s, ...rest }: Ev) => rest;

/** The last end of the go-live sources, for the run router. */
export function lastGoLiveSources(events: Ev[], key?: string): GoLiveSourcesRecord | null {
  const e = events.filter((x) => x.type === "golive-sources-end" && (!key || x.key === key)).at(-1);
  return e ? (strip(e) as unknown as GoLiveSourcesRecord) : null;
}

/** What comes after the sources, for the run router. Pure. */
export function nextAfterGoLiveSources(r: GoLiveSourcesRecord):
  | { do: "advance"; reason: string }
  | { do: "round"; round: number; pages: string[]; reason: string }
  | {
      do: "ask";
      reason: string;
      /** What a source parked itself: its answer is what moves it, so the run waits on these first. */
      questions: string[];
    } {
  const held = r.sources.flatMap((s) =>
    s.status === "inconclusive"
      ? [`${s.source} could not judge (${s.reason})`]
      : s.unfiled.map((u) => `${s.source}: ${u.what} (${u.reason})`),
  );
  // A record that read no source compared nothing: never "found nothing to fix".
  if (!r.sources.length) held.push("no go-live source was read");
  const questions = r.sources.flatMap((s) => (s.question ? [s.question] : []));
  if (held.length) return { do: "ask", reason: `go-live is held: ${held.join("; ")}`, questions };
  const pages = [...new Set(r.sources.flatMap((s) => s.cardPages))].sort();
  const cards = r.sources.reduce((n, s) => n + s.cards.length, 0);
  if (cards)
    return {
      do: "round",
      round: r.round + 1,
      pages,
      reason: `the go-live sources filed ${cards} card(s) on ${pages.join(", ")}`,
    };
  return { do: "advance", reason: "every go-live source judged and found nothing to fix" };
}

const BENCH_KIND: Record<string, string> = {
  "home-load": "home",
  "home-to-plp": "plp",
  pagination: "plp",
  "pdp-entry": "pdp",
  "variant-switch": "pdp",
};
/** `deltaTone` of the benchmark report: under 5% slower is a tie, not a regression. */
const SLOWER = 1.05;

/** The go-live sources of the current round. A source that could not judge is its record, never a pass. */
export async function runGoLiveSources(
  o: GoLiveSourcesOptions,
  deps: GoLiveSourcesDeps,
): Promise<GoLiveSourcesRecord> {
  const dir = resolve(o.dir);
  const output = o.output ?? defaultOutput(dir);
  const signal = o.signal ?? new AbortController().signal;
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const round = Number(state.round) || 0;
  const key = `g${round}`;
  const events = readEvents(dir) as Ev[];
  const questions = readQuestions(dir);
  const ended = lastGoLiveSources(events, key);
  if (ended?.status === "passed") return ended;
  // Called again after an end that held, the run asks for another reading (a person's "retry", or the source's
  // own question answered): what held is read again; what judged and filed is kept, or its cards come twice.
  const kept = new Map<GoLiveSource, SourceReading>();
  for (const e of events)
    if (e.type === "golive-source" && e.key === key) {
      const r = e.reading as SourceReading;
      if (r.status !== "inconclusive" && !r.unfiled.length) kept.set(r.source, r);
      else kept.delete(r.source);
    }

  const plan = loadPlan(dir);
  const prod: string | undefined = state.source?.prodUrl ?? plan?.url;
  const cand = candidateOf(state);
  const reading = readingOf;
  const file = (source: GoLiveSource, issues: Issue[]) =>
    fileFindings(
      {
        ...{ dir, round, source, issues, cand: cand as string, state },
        folder: `golive-r${round}-${source}`,
      },
      deps,
      signal,
    );

  const SOURCES: Record<GoLiveSource, () => Promise<SourceReading>> = {
    // ---- source drift: what the source shipped since the cut (or the last reconciliation) -----------
    drift: () =>
      readDrift({ dir, state, plan, events, questions, signal, as: "go-live" }, deps, (issues) =>
        file("drift", issues),
      ),

    // ---- the benchmark: the pages this migration closed, timed on both sides in one run ------------
    benchmark: async () => {
      if (!prod || !cand)
        return reading("benchmark", {
          reason: `no ${prod ? "candidate" : "production"} URL is recorded`,
        });
      if (devServer(cand))
        return reading("benchmark", {
          reason: `the candidate ${cand} is a dev server: a timing of it says nothing`,
        });
      const since = Date.now();
      const r = await deps.parity(
        ["benchmark", "--prod", prod, "--cand", cand, ...benchPages(plan), "--output", output],
        signal,
      );
      const run = newest(dir, output, since, (x) => Array.isArray(x.sides));
      if (!run)
        return reading("benchmark", {
          reason: `parity benchmark left no report (exit ${r.exit}): ${tail(r)}`,
        });
      const report = run.report as BenchmarkReport;
      const issues: Issue[] = [];
      const unjudged: string[] = [];
      for (const vp of report.viewports) {
        const p = report.sides.find((s) => s.viewport === vp && s.side === "prod");
        const c = report.sides.find((s) => s.viewport === vp && s.side === "cand");
        if (!p || !c) {
          unjudged.push(`${vp}: a side is missing`);
          continue;
        }
        for (const cs of c.steps) {
          const ps = p.steps.find((s) => s.step === cs.step);
          // A step that hit its cap on either side is a timeout, not a time (#408).
          if (!ps?.ok || !cs.ok) {
            unjudged.push(`${vp} ${cs.step}`);
            continue;
          }
          if (cs.ms <= ps.ms * SLOWER || noiseWarning(ps, cs)) continue;
          const path = cs.url ? safePath(cs.url) : null;
          const page = onPlan(plan, path) ?? onPlan(plan, BENCH_KIND[cs.step.replace(/-\d+$/, "")]);
          issues.push({
            ...{ id: `benchmark:${vp}:${cs.step}`, severity: "medium", category: "performance" },
            ...(page ? { page } : {}),
            check: "benchmark",
            summary: `${cs.step} (${vp}) takes ${Math.round(cs.ms)} ms on the candidate, ${Math.round(ps.ms)} ms on production`,
            verify: `parity benchmark --prod ${prod} --cand ${cand} ${benchPages(plan).join(" ")}  # ${cs.step} on ${vp}`,
          });
        }
      }
      // A partial benchmark is not a clean one: what it could not time is not "as fast".
      if (unjudged.length && !issues.length)
        return reading("benchmark", { ref: run.id, reason: `not timed: ${unjudged.join(", ")}` });
      const placed = issues.filter((i) => i.page);
      const unfiled = issues
        .filter((i) => !i.page)
        .map((i) => ({ what: i.id, reason: "on no plan page" }));
      const filed = placed.length ? await file("benchmark", placed) : { cards: [], cardPages: [] };
      if ("reason" in filed)
        return reading("benchmark", { ref: run.id, reason: filed.reason, unfiled });
      return reading("benchmark", {
        ...{ status: issues.length ? "findings" : "clean", found: issues.length, ref: run.id },
        ...{ cards: filed.cards, cardPages: filed.cardPages, unfiled },
        ...(unjudged.length ? { reason: `not timed: ${unjudged.join(", ")}` } : {}),
      });
    },

    // ---- the QA sweep once, then its regression suite ------------------------------------------------
    "qa-sweep": async () => {
      if (!cand) return reading("qa-sweep", { reason: "no candidate URL is recorded" });
      // `phases/parity.md`: the full sweep runs once; after it, the suite its cards' fixes committed.
      const swept = events.some(
        (e) =>
          e.type === "golive-source" &&
          (e.reading as SourceReading)?.source === "qa-sweep" &&
          (e.reading as SourceReading).status !== "inconclusive",
      );
      const target = resolve(dirname(dir), state.target?.dir ?? ".");
      // The suite is the tests the fixes of sweep cards committed. With none (a clean sweep, or fixes that wrote
      // no test) `sweep regress` exits 2 every round, and the go-live would never pass: the full sweep judges.
      const suite = existsSync(join(target, "tests", "qa"));
      let issues: Issue[];
      let ref: string | undefined;
      if (swept && suite) {
        const r = await deps.parity(
          ["sweep", "regress", "--url", cand, "--specs", target, "--json"],
          signal,
        );
        const out = parse(r.out);
        if (r.exit === 2 || (r.exit !== 0 && r.exit !== 1) || !Array.isArray(out?.issues))
          return reading("qa-sweep", {
            reason: `the regression suite did not run (exit ${r.exit}): ${tail(r)}`,
          });
        issues = (out.issues as Issue[]).filter((i) => !i.inconclusive);
      } else {
        const since = Date.now();
        const r = await deps.parity(
          ["sweep", "--url", cand, ...repo(state), "--output", output, "--json"],
          signal,
        );
        const run = newest(dir, output, since, (x) => x.mode === "sweep");
        if (!run)
          return reading("qa-sweep", {
            reason: `parity sweep left no report (exit ${r.exit}): ${tail(r)}`,
          });
        ref = run.id;
        // Exit 2 with nothing failing is a sweep that did not finish (`sweepExitCode`): not a clean one.
        if (r.exit === 2 || (r.exit !== 0 && r.exit !== 1))
          return reading("qa-sweep", {
            ref,
            reason: `sweep ${run.id} did not finish (exit ${r.exit})`,
          });
        issues = ((run.report.issues ?? []) as Issue[]).filter(
          (i) => !i.inconclusive && !i.accepted,
        );
      }
      const placed: Issue[] = [];
      const unfiled: Said[] = [];
      for (const i of issues) {
        const page = onPlan(plan, i.page ? safePath(i.page) : null);
        if (page) placed.push({ ...i, page });
        else unfiled.push({ what: i.id, reason: `on no plan page (${i.page ?? "no page"})` });
      }
      const filed = placed.length ? await file("qa-sweep", placed) : { cards: [], cardPages: [] };
      if ("reason" in filed) return reading("qa-sweep", { ref, reason: filed.reason, unfiled });
      return reading("qa-sweep", {
        ...{ status: issues.length ? "findings" : "clean", found: issues.length, ref },
        ...{ cards: filed.cards, cardPages: filed.cardPages, unfiled },
      });
    },

    // ---- the automated scenarios, once per round, on the pages the migration closed ---------------------------
    scenarios: async () => {
      if (!prod || !cand)
        return reading("scenarios", {
          reason: `no ${prod ? "candidate" : "production"} URL is recorded`,
        });
      // The milestone's pages, as "Testar agora" takes them; with no milestone, the pages the plan closed.
      const ms = pagesOf(dir, "milestone");
      const all = Array.isArray(ms)
        ? ms
        : (plan?.pages ?? []).filter((p) => p.status === "done").map((p) => p.path);
      // Five at most, across page kinds. The rest is said in the reading, and does not hold the go-live: the pass
      // is a sample, and a reading that claimed the pages it never opened would be the silent part.
      const { pages, left } = scenarioPages(dir, all);
      const notOpened = left.length
        ? `${left.length} of ${all.length} pages not opened (the pass takes ${pages.length}, across page kinds): ${left.join(", ")}`
        : undefined;
      const said = (reason?: string) => [reason, notOpened].filter(Boolean).join("; ") || undefined;
      const ids = automatedScenarios();
      // Into `readings/`, as a reading asked by hand: it is a `parity run` with a verdict, and in the output the score
      // of record and round-verify's "newest run" would take it for the loop's own measurement.
      const out = readingsDir(dir);
      const args = scenarioArgs(state, plan?.url, pages, ids, out);
      if (!Array.isArray(args))
        return reading("scenarios", { reason: `nothing to test: ${args.refused}` });
      const r = await deps.parity(args, signal);
      // The run it printed: a "Testar agora" asked meanwhile lands in the same folder, newer and done sooner.
      const run = ownRun(r.out, out);
      const report = run && readJson<Json>(run.reportPath);
      if (!run || !report?.scenarioRun)
        return reading("scenarios", {
          ...(run ? { ref: run.id } : {}),
          reason: `the scenario pass left no report (exit ${r.exit}): ${tail(r)}`,
        });
      if (report.scenarioRun.skippedReason)
        return reading("scenarios", {
          ref: run.id,
          reason: `scenarios skipped: ${report.scenarioRun.skippedReason}`,
        });
      // What could not be judged comes from the same cells the Cenários screen draws: one rule, one reading.
      const m = scenarioMatrix(dir, output, run.id);
      const unjudged = m.pages.flatMap((p) =>
        m.scenarios.flatMap((x) => {
          const c = m.cells[p]?.[x.id];
          return c && (c.state === "inconclusive" || c.state === "not-measured")
            ? [`${p} ${x.id}`]
            : [];
        }),
      );
      if (!m.pages.length) unjudged.push("no page was captured");
      const issues: Issue[] = [];
      const unfiled: Said[] = [];
      for (const i of (report.issues ?? []) as Issue[]) {
        if (!SCENARIO_CHECKS.has(i.check ?? "") || i.inconclusive || i.accepted) continue;
        // `/p/x::mobile::slow-3g`: the page, then the viewport and the scenario.
        const [path, , scenario] = String(i.page ?? "").split("::");
        const page = onPlan(plan, path);
        if (!page) {
          unfiled.push({ what: i.id, reason: `on no plan page (${i.page ?? "no page"})` });
          continue;
        }
        issues.push({
          ...i,
          page,
          verify:
            i.verify ??
            `parity run --prod ${prod} --cand ${cand} --only scenarios --scenario ${scenario} --pages ${path}`,
        });
      }
      if (unjudged.length && !issues.length && !unfiled.length)
        return reading("scenarios", {
          ref: run.id,
          reason: said(`not judged: ${unjudged.join(", ")}`),
        });
      const filed = issues.length ? await file("scenarios", issues) : { cards: [], cardPages: [] };
      if ("reason" in filed)
        return reading("scenarios", { ref: run.id, reason: filed.reason, unfiled });
      const found = issues.length + unfiled.length;
      const reason = said(unjudged.length ? `not judged: ${unjudged.join(", ")}` : undefined);
      return reading("scenarios", {
        ...{ status: found ? "findings" : "clean", found, ref: run.id },
        ...{ cards: filed.cards, cardPages: filed.cardPages, unfiled },
        ...(reason ? { reason } : {}),
      });
    },
  };

  const rec: GoLiveSourcesRecord = { key, round, status: "inconclusive", sources: [] };
  if (!plan) {
    rec.sources = (Object.keys(SOURCES) as GoLiveSource[]).map((s) =>
      reading(s, { reason: "there is no migration-plan.json" }),
    );
  } else
    for (const source of Object.keys(SOURCES) as GoLiveSource[]) {
      let r = kept.get(source);
      if (!r) {
        try {
          r = await SOURCES[source]();
        } catch (e) {
          r = reading(source, { reason: (e as Error).message });
        }
        if (signal.aborted) return rec;
        emitEvent(dir, "golive-source", { key, round, reading: r });
      }
      rec.sources.push(r);
    }
  const next = nextAfterGoLiveSources(rec);
  rec.status =
    next.do === "advance"
      ? "passed"
      : rec.sources.some((s) => s.status === "inconclusive")
        ? "inconclusive"
        : "failed";
  emitEvent(dir, "golive-sources-end", { ...rec });
  // What the hub's screens count (`source-run`): only a source that judged.
  for (const s of rec.sources)
    if (s.status === "clean" || s.status === "findings")
      emitEvent(dir, "source-run", { round, source: s.source, found: s.found ?? 0 });
  return rec;
}

/** A reading of `source` that judged nothing unless `over` says so. */
const readingOf = (source: GoLiveSource, over: Partial<SourceReading>): SourceReading => ({
  source,
  status: "inconclusive",
  cards: [],
  cardPages: [],
  unfiled: [],
  ...over,
});

/** The drift readings on record, oldest first: the go-live's and the ones an admin asked for mid-run (`drift-now.ts`). */
const driftReadings = (events: Ev[]) =>
  events
    .filter((e) => e.type === "golive-source" || e.type === "drift-now-end")
    .map((e) => e.reading as SourceReading)
    .filter((x) => x?.source === "drift");

/**
 * Source drift: what the source shipped since the cut (or the last reconciliation), each changed file a card on the
 * page its component is on. Two callers, one reading: the go-live sources (`as: "go-live"`), and an admin's ask
 * in the middle of the run (`as: "run"`, `drift-now.ts`). Both start where the other left off (`reconciledTo`, or a
 * head whose leftover files wait on their question), so neither files a commit the other already filed.
 */
export async function readDrift(
  x: {
    dir: string;
    state: Json;
    plan: MigrationPlan | null;
    events: Ev[];
    questions: ReturnType<typeof readQuestions>;
    signal: AbortSignal;
    /** Who reads: the question's phase and wording, and nothing else. */
    as: "go-live" | "run";
  },
  deps: GoLiveSourcesDeps,
  file: (issues: Issue[]) => Promise<{ cards: string[]; cardPages: string[] } | { reason: string }>,
): Promise<SourceReading> {
  const { dir, state, plan, questions, signal } = x;
  const reading = readingOf;
  // A head whose components are all cards, with files left over for a person: until the answer, the same
  // reading again (its cards are not filed twice); "ported" or "deferred" accounts for them, and moves the
  // base past that head. Read from `reconciledTo` instead, each round would card the same commits again.
  const pending = driftReadings(x.events)
    .filter((r) => r.cardedTo)
    .at(-1);
  const carded = pending?.cardedTo;
  let from: string[] = [];
  let left: Said[] = [];
  if (carded && state.source?.reconciledTo?.sha !== carded) {
    const q = questions.filter((q) => q.blocks === driftBlocks(carded)).at(-1);
    const said = q?.answer?.trim().toLowerCase();
    if (said === "ported" || said === "deferred") {
      reconciled(dir, carded, x.as);
      // Recorded, never silent: what the owner left out of the migration, by name.
      emitEvent(dir, "drift-accounted", {
        head: carded,
        answer: said,
        question: q?.id,
        files: (pending?.unfiled ?? []).map((u) => u.what),
      });
    } else if (q?.status === "open")
      return reading("drift", {
        ...{ status: "findings", found: 0, ref: pending?.ref, cardedTo: carded },
        ...{ unfiled: pending?.unfiled ?? [], question: q.id },
      });
    else {
      from = ["--base", carded];
      left = pending?.unfiled ?? [];
    }
  }
  const r = await deps.parity(
    ["drift", "--state", join(dir, "migration.json"), ...from, "--json"],
    signal,
  );
  const out = parse(r.out);
  if (out?.error?.code === "live_only")
    return reading("drift", { status: "excluded", reason: out.error.message });
  // Exit 2 is "could not tell" (no base, a failed fetch, a rewritten history): never zero drift.
  if (r.exit === 2 || out?.error || (r.exit !== 0 && r.exit !== 1) || !out?.head?.sha)
    return reading("drift", {
      reason: out?.error?.message ?? `parity drift said nothing (exit ${r.exit}): ${tail(r)}`,
    });
  const head = String(out.head.sha);
  if (!out.commits && !left.length) {
    reconciled(dir, head, x.as);
    return reading("drift", { status: "clean", found: 0, ref: head });
  }
  const files = (out.files ?? []) as Array<{ path: string; oldPath?: string }>;
  const unfiled: Said[] = [...left];
  const byComponent = new Map<string, string[]>();
  for (const f of files) {
    const c = plan?.components.find((x) => x.file && (x.file === f.path || x.file === f.oldPath));
    if (!c) unfiled.push({ what: f.path, reason: "no component of the plan is built from it" });
    else byComponent.set(c.name, [...(byComponent.get(c.name) ?? []), f.path]);
  }
  const issues: Issue[] = [];
  for (const [name, paths] of byComponent) {
    const page = plan?.pages.find((p) =>
      (p.components ?? []).some((n) => nameKey(n) === nameKey(name)),
    );
    if (!page) {
      unfiled.push({ what: name, reason: "the component is on no plan page" });
      continue;
    }
    const kept = keepPatch(
      join(
        dir,
        "qa",
        "drift",
        `${head.slice(0, 7)}-${nameKey(name).replace(/[^\w-]/g, "_")}.patch`,
      ),
      ...[String(out.source), `${out.base}..${head}`],
      files.filter((f) => paths.includes(f.path)).flatMap((f) => [f.oldPath ?? f.path, f.path]),
    );
    issues.push({
      ...{
        id: `drift:${head.slice(0, 7)}:${nameKey(name)}`,
        severity: "high",
        category: "functional",
      },
      ...{ page: page.path, check: name },
      summary: `The source changed ${name} after the migration cut: port the change`,
      details: `Changed since ${out.base}: ${paths.join(", ")}${kept ? `. The change itself: ${kept}` : ""}`,
      verify: `git -C ${out.source} diff ${out.base}..${head} -- ${paths.join(" ")}`,
    });
  }
  const filed = issues.length ? await file(issues) : { cards: [], cardPages: [] };
  if ("reason" in filed) return reading("drift", { reason: filed.reason, unfiled });
  const found = {
    status: "findings",
    found: Number(out.commits) + left.length,
    ref: head,
  } as const;
  // Everything up to `head` is now a card: the next reading starts there.
  if (!unfiled.length) {
    reconciled(dir, head, x.as);
    return reading("drift", { ...found, cards: filed.cards, cardPages: filed.cardPages });
  }
  // Files no component is built from: one question per head, whoever read it, and what it is answered moves the
  // base (above). Asked mid-run, the run goes on with the cards; the go-live waits on the answer.
  const ask = `The source changed ${unfiled.length} file(s) since ${out.base} that no component of the plan is built from: ${unfiled.map((u) => u.what).join(", ")}. Port what the site needs from \`git -C ${out.source} diff ${out.base}..${head} -- <file>\` into the target and answer "ported", or answer "deferred" to leave them out of this migration (recorded by name).`;
  const q = parkQuestion(dir, {
    code: "source-drift",
    ...{ kind: "hard-stop", phase: x.as, blocks: driftBlocks(head) },
    ...(x.as === "go-live"
      ? { applied: "blocked", question: ask }
      : {
          applied: "the run goes on with the cards; the go-live waits for this answer",
          question: `${ask} The run goes on meanwhile; the go-live waits for this answer.`,
        }),
    options: ["ported", "deferred"],
  });
  return reading("drift", {
    ...found,
    ...{ cards: filed.cards, cardPages: filed.cardPages, unfiled, cardedTo: head },
    ...(q.ok ? { question: q.value.id } : {}),
  });
}

/**
 * The change as a file under `.parity/`, which goes with the brief that names it. A container gets the source at the
 * migration's cut and without history (`container-brief.ts`), so the card's `git diff` cannot run there and its
 * agent would port from the old files. Null when git cannot say it: the card still carries the command.
 */
function keepPatch(to: string, repo: string, range: string, paths: string[]): string | null {
  try {
    const patch = execFileSync(
      "git",
      ["-C", repo, "diff", "--no-ext-diff", range, "--", ...paths],
      {
        maxBuffer: 64 << 20,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (!patch.length) return null;
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, patch);
    return to;
  } catch {
    return null;
  }
}

/** Through the triager's path: `parity qa file` behind the proof gate, then the queue (`addCards`). */
export async function fileFindings(
  x: {
    dir: string;
    round: number;
    source: GoLiveSource | "nav-strategy" | "owner";
    /** Under `qa/`: where the findings are kept, for the agent that fixes them. */
    folder: string;
    issues: Issue[];
    cand: string;
    state: Json;
  },
  deps: GoLiveSourcesDeps,
  signal: AbortSignal,
): Promise<{ cards: string[]; cardPages: string[] } | { reason: string }> {
  const path = join(x.dir, "qa", x.folder, "findings.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ issues: x.issues }));
  const r = await deps.parity(
    [
      ...["qa", "file", "--issues", path, "--url", x.cand, "--min-severity", "low", "--yes"],
      ...["--dir", x.dir, "--round", String(x.round), "--source", x.source, "--json"],
      ...repo(x.state),
    ],
    signal,
  );
  if (r.exit !== 0 || !parse(r.out))
    return { reason: `parity qa file did not file (exit ${r.exit}): ${tail(r)}` };
  // `from` says "sweep" for the sweep's cards: readiness's qa-sweep item finds them by it.
  const from = x.source === "qa-sweep" ? "sweep" : x.source;
  const cards = addCards(x.dir, path, x.issues[0]?.page ?? "", x.round, from);
  const pageOf = (id: string) =>
    x.issues.find((i) => id === i.id || id.startsWith(`${i.id}@r`))?.page ?? "";
  return { cards, cardPages: [...new Set(cards.map(pageOf).filter(Boolean))] };
}

/**
 * The run's question when the go-live sources of `round` hold: its "advance" is a person accepting the round as
 * it is, which `runGoLive` reads as the sources' pass (the gate still judges every item).
 */
export const heldBlocks = (round: number) => `run: go-live r${round}`;

/** The drift source's own question about the files left over at `head`. */
const driftBlocks = (head: string) => `go-live: drift ${head}`;

/** `source.reconciledTo`, never `source.snapshot`: the cut stays the cut. */
function reconciled(dir: string, sha: string, by = "go-live"): void {
  patchState(
    dir,
    ["source.reconciledTo"],
    (s) => {
      s.source = {
        ...(s.source ?? {}),
        reconciledTo: { sha, at: new Date().toISOString(), report: null },
      };
    },
    by,
  );
}

/** `phases/parity.md`, "Source: benchmark": the pages the migration closed, not what the scout scrapes. */
function benchPages(plan: MigrationPlan | null): string[] {
  const done = (plan?.pages ?? []).filter((p) => p.status === "done");
  const plp = done.find((p) => p.kind === "plp");
  if (plp) return ["--plp", plp.path];
  if (done.some((p) => p.kind === "pdp")) return [];
  const content = done.filter((p) => !["home", "auth", "search"].includes(p.kind ?? ""));
  return content.length ? ["--pages", content.map((p) => p.path).join(",")] : [];
}

function onPlan(plan: MigrationPlan | null, p: string | null | undefined): string | undefined {
  if (!p) return undefined;
  return plan?.pages.find((x) => normPath(x.path) === normPath(p) || x.kind === p)?.path;
}

/** The report a command wrote after `since`, of the shape `is` tells. */
function newest(dir: string, output: string, since: number, is: (r: Json) => boolean) {
  return discoverRuns(dir, output)
    .filter((x) => Date.parse(x.timestamp) >= since - 1000)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .map((x) => ({ id: x.id, report: readJson<Json>(x.reportPath) }))
    .find((x): x is { id: string; report: Json } => !!x.report && is(x.report));
}

export const devServer = (url: string) => /^https?:\/\/(localhost|127\.|0\.0\.0\.0)/.test(url);
const safePath = (u: string) => {
  try {
    return new URL(u, "http://x").pathname;
  } catch {
    return u;
  }
};
const repo = (state: Json) =>
  typeof state.target?.repo === "string" ? ["--repo", state.target.repo] : [];
const tail = (r: { out: string; err?: string }) => `${r.out}\n${r.err ?? ""}`.trim().slice(-300);
function parse(out: string): Json | null {
  try {
    return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
}

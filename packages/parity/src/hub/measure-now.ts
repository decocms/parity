/**
 * A measurement an admin asks for by hand in the hub ("Medir agora", #907): what `/parity:validate` and
 * `/parity:cache-gap` did in the plugin. It is a reading, recorded as one, and nothing else:
 *
 * - The command is the page loop's own (`planStep`'s `measure`), with one flag added: `--output` into
 *   `.parity/readings/`. Every reader of a score (the page router's `reading`, the round's closing run, which
 *   round-verify takes as "the newest run that was not there before", the score of record) looks in the
 *   migration's output and in `.parity/runs/`, never here. In either of those, a run asked by hand while the loop
 *   measures would be taken for the loop's own, and a page would stop at its target on a reading nobody declared.
 * - It writes no plan, card or verdict: two events (`measure-now-start` / `-end`) with who asked.
 * - It does not race the run: a page whose loop holds its lease is refused, and so is a machine with no room for
 *   another browser, by the same checks the page loop waits on (`claimRow`'s lease, `capacityExitCode`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { type CapacityReport, capacityExitCode } from "../commands/capacity.ts";
import { loadMilestones } from "../commands/milestones.ts";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { isExpired, loadPlan } from "../migrate/plan.ts";
import { listRuns } from "../storage/fs.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import type { Json } from "./page-loop-record.ts";
import { candidateOf, planStep } from "./page-loop-steps.ts";
import type { PageLoopDeps } from "./page-loop.ts";

export type MeasureKind = "parity" | "cache";
export type MeasureScope = "page" | "milestone";
/** Never "passed": a measurement is a reading, and one that could not judge says so. */
export type MeasureOutcome = "measured" | "inconclusive" | "failed" | "stopped";

/** Where a measurement asked by hand writes its run: no reader of a score looks here. */
export const readingsDir = (dir: string) => join(dir, "readings");

/** The pages asked for: the one page, or the current milestone's. A string is the refusal, in the hub's words. */
export function pagesOf(dir: string, scope: MeasureScope, page?: string): string[] | string {
  const plan = loadPlan(dir);
  if (!plan) return "a migração ainda não tem plano";
  if (scope === "page") {
    const row = plan.pages.find((p) => normPath(p.path) === normPath(page ?? ""));
    return row ? [row.path] : `o plano não tem a página ${page ?? ""}`;
  }
  const active = readJson<Json>(join(dir, "migration.json"))?.activeMilestone;
  const m = loadMilestones(dir, defaultOutput(dir)).milestones.find((x) => x.id === active);
  if (!m) return "não há marco atual: meça uma página";
  return m.resolved.length ? m.resolved : `o marco ${m.id} não tem página no plano`;
}

/**
 * The command, from the migration's record only: the candidate is never taken from the request. `parity` is the page
 * loop's measurement for these pages (the recording when it holds them, production otherwise); `cache` is
 * `parity cache probe` on the candidate, over the same pages.
 */
export function measureArgs(
  dir: string,
  kind: MeasureKind,
  pages: string[],
): string[] | { refused: string } {
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const plan = loadPlan(dir);
  if (!plan) return { refused: "a migração ainda não tem plano" };
  const page = pages.join(",");
  const out = ["--output", readingsDir(dir)];
  if (kind === "cache") {
    const cand = candidateOf(state);
    if (!cand) return { refused: "a migração não tem endereço de candidata registrado" };
    return ["cache", "probe", "--url", cand, "--urls", page, ...out, "--json"];
  }
  const step = planStep(
    {
      ...{
        do: "run",
        step: "measure",
        page,
        round: 0,
        cards: [],
        refs: [],
        isolation: "",
        attempt: 0,
      },
      ...{ reason: "asked by hand", facts: {}, deferred: [] },
    },
    { dir, state, plan, page, cards: [], rows: [], events: [], branch: null },
  );
  if (!("parity" in step) || !step.parity[0]) {
    const why = "person" in step ? step.person : "inconclusive" in step ? step.inconclusive : "";
    return { refused: `a medição não tem como rodar: ${why}` };
  }
  return [...step.parity[0], ...out];
}

/** Why it cannot start now, or null. Said in the hub's words, with who holds what. */
export function measureRefusal(
  dir: string,
  pages: string[],
  now: number,
  capacity: CapacityReport,
): string | null {
  const asked = new Set(pages.map(normPath));
  const held = (loadPlan(dir)?.pages ?? []).filter(
    (p) => asked.has(normPath(p.path)) && p.claim && !isExpired(p.claim, now),
  );
  if (held.length)
    return `o loop da página está em ${held.map((p) => `${p.path} (${p.claim?.by})`).join(", ")}: uma medição agora correria junto com a dele. Peça de novo quando ele terminar`;
  if (capacityExitCode(capacity) !== 0)
    return `a máquina não tem folga para mais uma medição agora: ${capacity.advice}`;
  return null;
}

export interface MeasureAsk {
  id: string;
  kind: MeasureKind;
  scope: MeasureScope;
  pages: string[];
  /** Who asked: the signed-in person, or `admin` (the admin token). */
  by: string;
}

/** Runs it and records the reading. Throws nothing: a crash is a `failed` reading with its reason. */
export async function measureNow(
  dir: string,
  ask: MeasureAsk,
  args: string[],
  parity: PageLoopDeps["parity"],
  signal: AbortSignal,
): Promise<Json> {
  const { id, kind, by } = ask;
  emitEvent(dir, "measure-now-start", { ...ask });
  const out = readingsDir(dir);
  const before = new Set(listRuns(out).map((r) => r.id));
  let end: Json;
  try {
    const r = await parity(args, signal);
    // By id, not by time: the run this command left, and no other.
    const run = listRuns(out).find((x) => !before.has(x.id));
    const report = run && readJson<Json>(run.reportPath);
    const tail = `${r.out}\n${r.err ?? ""}`.trim().slice(-300);
    const findings = Array.isArray(report?.issues) ? report.issues.length : undefined;
    if (signal.aborted) end = { outcome: "stopped" };
    else if (!run || !report)
      end = { outcome: "failed", reason: `exit ${r.exit}, no report: ${tail}` };
    else if (kind === "cache")
      // 2: could not probe; 3: the request ceiling cut it short; 4: a deploy changed the candidate mid-probe.
      // Its `verdict.score` is not a parity score (`commands/cache-gap.md`): never shown as one.
      end =
        r.exit === 2 || r.exit === 3 || r.exit === 4
          ? { outcome: "inconclusive", runId: run.id, findings, reason: `exit ${r.exit}: ${tail}` }
          : { outcome: "measured", runId: run.id, findings };
    else {
      const v = report.verdict;
      end =
        !v || v.status === "inconclusive" || typeof v.score !== "number"
          ? {
              outcome: "inconclusive",
              runId: run.id,
              findings,
              reason: `run ${run.id} could not judge`,
            }
          : { outcome: "measured", runId: run.id, score: v.score, findings };
    }
  } catch (e) {
    end = { outcome: signal.aborted ? "stopped" : "failed", reason: (e as Error).message };
  }
  const rec = { id, kind, by, ...end };
  emitEvent(dir, "measure-now-end", rec);
  return rec;
}

/** The last asks, newest first, for the screen. A start with no end that is not running here was cut off. */
export function measureView(dir: string, running: string | undefined, limit = 5): Json[] {
  const events = readEvents(dir);
  const ends = new Map(events.filter((e) => e.type === "measure-now-end").map((e) => [e.id, e]));
  return events
    .filter((e) => e.type === "measure-now-start")
    .slice(-limit)
    .reverse()
    .map((s) => {
      const e = ends.get(s.id);
      const { type: _s, ...ask } = s;
      if (e) {
        const { type: _e, ts, ...end } = e;
        return { ...ask, ...end, endedAt: ts };
      }
      return {
        ...ask,
        ...(s.id === running
          ? { running: true }
          : { outcome: "stopped", reason: "the hub stopped before it ended" }),
      };
    });
}

/** The run directory of one recorded reading, from its end event: never from a path the request names. */
export function readingRun(dir: string, id: string): string | null {
  const e = readEvents(dir).find((x) => x.type === "measure-now-end" && x.id === id);
  const run = typeof e?.runId === "string" ? e.runId : "";
  return /^[\w.:-]+$/.test(run) ? join(readingsDir(dir), "runs", run) : null;
}

/**
 * The report's own images as data URIs. It is served sandboxed, and an opaque origin does not send the hub's
 * `SameSite=Strict` cookie: on a hub with a sign-in each image asked for by path would be refused.
 */
export const inlineImages = (html: string, run: string) =>
  html.replace(/(<img\b[^>]*?\ssrc=")([^":]+\.(png|jpe?g|webp))"/g, (all, head, src, ext) => {
    const file = resolve(run, src);
    return file.startsWith(run + sep) && existsSync(file)
      ? `${head}data:image/${ext === "jpg" ? "jpeg" : ext};base64,${readFileSync(file).toString("base64")}"`
      : all;
  });

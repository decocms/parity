import { scenarioById, type Scenario } from "../../engine/scenarios.ts";
import type { CheckResult, Issue, PageCapture } from "../../types/schema.ts";
import type { CheckContext } from "../index.ts";
import { type PagePair, pairCaptures } from "./pairing.ts";

export interface ScenarioPair extends PagePair {
  scenario: Scenario;
}

/**
 * Prod × cand pairs of the scenario pass, for the scenarios a check is about. `null` when the
 * run captured no scenario at all — the caller says "nothing compared", never "pass".
 */
export function scenarioPairs(
  ctx: CheckContext,
  wants: (s: Scenario) => boolean,
): { pairs: ScenarioPair[]; captured: boolean; orphans: number; requested: string[] } {
  // What the run asked for, of the scenarios this check is about: lets "requested but every capture
  // failed" say so instead of reading as "not requested".
  const requested = (ctx.scenarioRequested ?? []).filter((id) => {
    const s = scenarioById(id);
    return !!s && wants(s);
  });
  const pages = ctx.scenarioPages ?? [];
  if (pages.length === 0) return { pairs: [], captured: false, orphans: 0, requested };
  const relevant = (p: PageCapture) => {
    const s = p.scenario ? scenarioById(p.scenario) : undefined;
    return !!s && wants(s);
  };
  const { pairs, orphansProd, orphansCand } = pairCaptures(
    pages.filter((p) => p.side === "prod" && relevant(p)),
    pages.filter((p) => p.side === "cand" && relevant(p)),
  );
  return {
    pairs: pairs.map((pair) => ({ ...pair, scenario: scenarioById(pair.prod.scenario as string) as Scenario })),
    captured: true,
    orphans: orphansProd.length + orphansCand.length,
    requested,
  };
}

/** A side that did not answer, or whose probe could not read, is not evidence about the migration. */
export function unread(p: PageCapture): string | null {
  if (!p.status) return "page never answered";
  if (p.scenarioProbe?.error) return p.scenarioProbe.error;
  return null;
}

export function skipped(name: string, start: number, summary: string): CheckResult {
  return { name, status: "skipped", severity: "medium", durationMs: Date.now() - start, summary, issues: [] };
}

/**
 * Pass only when something was judged: `judged === 0` with captures present is a `warn` that says
 * nothing was compared (every pair unread), never a silent pass.
 */
export function finish(
  name: string,
  start: number,
  issues: Issue[],
  judged: number,
  unjudged: string[],
  what: string,
): CheckResult {
  const live = issues.filter((i) => !i.inconclusive);
  const status: CheckResult["status"] =
    judged === 0
      ? "warn"
      : live.some((i) => i.severity === "high" || i.severity === "critical")
        ? "fail"
        : live.length
          ? "warn"
          : "pass";
  const summary =
    judged === 0
      ? `nothing compared: ${unjudged.length} ${what} pair(s), none readable on both sides`
      : `${judged} ${what} pair(s) judged, ${live.length} finding(s)${unjudged.length ? `, ${unjudged.length} not judged` : ""}`;
  return {
    name,
    status,
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues,
    data: { judged, unjudged },
  };
}

export const NO_SCENARIO = "nothing compared: the run captured no scenario (pass --scenario, see `parity scenarios`)";

/**
 * No pair to judge. Requested-but-not-captured (every capture of the scenario failed or never
 * answered on one side) is a `warn` naming the scenarios, never a quiet skip that reads as "not
 * asked": on a real store a prod that never fires `load` would otherwise hide the whole scenario.
 */
export function noPairs(name: string, start: number, requested: string[], notRequested: string): CheckResult {
  if (requested.length === 0) return skipped(name, start, notRequested);
  return {
    name,
    status: "warn",
    severity: "medium",
    durationMs: Date.now() - start,
    summary: `nothing compared: ${requested.join(", ")} requested, but no prod × cand pair was captured (failed captures are listed in report.json scenarioRun)`,
    issues: [],
    data: { judged: 0, unjudged: requested },
  };
}

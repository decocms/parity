import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SCENARIOS, scenarioById } from "../engine/scenarios.ts";
import { discoverRuns } from "../storage/fs.ts";

/**
 * The cockpit's scenario matrix: pages × scenarios of the newest run that captured any
 * (`report.json` `scenarioRun`). Read-only, from files the run left on disk.
 *
 * One rule decides every cell: **a cell is green only when a pair was captured on both sides,
 * readable, and judged with no finding.** Never measured, captured on one side only, unreadable,
 * or left unjudged by the check that owns the scenario — each is its own state with its reason,
 * shown grey or amber, never green. A matrix that greened its holes would tell the owner the
 * in-app arrival works on pages nobody opened.
 */

export type CellState = "pass" | "fail" | "warn" | "inconclusive" | "not-measured";

export interface ScenarioCellFinding {
  id: string;
  check: string;
  severity: string;
  summary: string;
  details?: string;
  inconclusive?: boolean;
}

export interface ScenarioCell {
  state: CellState;
  /** Why a cell is not green when it has no finding (not measured, unreadable, unjudged). */
  reason?: string;
  findings: ScenarioCellFinding[];
  prod?: { status: number; finalUrl: string; shot?: string; error?: string };
  cand?: { status: number; finalUrl: string; shot?: string; error?: string };
}

export interface ScenarioMatrix {
  /** `null` when no run captured a scenario: the screen explains how to get one. */
  run: { id: string; timestamp: string; prodUrl?: string; candUrl?: string } | null;
  skippedReason?: string;
  scenarios: Array<{ id: string; label: string; kind: string }>;
  /** Page keys (`/p/x::mobile`), the rows. */
  pages: string[];
  /** `cells[page][scenario]`. */
  cells: Record<string, Record<string, ScenarioCell>>;
  /** Automated scenarios this run did not ask for: coverage nobody measured, listed, not hidden. */
  notRun: Array<{ id: string; label: string }>;
  /** Device-only scenarios: a guided checklist, never a cell. */
  deviceOnly: Array<{ id: string; label: string }>;
  counts: Record<CellState, number>;
}

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
type Raw = Record<string, any>;

const SCENARIO_CHECKS = new Set([
  "scenario-page-health",
  "inapp-arrival",
  "slow-network-ux",
  "reduced-motion-respect",
  "returning-visit",
]);

/** `/p/x::mobile::slow-3g` → page `/p/x::mobile`, scenario `slow-3g`. */
function splitKey(key: string, scenario: string): string {
  const suffix = `::${scenario}`;
  return key.endsWith(suffix) ? key.slice(0, -suffix.length) : key;
}

function newestScenarioRun(dir: string, output: string): { id: string; path: string; r: Raw } | null {
  for (const { id, reportPath } of discoverRuns(dir, output).slice(0, 30)) {
    try {
      const r = JSON.parse(readFileSync(reportPath, "utf8")) as Raw;
      if (r?.scenarioRun) return { id, path: reportPath, r };
    } catch {
      /* torn or foreign report: skip it, an older one may still answer */
    }
  }
  return null;
}

const EMPTY_COUNTS = (): Record<CellState, number> => ({ pass: 0, fail: 0, warn: 0, inconclusive: 0, "not-measured": 0 });

export function scenarioMatrix(dir: string, output: string): ScenarioMatrix {
  const deviceOnly = SCENARIOS.filter((s) => s.manualOnly).map((s) => ({ id: s.id, label: s.label }));
  const hit = newestScenarioRun(dir, output);
  if (!hit) {
    return {
      run: null,
      scenarios: [],
      pages: [],
      cells: {},
      notRun: SCENARIOS.filter((s) => !s.manualOnly).map((s) => ({ id: s.id, label: s.label })),
      deviceOnly,
      counts: EMPTY_COUNTS(),
    };
  }
  const { r, id } = hit;
  const sr = r.scenarioRun as Raw;
  const requested: string[] = Array.isArray(sr.requested) ? sr.requested : [];
  const scenarios = requested.map((sid) => {
    const s = scenarioById(sid);
    return { id: sid, label: s?.label ?? sid, kind: s?.kind ?? "unknown" };
  });

  // Captures by page × scenario × side.
  type Cap = { status: number; finalUrl: string; shot?: string; error?: string };
  const caps = new Map<string, { prod?: Cap; cand?: Cap }>();
  const pages = new Set<string>();
  for (const c of (sr.captures ?? []) as Raw[]) {
    if (typeof c?.scenario !== "string" || typeof c?.key !== "string") continue;
    const page = splitKey(c.key, c.scenario);
    pages.add(page);
    const k = `${page}\u0000${c.scenario}`;
    const slot = caps.get(k) ?? {};
    slot[c.side as "prod" | "cand"] = {
      status: Number(c.status) || 0,
      finalUrl: String(c.finalUrl ?? ""),
      ...(c.screenshotPath ? { shot: basename(String(c.screenshotPath)) } : {}),
      ...(c.error ? { error: String(c.error) } : {}),
    };
    caps.set(k, slot);
  }

  // Findings and "not judged" notes of the scenario checks, by the pair key they carry.
  const findings = new Map<string, ScenarioCellFinding[]>();
  for (const i of (r.issues ?? []) as Raw[]) {
    if (!SCENARIO_CHECKS.has(i?.check) || typeof i?.page !== "string") continue;
    const list = findings.get(i.page) ?? [];
    list.push({
      id: String(i.id),
      check: String(i.check),
      severity: String(i.severity),
      summary: String(i.summary),
      ...(i.details ? { details: String(i.details) } : {}),
      ...(i.inconclusive ? { inconclusive: true } : {}),
    });
    findings.set(i.page, list);
  }
  const unjudged = new Map<string, string>();
  for (const c of (r.checks ?? []) as Raw[]) {
    // `scenario-page-health` judges every readable pair; the scenario-specific checks are the ones
    // whose "not judged" means the scenario's own question went unanswered.
    if (!SCENARIO_CHECKS.has(c?.name) || c.name === "scenario-page-health") continue;
    for (const note of (c.data?.unjudged ?? []) as unknown[]) {
      if (typeof note !== "string") continue;
      const m = /^(\S+) \((.*)\)$/.exec(note);
      if (m?.[1]) unjudged.set(m[1], `${c.name}: ${m[2]}`);
    }
  }

  const counts = EMPTY_COUNTS();
  const cells: ScenarioMatrix["cells"] = {};
  const pageList = [...pages].sort();
  for (const page of pageList) {
    cells[page] = {};
    for (const s of scenarios) {
      const slot = caps.get(`${page}\u0000${s.id}`) ?? {};
      const key = `${page}::${s.id}`;
      const fs = findings.get(key) ?? [];
      const cell: ScenarioCell = { state: "not-measured", findings: fs, ...slot };
      const live = fs.filter((f) => !f.inconclusive);
      if (!slot.prod || !slot.cand) {
        cell.reason = `não capturado ${!slot.prod && !slot.cand ? "nos dois lados" : !slot.prod ? "na prod" : "na candidata"}`;
      } else if (slot.prod.error || slot.cand.error || !slot.prod.status || !slot.cand.status) {
        cell.reason = slot.prod.error ?? slot.cand.error ?? "a página não respondeu";
      } else if (live.some((f) => f.severity === "high" || f.severity === "critical")) {
        cell.state = "fail";
      } else if (live.length) {
        cell.state = "warn";
      } else if (fs.length) {
        cell.state = "inconclusive";
        cell.reason = fs[0]?.summary;
      } else if (unjudged.has(key)) {
        cell.state = "inconclusive";
        cell.reason = unjudged.get(key);
      } else {
        cell.state = "pass";
      }
      counts[cell.state]++;
      cells[page][s.id] = cell;
    }
  }

  return {
    run: { id, timestamp: String(r.timestamp ?? ""), prodUrl: r.prodUrl, candUrl: r.candUrl },
    ...(sr.skippedReason ? { skippedReason: String(sr.skippedReason) } : {}),
    scenarios,
    pages: pageList,
    cells,
    notRun: SCENARIOS.filter((s) => !s.manualOnly && !requested.includes(s.id)).map((s) => ({ id: s.id, label: s.label })),
    deviceOnly,
    counts,
  };
}

/**
 * A scenario screenshot of one run, only by a name that run's `scenarioRun` lists. Nothing else on
 * disk is reachable through this: an id or name that is not in the report answers null.
 */
export function scenarioShot(dir: string, output: string, runId: string, name: string): Buffer | null {
  if (!/^scenario-[\w.-]+\.png$/.test(name)) return null;
  const run = discoverRuns(dir, output).find((r) => r.id === runId);
  if (!run) return null;
  try {
    const r = JSON.parse(readFileSync(run.reportPath, "utf8")) as Raw;
    const listed = ((r.scenarioRun?.captures ?? []) as Raw[]).some(
      (c) => typeof c?.screenshotPath === "string" && basename(c.screenshotPath) === name,
    );
    if (!listed) return null;
    return readFileSync(join(dirname(run.reportPath), "screenshots", name));
  } catch {
    return null;
  }
}

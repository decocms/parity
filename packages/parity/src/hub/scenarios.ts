import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SCENARIO_OWNERS, isJudged } from "../checks/lib/scenario-owners.ts";
import { SCENARIOS, scenarioById } from "../engine/scenarios.ts";
import { discoverRuns, listRuns } from "../storage/fs.ts";
import { readEvents } from "./data.ts";
import { readingsDir } from "./measure-now.ts";

/**
 * The cockpit's scenario matrix: pages × scenarios of the newest run that captured any
 * (`report.json` `scenarioRun`), in the migration's output or in `.parity/readings/` (a "Testar agora" of the
 * Cenários screen, or the go-live's own pass). Read-only, from files the run left on disk.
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

/** One scenario run on record, for the screen's list: newest first. */
export interface ScenarioRunRef {
  id: string;
  timestamp: string;
  /** `reading`: asked in the hub; `go-live`: the go-live's own pass; `run`: a `parity run --scenario` of the migration. */
  from: "reading" | "go-live" | "run";
  by?: string;
  /** The commit the candidate served, when the hub knew it. */
  commit?: string;
  scenarios: string[];
  /** A run the hub asked for whose report cannot be read: said, never replaced by an older one that reads. */
  unreadable?: string;
}

export interface ScenarioMatrix {
  /** `null` when no run captured a scenario: the screen offers to test now. */
  run: (ScenarioRunRef & { prodUrl?: string; candUrl?: string }) | null;
  runs: ScenarioRunRef[];
  /**
   * Every automated scenario of the registry, in its order: what the screen offers to test, run or not. `unchecked`:
   * no check judges it yet, so "Testar agora" leaves it out and, asked by name, it only says the page opened.
   */
  automated: Array<{ id: string; label: string; kind: string; unchecked?: true }>;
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

export const SCENARIO_CHECKS: ReadonlySet<string> = new Set(Object.keys(SCENARIO_OWNERS));

/** The cell of a scenario no check judges, when both sides opened: all that is known is that they opened. */
export const ONLY_OPENED = "só a abertura da página foi verificada: ainda não há verificação para este cenário";

/** `/p/x::mobile::slow-3g` → page `/p/x::mobile`, scenario `slow-3g`. */
function splitKey(key: string, scenario: string): string {
  const suffix = `::${scenario}`;
  return key.endsWith(suffix) ? key.slice(0, -suffix.length) : key;
}

/** Every run that may hold a scenario pass: the migration's, and the readings the hub took itself. */
const candidates = (dir: string, output: string) => [
  ...discoverRuns(dir, output).slice(0, 30),
  ...listRuns(readingsDir(dir)).slice(0, 30),
];

/**
 * The scenario runs on record, newest first. A torn or foreign report of the migration's output is skipped (most
 * are not scenario runs), but one the hub asked for as a scenario pass stays listed as unreadable: skipping it would
 * show an older pass as the latest word on a candidate that has changed since.
 */
function scenarioRuns(dir: string, output: string): Array<{ ref: ScenarioRunRef; r?: Raw; path: string }> {
  const asked = new Map<string, Pick<ScenarioRunRef, "from" | "by" | "commit" | "scenarios">>();
  const starts = new Map<unknown, Raw>();
  // A test that failed before leaving a readable run (`measureNow`'s `failed`, with no `runId` when the command left
  // no folder): still the latest word, or the older pass under it would read as the newest on a changed candidate.
  const failed: Array<{ ref: ScenarioRunRef; path: string }> = [];
  for (const e of readEvents(dir) as Raw[]) {
    if (e.type === "measure-now-start") starts.set(e.id, e);
    if (e.type === "measure-now-end" && e.kind === "scenarios") {
      const s = starts.get(e.id);
      const who = {
        from: "reading" as const,
        by: String(e.by ?? ""),
        ...(typeof s?.commit === "string" ? { commit: s.commit } : {}),
        scenarios: Array.isArray(s?.scenarios) ? s.scenarios : [],
      };
      if (typeof e.runId === "string") asked.set(e.runId, who);
      else if (e.outcome === "failed")
        failed.push({
          ref: { id: String(e.id), timestamp: String(e.ts ?? ""), ...who, unreadable: "o teste falhou antes de deixar um relatório" },
          path: "",
        });
    }
    if (e.type === "golive-source" && e.reading?.source === "scenarios" && typeof e.reading.ref === "string")
      asked.set(e.reading.ref, { from: "go-live", scenarios: [] });
  }
  const out: Array<{ ref: ScenarioRunRef; r?: Raw; path: string }> = [...failed];
  for (const { id, reportPath, timestamp } of candidates(dir, output)) {
    const known = asked.get(id);
    let r: Raw | undefined;
    try {
      r = JSON.parse(readFileSync(reportPath, "utf8")) as Raw;
    } catch {
      r = undefined;
    }
    const base = { id, timestamp: String(r?.timestamp ?? timestamp), from: known?.from ?? ("run" as const) };
    const extra = { ...(known?.by ? { by: known.by } : {}), ...(known?.commit ? { commit: known.commit } : {}) };
    if (r?.scenarioRun) {
      const requested = Array.isArray(r.scenarioRun.requested) ? r.scenarioRun.requested.map(String) : [];
      out.push({ ref: { ...base, ...extra, scenarios: requested }, r, path: reportPath });
    } else if (known)
      out.push({
        ref: { ...base, ...extra, scenarios: known.scenarios, unreadable: r ? "o relatório não tem a passada de cenários" : "o relatório não pôde ser lido" },
        path: reportPath,
      });
  }
  return out.sort((a, b) => b.ref.timestamp.localeCompare(a.ref.timestamp));
}

const EMPTY_COUNTS = (): Record<CellState, number> => ({ pass: 0, fail: 0, warn: 0, inconclusive: 0, "not-measured": 0 });

/** The newest scenario run, or the one `runId` names (the screen's list). */
export function scenarioMatrix(dir: string, output: string, runId?: string): ScenarioMatrix {
  const deviceOnly = SCENARIOS.filter((s) => s.manualOnly).map((s) => ({ id: s.id, label: s.label }));
  const automated = SCENARIOS.filter((s) => !s.manualOnly).map((s) => ({
    ...{ id: s.id, label: s.label, kind: s.kind },
    ...(isJudged(s) ? {} : { unchecked: true as const }),
  }));
  const all = scenarioRuns(dir, output);
  const runs = all.map((x) => x.ref);
  const hit = runId ? all.find((x) => x.ref.id === runId) : all[0];
  if (!hit?.r) {
    return {
      run: hit ? hit.ref : null,
      runs,
      automated,
      scenarios: [],
      pages: [],
      cells: {},
      notRun: SCENARIOS.filter((s) => !s.manualOnly).map((s) => ({ id: s.id, label: s.label })),
      deviceOnly,
      counts: EMPTY_COUNTS(),
    };
  }
  const { r } = hit;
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

  const judgedIds = new Set(SCENARIOS.filter((s) => isJudged(s)).map((s) => s.id));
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
      } else if (!judgedIds.has(s.id)) {
        cell.state = "inconclusive";
        cell.reason = ONLY_OPENED;
      } else {
        cell.state = "pass";
      }
      counts[cell.state]++;
      cells[page][s.id] = cell;
    }
  }

  return {
    run: { ...hit.ref, prodUrl: r.prodUrl, candUrl: r.candUrl },
    runs,
    automated,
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
  const run = candidates(dir, output).find((r) => r.id === runId);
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

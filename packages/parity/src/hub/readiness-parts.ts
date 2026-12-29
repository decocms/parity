import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { type CoveragePlan, type CoverageRow, type CoverageRun, loadCoverage, sourcesText } from "../migrate/coverage.ts";
import type { MigrationPlan } from "../migrate/plan.ts";
import { measureComponents, planRows } from "../migrate/progress.ts";
import type { SiteIndex } from "../migrate/site-index.ts";
import type { ScoreOfRecord } from "../migrate/score.ts";
import { discoverRuns } from "../storage/fs.ts";
import { readJson } from "./data.ts";

/**
 * The pieces of `readiness` that read a run report, shared by the migration reader
 * (`hub/readiness.ts`) and the standalone one (`qa/readiness.ts`). Moved here unchanged so the
 * two cannot drift on what "login works" or "perf is clean" means.
 */
export type ReadinessStatus = "pass" | "fail" | "unknown";
export interface ReadinessItem {
  id: string;
  label: string;
  status: ReadinessStatus;
  detail: string;
  /** A path the reader can open (report.json, a file in .parity). */
  evidence?: string;
  /** Where the cockpit sends the reader: `card:<id>`, `page:<path>`, `run:<id>`, `components`, `questions`. */
  link?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
export type RawRun = Record<string, any>;
export const OPEN = new Set(["todo", "in_progress", "in_review", "deferred"]);
const PERF_CHECKS = ["web-vitals", "cache-coverage", "network-summary-delta"];

export type Runs = Array<{ id: string; path: string; r: RawRun }>;

/** The newest `max` run reports, wherever the orchestrator wrote them (`discoverRuns`), not only `<output>/runs`. */
export function recentRuns(dir: string, output: string, max = 20): Runs {
  const out: Runs = [];
  for (const { id, reportPath } of discoverRuns(dir, output)) {
    const r = readJson<RawRun>(reportPath);
    if (r) out.push({ id, path: reportPath, r });
    if (out.length >= max) break;
  }
  return out;
}

/** Newest run in which `pick` finds a reading; a run that did not exercise the flow is skipped, not read as a pass. */
function newestReading<T>(runs: Runs, pick: (r: RawRun) => T | null) {
  for (const run of runs) {
    const v = pick(run.r);
    if (v) return { run, v };
  }
  return null;
}

function flowStep(r: RawRun, flow: string, step: string): { status: string; note?: string } | null {
  for (const f of r.flowCaptures ?? []) {
    if (f.flow !== flow || f.side !== "cand") continue;
    const s = (f.steps ?? []).find((x: { name: string }) => x.name === step);
    if (s && s.status !== "skipped") return s;
  }
  return null;
}

/** A candidate capture of `flow` whose steps were all skipped: its first step, or null. */
function skippedRun(r: RawRun, flow: string): { name?: string; note?: string } | null {
  for (const f of r.flowCaptures ?? []) {
    if (f.flow !== flow || f.side !== "cand") continue;
    const steps = (f.steps ?? []) as Array<{ name?: string; status?: string; note?: string }>;
    if (steps.length && steps.every((x) => x.status === "skipped")) return { name: steps[0]?.name, note: steps[0]?.note };
  }
  return null;
}

/** login / checkout-to-Pix: one named step of one flow, on the candidate, in the newest run that exercised it. */
export function flowReading(full: Runs, id: string, label: string, flow: string, step: string, never: string): ReadinessItem {
  const hit = newestReading(full, (r) => flowStep(r, flow, step));
  if (!hit) {
    // "Never ran" is wrong when the flow ran and skipped every step (no product in stock, a cart
    // that never seeded): the owner would rerun it unchanged. Say what it skipped. Still unknown.
    const ran = newestReading(full, (r) => skippedRun(r, flow));
    if (ran)
      return {
        id,
        label,
        status: "unknown",
        detail: `o fluxo ${flow} rodou na candidata (run ${ran.run.id}), mas todos os passos foram pulados${ran.v.name ? ` (primeiro: ${ran.v.name}${ran.v.note ? `: ${String(ran.v.note).slice(0, 80)}` : ""})` : ""}: ${step} não foi testado`,
        evidence: ran.run.path,
        link: `run:${ran.run.id}`,
      };
    return { id, label, status: "unknown", detail: never };
  }
  const ok = hit.v.status === "ok";
  return { id, label, status: ok ? "pass" : "fail", detail: `${step} ${ok ? "ok" : "falhou"} na candidata (run ${hit.run.id})${hit.v.note && !ok ? `: ${hit.v.note}` : ""}`, evidence: hit.run.path, link: `run:${hit.run.id}` };
}

/** Every non-skipped step of the newest reading of the purchase journey must be ok. */
export function journeyReading(full: Runs): ReadinessItem {
  const hit = newestReading(full, (r) => {
    const steps = (r.flowCaptures ?? []).filter((f: RawRun) => f.flow === "purchase-journey" && f.side === "cand").flatMap((f: RawRun) => f.steps ?? []).filter((x: RawRun) => x.status !== "skipped");
    return steps.length ? steps : null;
  });
  const bad = hit?.v.find((x: RawRun) => x.status !== "ok");
  return !hit
    ? { id: "purchase-journey", label: "Jornada de compra funciona na candidata", status: "unknown", detail: "a jornada de compra nunca rodou na candidata (parity run, fluxo purchase-journey)" }
    : { id: "purchase-journey", label: "Jornada de compra funciona na candidata", status: bad ? "fail" : "pass", detail: bad ? `passo ${bad.name} falhou (run ${hit.run.id})` : `${hit.v.length} passos ok (run ${hit.run.id})`, evidence: hit.run.path, link: `run:${hit.run.id}` };
}

/** Perf regressions: judged by the newest run that judged any perf check on a deployed cand, plus open perf cards. */
export function perfReading(full: Runs, perfCards: Array<{ id?: string; title: string }>, label: string): ReadinessItem {
  const perf = newestReading(full, (r) => {
    const judged = (r.checks ?? []).filter((c: RawRun) => PERF_CHECKS.includes(c.name) && c.status !== "skipped");
    return judged.length ? judged : null;
  });
  if (!perf && !perfCards.length) return { id: "perf", label, status: "unknown", detail: "performance não foi julgada (candidata local, ou nenhuma medição)" };
  const live = (perf?.v ?? []).flatMap((c: RawRun) => (c.issues ?? []).filter((i: RawRun) => !i.inconclusive));
  const n = live.length + perfCards.length;
  return { id: "perf", label, status: n ? "fail" : "pass", detail: n ? `${live.length} achado(s) no relatório, ${perfCards.length} card(s) perf abertos` : `${perf?.v.length} checks de perf julgados (run ${perf?.run.id}), 0 regressões`, evidence: perf?.run.path, link: perfCards[0] ? `card:${perfCards[0].id ?? perfCards[0].title}` : perf ? `run:${perf.run.id}` : undefined };
}

const LISTED = 5;
const gapWhy = (r: CoverageRow) =>
  r.state === "unseen"
    ? "nunca comparada"
    : r.gap?.side
      ? `só ${r.gap.side}`
      : r.gap?.viewports?.length
        ? `faltam viewports: ${r.gap.viewports.join(", ")}`
        : "parcial";

/**
 * Every plan page compared on both sides, on every viewport, in one run — or waived by the owner
 * with a reason. `fail`, not `unknown`, on an empty inventory: "nothing was compared" is the answer
 * a go-live gate is most tempted to read as clean, and the issue's rule is that it blocks.
 * Route coverage (site-index routes beyond the plan) is shown and blocks only when the migration
 * set `coverage.minRoutes` (a 0..1 ratio in migration.json): a crawl queues thousands of PDPs, and
 * requiring every one by default would make the gate unreachable rather than honest.
 */
export function coverageItem(
  dir: string,
  output: string,
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  state: Record<string, any> | null,
  pages?: string[],
  /** Standalone QA: the pages come from qa.json, not from a migration plan, and only its runs count. */
  standalone?: { plan: CoveragePlan; keep: (r: CoverageRun) => boolean; unresolved?: string[] },
): ReadinessItem {
  const label = pages ? "Páginas do marco comparadas nos dois lados" : "Páginas do plano comparadas nos dois lados";
  const c = loadCoverage(dir, output, standalone?.plan, standalone?.keep);
  const rows = pages ? c.pages.rows.filter((r) => pages.includes(r.path)) : c.pages.rows;
  // Standalone: a milestone page the qa.json does not list (or a milestone entry that did not
  // resolve) is not in the rows, and filtering it out would read the rest as the whole milestone.
  // Name it; it can only make the item worse, never pass.
  const missing = standalone
    ? [
        ...(pages ?? []).filter((p) => !c.pages.rows.some((r) => r.path === p)),
        ...(standalone.unresolved ?? []),
      ]
    : [];
  const missingText = missing.length
    ? `${missing.length} página(s) do marco fora do qa.json (nunca comparadas): ${missing.slice(0, LISTED).join(", ")}${missing.length > LISTED ? `, e mais ${missing.length - LISTED}` : ""} (parity qa init --pages)`
    : "";
  const withMissing = (item: ReadinessItem): ReadinessItem =>
    missing.length ? { ...item, status: "fail", detail: `${missingText} · ${item.detail}` } : item;
  if (!rows.length)
    return withMissing({
      id: "coverage",
      label,
      status: "fail",
      detail: pages
        ? "nada comparado: nenhuma página do marco está no plano"
        : standalone
          ? "nada comparado: o qa.json não lista páginas (parity qa init --pages)"
          : "nada comparado: o plano não tem páginas (parity plan)",
    });
  // Zero reports read is its own reading: "N pages never compared" would blame the pages for runs
  // the walk did not find. Still `fail`: nothing compared never opens the gate.
  if (!c.runs)
    return withMissing({ id: "coverage", label, status: "fail", detail: `nada comparado: nenhum relatório de run desta prod foi lido (${sourcesText(c, "em", true)})`, link: "coverage" });
  const covered = rows.filter((r) => r.state === "covered").length;
  const waived = rows.filter((r) => r.waived).length;
  const open = rows.filter((r) => r.state !== "covered" && !r.waived);
  const min = typeof state?.coverage?.minRoutes === "number" ? state.coverage.minRoutes : null;
  const rt = c.routes;
  const ratio = rt?.total ? rt.covered / rt.total : null;
  const routeText = rt?.total
    ? `rotas do mapa: ${rt.covered} de ${rt.total} comparadas${min !== null ? ` (mínimo ${Math.round(min * 100)}%)` : ""}`
    : min !== null
      ? `mínimo de rotas ${Math.round(min * 100)}% definido, mas nenhuma rota no mapa do site: nada comparado`
      : "";
  const routesFail = min !== null && (ratio === null || ratio < min);
  const parts = [
    open.length
      ? `${open.length} de ${rows.length} página(s) sem cobertura: ${open.slice(0, LISTED).map((r) => `${r.path} (${gapWhy(r)})`).join(", ")}${open.length > LISTED ? `, e mais ${open.length - LISTED}` : ""}`
      : `${covered} de ${rows.length} páginas cobertas nos dois lados`,
    waived ? `${waived} dispensada(s) pelo dono` : "",
    routeText,
    `de ${c.runs} relatório(s) de run (${sourcesText(c, "em")})`,
  ].filter(Boolean);
  const first = open[0];
  return withMissing({
    id: "coverage",
    label,
    status: open.length || routesFail ? "fail" : "pass",
    detail: parts.join(" · "),
    link: first ? `page:${first.path}` : "coverage",
  });
}


const DECIDED = new Set(["as-is", "upgrade", "skipped", "vanished"]);

/** Components in use verified identical (≥ `min`%), on the plan's pages or on the milestone's. */
export function componentsReading(plan: MigrationPlan | null, pages: string[] | undefined, min: number): ReadinessItem {
  const names = new Set((plan?.pages ?? []).filter((p) => !pages || pages.includes(p.path)).flatMap((p) => p.components ?? []));
  const m = plan ? measureComponents(planRows(pages ? { components: plan.components.filter((c) => names.has(c.name)), pages: plan.pages.filter((p) => pages.includes(p.path)) } : plan)) : null;
  if (!m || m.identicalPct === null) {
    return { id: "components", label: `Componentes em uso idênticos (≥ ${min}%)`, status: "unknown", detail: m ? "nenhum componente em uso: sem régua" : "sem plano de migração", link: "components" };
  }
  return { id: "components", label: `Componentes em uso idênticos (≥ ${min}%)`, status: m.identicalPct >= min ? "pass" : "fail", detail: `${m.segments.identical} de ${m.inUse} em uso medidos idênticos (${m.identicalPct}%)${m.inconclusive ? ` · ${m.inconclusive} inconclusivo(s): a medição rodou e não conseguiu comparar (veja a nota do componente)` : ""}`, link: "components" };
}

/** Site index complete and every legacy candidate decided in the plan. */
export function siteIndexReading(plan: MigrationPlan | null, idx: SiteIndex | null, label: string): ReadinessItem {
  if (!idx) return { id: "site-index", label, status: "unknown", detail: "o crawl do site nunca rodou (parity site-index)", link: "components" };
  if (!idx.complete) {
    return { id: "site-index", label, status: "fail", detail: `crawl incompleto: ${Object.keys(idx.pages).length} de ${idx.queue.length} páginas lidas`, link: "components" };
  }
  const status = new Map((plan?.components ?? []).map((c) => [c.name, c.status]));
  const undecided = idx.legacyCandidates.filter((n) => !DECIDED.has(status.get(n) ?? ""));
  return { id: "site-index", label, status: undecided.length ? "fail" : "pass", detail: undecided.length ? `${undecided.length} de ${idx.legacyCandidates.length} candidatos a legado sem decisão: ${undecided.slice(0, 3).join(", ")}` : `${idx.legacyCandidates.length} candidatos a legado, todos decididos`, link: "components" };
}

/** The measured half of the score item: what the score of record says against `target`. */
export function scoreReading(sor: ScoreOfRecord, target: number, label: string, o: { standalone?: boolean } = {}): ReadinessItem {
  if (!sor.measured) return { id: "score", label, status: "unknown", detail: "nenhuma medição de fechamento ainda (nem run completo contra a prod do plano)" };
  // Standalone QA declares no closing measurement: saying "not declared" there reads as a missed step.
  const which = sor.declared || o.standalone ? `run ${sor.runId}` : `run ${sor.runId}, não é uma medição de fechamento declarada`;
  const at = { evidence: sor.path, link: `run:${sor.runId}` };
  if (sor.score === null) {
    const why = !sor.status
      ? `a última medição (${which}) não terminou: o relatório não tem veredito`
      : `a última medição (${which}) foi inconclusiva: não mediu o bastante`;
    return { id: "score", label, status: "unknown", detail: why, ...at };
  }
  return { id: "score", label, status: sor.score >= target ? "pass" : "fail", detail: `${sor.score} de meta ${target} (${which})`, ...at };
}

/**
 * Evidence is for a reader on another machine (the hub is remote): paths are shown from the target
 * repo's root, never as this host's absolute ones. One that escapes the repo keeps only its file name.
 */
export function evidenceShown(dir: string): (p: string) => string {
  const root = dirname(resolve(dir));
  return (p) => {
    if (!isAbsolute(p)) return p;
    const rel = relative(root, p);
    return rel.startsWith("..") || isAbsolute(rel) ? basename(p) : rel;
  };
}

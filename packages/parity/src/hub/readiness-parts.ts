import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { type CoveragePlan, type CoverageRow, type CoverageRun, hostOf, loadCoverage, sourcesText } from "../migrate/coverage.ts";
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
  /**
   * A stable name for `detail` where the sentence names a command or a file. The cockpit says it in plain words
   * by this code and keeps `detail` one click away; the CLI prints `detail`. Absent = show `detail` as it is.
   */
  code?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
export type RawRun = Record<string, any>;
export const OPEN = new Set(["todo", "in_progress", "in_review", "deferred"]);
const PERF_CHECKS = ["cache-coverage", "network-summary-delta"];
/** The Core Web Vitals checks: `web-vitals-mobile` / `web-vitals-desktop` (checks/web-vitals.ts). */
const isVitals = (name: unknown) => typeof name === "string" && (name === "web-vitals" || name.startsWith("web-vitals-"));
const isPerfCheck = (c: RawRun) => isVitals(c.name) || PERF_CHECKS.includes(c.name);
/**
 * A check that judged something: not skipped, and not one that counted and compared nothing
 * (`compared: 0`, "nothing compared": `checks/lib/counts.ts`). ABSENT counts mean the check does not
 * count (cache-coverage), which is not "nothing compared".
 */
const judgedCheck = (c: RawRun) => c.status !== "skipped" && c.compared !== 0;
/** A candidate on this machine or the LAN: its vitals measure a dev server, not the site that ships. */
// Kept equal to qa/readiness.ts `LOCAL` (that module imports this one, so it cannot be imported here).
const LOCAL_HOST = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1?\]|\[f[cd][0-9a-f:]*\]|\[fe80[0-9a-f:]*\]|0\.0\.0\.0|169\.254\.\d+\.\d+|.+\.local|host\.docker\.internal)$/;
const isLocalHost = (u: unknown): boolean => {
  try {
    return typeof u === "string" && LOCAL_HOST.test(new URL(u).hostname);
  } catch {
    return false;
  }
};
const whyNot = (c: RawRun) => `${c.name}${c.summary ? ` (${String(c.summary).slice(0, 60)})` : ""}`;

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
    return { id, label, status: "unknown", detail: never, code: `${id}-never` };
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
    ? { id: "purchase-journey", label: "Jornada de compra funciona na candidata", status: "unknown", detail: "a jornada de compra nunca rodou na candidata (parity run, fluxo purchase-journey)", code: "purchase-journey-never" }
    : { id: "purchase-journey", label: "Jornada de compra funciona na candidata", status: bad ? "fail" : "pass", detail: bad ? `passo ${bad.name} falhou (run ${hit.run.id})` : `${hit.v.length} passos ok (run ${hit.run.id})`, evidence: hit.run.path, link: `run:${hit.run.id}` };
}

/**
 * Perf regressions: judged by the newest run that judged any perf check on a deployed cand, plus open
 * perf cards. A skipped check, or one that compared nothing, is not a judgement and never counts as one.
 * A pass needs the Core Web Vitals judged: the request/cache checks say the candidate is no heavier, not
 * that it is no slower, so a run whose vitals check judged nothing is `unknown`, however clean the rest.
 * A live finding still fails without it.
 */
export function perfReading(full: Runs, perfCards: Array<{ id?: string; title: string }>, label: string): ReadinessItem {
  const perfOf = (r: RawRun): RawRun[] => (r.checks ?? []).filter(isPerfCheck);
  // Findings come from the newest run that judged ANY perf check: a regression there fails, whatever
  // older runs said.
  const perf = newestReading(full, (r) => {
    const judged = perfOf(r).filter(judgedCheck);
    return judged.length ? judged : null;
  });
  if (!perf && !perfCards.length) {
    const seen = newestReading(full, (r) => (perfOf(r).length ? perfOf(r) : null));
    return { id: "perf", label, status: "unknown", detail: seen ? `performance não foi julgada: nenhum check de perf julgou algo no run ${seen.run.id} (pulados: ${seen.v.map(whyNot).join("; ")})` : "performance não foi julgada (candidata local, ou nenhuma medição)", evidence: seen?.run.path, link: seen ? `run:${seen.run.id}` : undefined };
  }
  const live = (perf?.v ?? []).flatMap((c: RawRun) => (c.issues ?? []).filter((i: RawRun) => !i.inconclusive));
  const n = live.length + perfCards.length;
  const evidence = perf?.run.path;
  const link = perfCards[0] ? `card:${perfCards[0].id ?? perfCards[0].title}` : perf ? `run:${perf.run.id}` : undefined;
  if (n) return { id: "perf", label, status: "fail", detail: `${live.length} achado(s) no relatório, ${perfCards.length} card(s) perf abertos`, evidence, link };
  // A pass needs the Core Web Vitals judged on a deployed candidate, read from the newest run that
  // judged them (a newer run that only judged requests/cache does not hide an older clean vitals
  // reading). Request and cache checks say the candidate is no heavier, not that it is no slower; a
  // dev server's timings say nothing about the site that ships.
  // Same pair as the newest perf run, and a real pair: an older run of another preview, or an A/A
  // (prod x prod) run that passes trivially, must not vouch for the candidate under test.
  const pair = perf ? { prod: hostOf(perf.run.r.prodUrl), cand: hostOf(perf.run.r.candUrl) } : null;
  const vitals = newestReading(full, (r) => {
    if (isLocalHost(r.candUrl)) return null;
    const prod = hostOf(r.prodUrl);
    const cand = hostOf(r.candUrl);
    if (prod && cand && prod === cand) return null;
    if (pair && (prod !== pair.prod || cand !== pair.cand)) return null;
    const judged = perfOf(r).filter((c) => isVitals(c.name) && judgedCheck(c));
    return judged.length ? judged : null;
  });
  const judgedNames = (perf?.v ?? []).map((c: RawRun) => c.name).join(", ");
  const skipped = perf ? perfOf(perf.run.r).filter((c) => !judgedCheck(c)) : [];
  const skippedText = skipped.length ? `; não julgados: ${skipped.map(whyNot).join("; ")}` : "";
  if (!vitals) {
    const local = perf && isLocalHost(perf.run.r.candUrl);
    return { id: "perf", label, status: "unknown", detail: local ? `os Web Vitals do run ${perf?.run.id} foram medidos numa candidata local (${String(perf?.run.r.candUrl)}): não dizem nada do site publicado` : `os Web Vitals não foram julgados em nenhum run (o mais novo com perf, ${perf?.run.id}: julgados ${judgedNames}${skippedText}); sem vitals, os outros checks limpos não provam que a candidata não ficou mais lenta`, evidence, link };
  }
  const same = vitals.run.id === perf?.run.id;
  return { id: "perf", label, status: "pass", detail: `${perf?.v.length} checks de perf julgados (run ${perf?.run.id}), 0 regressões${same ? "" : ` · Web Vitals do run ${vitals.run.id}`}${skipped.length ? ` · julgados: ${judgedNames}${skippedText}` : ""}`, evidence, link };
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
      ...(pages || standalone ? {} : { code: "plan-no-pages" }),
    });
  // Zero reports read is its own reading: "N pages never compared" would blame the pages for runs
  // the walk did not find. Still `fail`: nothing compared never opens the gate.
  if (!c.runs)
    return withMissing({ id: "coverage", label, status: "fail", detail: `nada comparado: nenhum relatório de run desta prod foi lido (${sourcesText(c, "em", true)})`, link: "coverage", code: "no-runs" });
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
  if (!idx) return { id: "site-index", label, status: "unknown", detail: "o crawl do site nunca rodou (parity site-index)", link: "components", code: "site-index-never" };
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
  const base = `${sor.score} de meta ${target} (${which})`;
  const band = sor.band;
  const flips = band?.flipping ?? [];
  // The run's own band (diff/score-band.ts) is shown, never a verdict. It cannot tell a fix from a
  // flake: a check that went fail -> pass while the migration converged, or skipped -> pass after a
  // `--flows none` fix loop, counts as "flipping", and `spread` mixes progress with noise, so a
  // closing run 97 vs a target of 95 after 80/86/91 would read as "unstable" and never close. The
  // false pass that motivated reading it (a band inflated by an inconclusive run scored 0) is fixed
  // where the band is built: storage/fs.ts no longer counts inconclusive runs as comparable.
  if (band && band.priorRuns > 0 && (flips.length || band.spread >= 3)) {
    const names = flips.map((f) => `${f.name} (${f.statuses.join("/")})`).join(", ");
    const note = `spread ${band.spread} nos últimos ${band.priorRuns + 1} runs comparáveis${names ? `; mudaram entre runs: ${names}` : ""}`;
    return { id: "score", label, status: sor.score >= target ? "pass" : "fail", detail: `${base} · ${note}`, ...at };
  }
  return { id: "score", label, status: sor.score >= target ? "pass" : "fail", detail: base, ...at };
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

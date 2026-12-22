import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type CoverageRow, loadCoverage, sourcesText } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { measureComponents, planRows } from "../migrate/progress.ts";
import { loadSiteIndex } from "../migrate/site-index.ts";
import { discoverRuns } from "../storage/fs.ts";
import { scoreOfRecord } from "../migrate/score.ts";
import { llmFeatureHealth } from "../llm/usage.ts";
import { defaultOutput, readEvents, readJson, readJsonl, readQuestions } from "./data.ts";
import { manualReadinessItem } from "../qa/manual.ts";
import { parseQueue } from "./queue.ts";
import { queueOf } from "./queue-overlay.ts";

/**
 * Go-live readiness: every item is read from a file the run left on disk, never from an agent's
 * word. Two rules the whole file hangs on:
 * - `unknown` (never measured, nothing to read) is its own state and NEVER counts as a pass: a
 *   store with no runs and an empty queue is "not ready", not "nothing wrong".
 * - `ready` needs every item `pass`. Each item's detail carries the number it judged, so a pass
 *   that compared nothing cannot print as one.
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
export interface Readiness {
  ready: boolean;
  checkedAt: string;
  items: ReadinessItem[];
}
export interface ReadinessOptions {
  output?: string;
  /** Verified-identical share of in-use components required. Default 90. */
  minIdentical?: number;
  now?: Date;
  /**
   * Scope to a milestone: plan page PATHS and flow names. Judged scoped: components on those
   * pages, open cards filed on them, the named flows. Everything else stays and is marked
   * site-wide in its label (score, drift...), so a milestone never reads as the whole site.
   */
  pages?: string[];
  flows?: string[];
}

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
type RawRun = Record<string, any>;
const OPEN = new Set(["todo", "in_progress", "in_review", "deferred"]);
const DECIDED = new Set(["as-is", "upgrade", "skipped", "vanished"]);
const PERF_CHECKS = ["web-vitals", "cache-coverage", "network-summary-delta"];

/** The newest `max` run reports, wherever the orchestrator wrote them (`discoverRuns`), not only `<output>/runs`. */
function recentRuns(dir: string, output: string, max = 20) {
  const out: Array<{ id: string; path: string; r: RawRun }> = [];
  for (const { id, reportPath } of discoverRuns(dir, output)) {
    const r = readJson<RawRun>(reportPath);
    if (r) out.push({ id, path: reportPath, r });
    if (out.length >= max) break;
  }
  return out;
}

/** Newest run in which `pick` finds a reading; a run that did not exercise the flow is skipped, not read as a pass. */
function newestReading<T>(runs: ReturnType<typeof recentRuns>, pick: (r: RawRun) => T | null) {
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
// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
function coverageItem(dir: string, output: string, state: Record<string, any> | null, pages?: string[]): ReadinessItem {
  const label = pages ? "Páginas do marco comparadas nos dois lados" : "Páginas do plano comparadas nos dois lados";
  const c = loadCoverage(dir, output);
  const rows = pages ? c.pages.rows.filter((r) => pages.includes(r.path)) : c.pages.rows;
  if (!rows.length)
    return { id: "coverage", label, status: "fail", detail: pages ? "nada comparado: nenhuma página do marco está no plano" : "nada comparado: o plano não tem páginas (parity plan)" };
  // Zero reports read is its own reading: "N pages never compared" would blame the pages for runs
  // the walk did not find. Still `fail`: nothing compared never opens the gate.
  if (!c.runs)
    return { id: "coverage", label, status: "fail", detail: `nada comparado: nenhum relatório de run desta prod foi lido (${sourcesText(c, "em", true)})`, link: "coverage" };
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
  return {
    id: "coverage",
    label,
    status: open.length || routesFail ? "fail" : "pass",
    detail: parts.join(" · "),
    link: first ? `page:${first.path}` : "coverage",
  };
}

export function readiness(dir: string, opts: ReadinessOptions = {}): Readiness {
  const output = opts.output ?? defaultOutput(dir);
  const min = opts.minIdentical ?? 90;
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  const queue = parseQueue(queueOf(dir, state));
  const runs = recentRuns(dir, output);
  const full = runs.filter((x) => !x.r.partial);
  const items: ReadinessItem[] = [];
  const add = (i: ReadinessItem) => items.push(i);

  const scoped = opts.pages !== undefined || opts.flows !== undefined;
  const siteWide = (label: string) => (scoped ? `${label} (site-wide)` : label);

  // 1. score
  const target = state?.parity?.target;
  // The score of record (#816): the orchestrator's declared closing run, else the newest full
  // paired run against prod, flagged. A run without a verdict or an inconclusive one IS that
  // measurement and it did not finish: unknown, never a silent fall-back to an older run's number.
  const sor = scoreOfRecord(dir, output);
  const label = siteWide("Score na meta");
  if (typeof target !== "number") {
    add({ id: "score", label, status: "unknown", detail: "parity.target não está no estado da migração" });
  } else if (!sor.measured) {
    add({ id: "score", label, status: "unknown", detail: "nenhuma medição de fechamento ainda (nem run completo contra a prod do plano)" });
  } else {
    const which = sor.declared ? `run ${sor.runId}` : `run ${sor.runId}, não é uma medição de fechamento declarada`;
    const at = { evidence: sor.path, link: `run:${sor.runId}` };
    if (sor.score === null) {
      const why = !sor.status
        ? `a última medição (${which}) não terminou: o relatório não tem veredito`
        : `a última medição (${which}) foi inconclusiva: não mediu o bastante`;
      add({ id: "score", label, status: "unknown", detail: why, ...at });
    } else {
      add({ id: "score", label, status: sor.score >= target ? "pass" : "fail", detail: `${sor.score} de meta ${target} (${which})`, ...at });
    }
  }

  // 2. open high/critical cards
  const onScope = (c: { page?: string }) => !opts.pages || (c.page !== undefined && opts.pages.includes(c.page));
  const hot = queue.filter((c) => OPEN.has(c.status) && (c.severity === "high" || c.severity === "critical") && onScope(c));
  if (!state) add({ id: "cards", label: opts.pages ? "Nenhum card alto/crítico aberto nas páginas do marco" : "Nenhum card alto/crítico aberto", status: "unknown", detail: "sem migration.json: nada a ler" });
  else {
    const first = hot[0];
    add({ id: "cards", label: opts.pages ? "Nenhum card alto/crítico aberto nas páginas do marco" : "Nenhum card alto/crítico aberto", status: hot.length ? "fail" : "pass", detail: hot.length ? `${hot.length} aberto(s): ${first?.title.slice(0, 90)}` : `0 abertos de ${queue.length} cards`, link: first ? `card:${first.id ?? first.component ?? first.title}` : undefined });
  }

  // 3. login and 4. checkout-to-Pix on cand
  const flowItem = (id: string, label: string, flow: string, step: string, never: string) => {
    const hit = newestReading(full, (r) => flowStep(r, flow, step));
    if (!hit) return add({ id, label, status: "unknown", detail: never });
    const ok = hit.v.status === "ok";
    add({ id, label, status: ok ? "pass" : "fail", detail: `${step} ${ok ? "ok" : "falhou"} na candidata (run ${hit.run.id})${hit.v.note && !ok ? `: ${hit.v.note}` : ""}`, evidence: hit.run.path, link: `run:${hit.run.id}` });
  };
  const wants = (f: string) => !opts.flows || opts.flows.includes(f);
  if (wants("login")) flowItem("login", "Login funciona na candidata", "login", "verify-account-area", "o teste de login nunca rodou (rode parity run com o fluxo login e credenciais)");
  if (wants("checkout")) flowItem("checkout", "Checkout até o Pix funciona", "checkout", "select-payment", "o teste de checkout nunca rodou (parity sweep, fluxo checkout)");
  // Only a milestone names this one: every non-skipped step of the newest reading must be ok.
  if (opts.flows?.includes("purchase-journey")) {
    const hit = newestReading(full, (r) => {
      const steps = (r.flowCaptures ?? []).filter((f: RawRun) => f.flow === "purchase-journey" && f.side === "cand").flatMap((f: RawRun) => f.steps ?? []).filter((x: RawRun) => x.status !== "skipped");
      return steps.length ? steps : null;
    });
    const bad = hit?.v.find((x: RawRun) => x.status !== "ok");
    add(!hit
      ? { id: "purchase-journey", label: "Jornada de compra funciona na candidata", status: "unknown", detail: "a jornada de compra nunca rodou na candidata (parity run, fluxo purchase-journey)" }
      : { id: "purchase-journey", label: "Jornada de compra funciona na candidata", status: bad ? "fail" : "pass", detail: bad ? `passo ${bad.name} falhou (run ${hit.run.id})` : `${hit.v.length} passos ok (run ${hit.run.id})`, evidence: hit.run.path, link: `run:${hit.run.id}` });
  }

  // 5. components verified identical
  const plan = loadPlan(dir);
  const names = new Set((plan?.pages ?? []).filter((p) => !opts.pages || opts.pages.includes(p.path)).flatMap((p) => p.components ?? []));
  const m = plan ? measureComponents(planRows(opts.pages ? { components: plan.components.filter((c) => names.has(c.name)), pages: plan.pages.filter((p) => opts.pages?.includes(p.path)) } : plan)) : null;
  if (!m || m.identicalPct === null) {
    add({ id: "components", label: `Componentes em uso idênticos (≥ ${min}%)`, status: "unknown", detail: m ? "nenhum componente em uso: sem régua" : "sem plano de migração", link: "components" });
  } else {
    add({ id: "components", label: `Componentes em uso idênticos (≥ ${min}%)`, status: m.identicalPct >= min ? "pass" : "fail", detail: `${m.segments.identical} de ${m.inUse} em uso medidos idênticos (${m.identicalPct}%)${m.inconclusive ? ` · ${m.inconclusive} inconclusivo(s): a medição rodou e não conseguiu comparar (veja a nota do componente)` : ""}`, link: "components" });
  }

  // 6. site index complete, legacy candidates decided
  const idx = loadSiteIndex(dir);
  if (!idx) add({ id: "site-index", label: siteWide("Mapa do site completo e legados decididos"), status: "unknown", detail: "o crawl do site nunca rodou (parity site-index)", link: "components" });
  else if (!idx.complete) {
    add({ id: "site-index", label: siteWide("Mapa do site completo e legados decididos"), status: "fail", detail: `crawl incompleto: ${Object.keys(idx.pages).length} de ${idx.queue.length} páginas lidas`, link: "components" });
  } else {
    const status = new Map((plan?.components ?? []).map((c) => [c.name, c.status]));
    const undecided = idx.legacyCandidates.filter((n) => !DECIDED.has(status.get(n) ?? ""));
    add({ id: "site-index", label: siteWide("Mapa do site completo e legados decididos"), status: undecided.length ? "fail" : "pass", detail: undecided.length ? `${undecided.length} de ${idx.legacyCandidates.length} candidatos a legado sem decisão: ${undecided.slice(0, 3).join(", ")}` : `${idx.legacyCandidates.length} candidatos a legado, todos decididos`, link: "components" });
  }

  // 6b. coverage (#810): a score over a thin sample must not read as done.
  add(coverageItem(dir, output, state, opts.pages));

  // 7. qa-sweep (a run with the sweep-only `adversarial` flow) and its open findings
  const sweep = full.find((x) => (x.r.flows ?? []).includes("adversarial"));
  const sweepOpen = queue.filter((c) => OPEN.has(c.status) && /sweep/i.test(`${c.id ?? ""} ${c.from ?? ""}`));
  add(!sweep
    ? { id: "qa-sweep", label: siteWide("qa-sweep rodou sem achado aberto"), status: "unknown", detail: "nenhum sweep rodou ainda" }
    : { id: "qa-sweep", label: siteWide("qa-sweep rodou sem achado aberto"), status: sweepOpen.length ? "fail" : "pass", detail: sweepOpen.length ? `${sweepOpen.length} achado(s) do sweep abertos: ${sweepOpen[0]?.title.slice(0, 80)}` : `sweep ${sweep.id}, 0 achados abertos`, evidence: sweep.path, link: sweepOpen[0] ? `card:${sweepOpen[0].id ?? sweepOpen[0].title}` : `run:${sweep.id}` });

  // 8. perf regressions: judged by the newest run that judged any perf check on a deployed cand
  const perf = newestReading(full, (r) => {
    const judged = (r.checks ?? []).filter((c: RawRun) => PERF_CHECKS.includes(c.name) && c.status !== "skipped");
    return judged.length ? judged : null;
  });
  const perfCards = queue.filter((c) => OPEN.has(c.status) && c.kind === "perf");
  if (!perf && !perfCards.length) add({ id: "perf", label: siteWide("Sem regressão de performance aberta"), status: "unknown", detail: "performance não foi julgada (candidata local, ou nenhuma medição)" });
  else {
    const live = (perf?.v ?? []).flatMap((c: RawRun) => (c.issues ?? []).filter((i: RawRun) => !i.inconclusive));
    const n = live.length + perfCards.length;
    add({ id: "perf", label: siteWide("Sem regressão de performance aberta"), status: n ? "fail" : "pass", detail: n ? `${live.length} achado(s) no relatório, ${perfCards.length} card(s) perf abertos` : `${perf?.v.length} checks de perf julgados (run ${perf?.run.id}), 0 regressões`, evidence: perf?.run.path, link: perfCards[0] ? `card:${perfCards[0].id ?? perfCards[0].title}` : perf ? `run:${perf.run.id}` : undefined });
  }

  // 9. parked questions
  const open = readQuestions(dir).filter((q) => q.status === "open");
  add({ id: "questions", label: siteWide("Nenhuma pergunta parada"), status: open.length ? "fail" : "pass", detail: open.length ? `${open.length} pergunta(s) esperando você` : "0 perguntas abertas", link: "questions" });
  // Device checklist (`parity qa manual`): opt-in, so absent until someone starts one; once started,
  // pending cases keep it `unknown` and a failed one fails it (src/qa/manual.ts).
  const manual = manualReadinessItem(dir);
  if (manual) add({ ...manual, label: siteWide(manual.label) });
  // Features do LLM que ficaram mudas: sem o ledger (nunca houve chamada) não há o que julgar, e o
  // item não aparece; com ele, uma sequência de `empty`/erro é falha, não "sem achado".
  const llmFile = join(dir, "llm-usage.jsonl");
  if (existsSync(llmFile)) {
    const quiet = llmFeatureHealth(readJsonl(llmFile));
    add({
      id: "llm-features",
      label: siteWide("Features do LLM respondem"),
      status: quiet.length ? "fail" : "pass",
      detail: quiet.length
        ? `sem resposta nas últimas chamadas: ${quiet.map((q) => `${q.feature} (${q.run} seguidas: ${q.empty} vazias, ${q.errors} erros${q.lastError ? `; ${q.lastError.slice(0, 70)}` : ""})`).join("; ")} — um plano sem essas respostas fica mais pobre sem aviso (parity usage)`
        : "nenhuma feature com sequência de chamadas vazias ou com erro",
      evidence: llmFile,
    });
  }

  // 9b. merges the route policy never judged: the merge guard could not read a verdict. Only a MERGED PR
  // counts (`pr-merged`, written by queue sync), and a later ok route-check for it clears the item.
  // Shown only when it happened: an absent item is "nothing unenforced", never a pass the run earned.
  const evs = readEvents(dir);
  const merged = new Set(evs.filter((e) => e.type === "pr-merged").map((e) => String(e.pr)));
  const unenforced = new Map<string, string | undefined>();
  for (const e of evs) {
    if (e.type === "route-check-unenforced") unenforced.set(String(e.pr), typeof e.note === "string" ? e.note : undefined);
    else if (e.type === "route-check" && e.verdict === "ok") unenforced.delete(String(e.pr));
  }
  const entered = [...unenforced].filter(([n]) => merged.has(n));
  if (entered.length)
    add({ id: "route-unenforced", label: siteWide("Merges sem route check"), status: "fail", detail: `entraram sem a política de rota avaliada: ${entered.map(([n, note]) => `#${n}${note ? ` (${note})` : ""}`).join(", ")}` });

  // 10. source drift reconciled since the last measurement
  const reports = (() => {
    try {
      return readdirSync(dir).filter((f) => /^source-drift-.+\.md$/.test(f));
    } catch {
      return [];
    }
  })();
  const newest = reports.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t)[0];
  const lastRunAt = sor.measured && existsSync(sor.path) ? statSync(sor.path).mtimeMs : 0;
  const drift = (status: ReadinessStatus, detail: string): ReadinessItem => ({ id: "drift", label: siteWide("Drift da origem reconciliado"), status, detail, evidence: newest && join(dir, newest.f) });
  if (state?.source?.kind === "live-only") add(drift("unknown", "origem live-only: não há repositório para medir drift"));
  else if (!newest) add(drift("unknown", "parity drift nunca foi reportado (sem source-drift-*.md)"));
  else add(drift(newest.t >= lastRunAt ? "pass" : "fail", newest.t >= lastRunAt ? `relatório ${newest.f} é posterior à última medição` : `${newest.f} é anterior à última medição: rever o drift`));

  // Evidence is for a reader on another machine (the hub is remote): paths are shown from the target
  // repo's root, never as this host's absolute ones. One that escapes the repo keeps only its file name.
  const root = dirname(resolve(dir));
  const shown = (p: string) => {
    if (!isAbsolute(p)) return p;
    const rel = relative(root, p);
    return rel.startsWith("..") || isAbsolute(rel) ? basename(p) : rel;
  };
  const shownItems = items.map((i) => (i.evidence ? { ...i, evidence: shown(i.evidence) } : i));

  return { ready: shownItems.every((i) => i.status === "pass"), checkedAt: (opts.now ?? new Date()).toISOString(), items: shownItems };
}

/** 0 ready, 1 something fails, 2 nothing fails but some item could not be judged. */
export const readinessExit = (r: Readiness): 0 | 1 | 2 =>
  r.ready ? 0 : r.items.some((i) => i.status === "fail") ? 1 : 2;

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { belowTarget, groupsSaid, targetScoreOf } from "../migrate/milestones.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { loadSiteIndex } from "../migrate/site-index.ts";
import { GO_LIVE_NOTES } from "../migrate/state-layout.ts";
import { standaloneContext } from "../qa/mode.ts";
import { standaloneGate, standaloneReadiness } from "../qa/readiness.ts";
import { interruptedFlows } from "../qa/runs.ts";
import { scoreOfRecord } from "../migrate/score.ts";
import { llmFeatureHealth } from "../llm/usage.ts";
import { defaultOutput, readEvents, readJson, readJsonl, readQuestions } from "./data.ts";
import { checklistReadinessItem, cutoverReadinessItem } from "../qa/checklist.ts";
import { capabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { parseQueue } from "./queue.ts";
import { queueOf } from "./queue-overlay.ts";
import {
  OPEN,
  type ReadinessItem,
  type ReadinessStatus,
  componentsReading,
  coverageItem,
  evidenceShown,
  flowReading,
  journeyReading,
  perfReading,
  recentRuns,
  scoreReading,
  siteIndexReading,
} from "./readiness-parts.ts";
import { targetOf } from "./router-input.ts";

/**
 * Go-live readiness: every item is read from a file the run left on disk, never from an agent's
 * word. Two rules the whole file hangs on:
 * - `unknown` (never measured, nothing to read) is its own state and NEVER counts as a pass: a
 *   store with no runs and an empty queue is "not ready", not "nothing wrong".
 * - `ready` needs every item `pass`. Each item's detail carries the number it judged, so a pass
 *   that compared nothing cannot print as one.
 */
export interface Readiness {
  ready: boolean;
  checkedAt: string;
  items: ReadinessItem[];
  /**
   * The items the QA profile (standalone, `qa/readiness.ts`) or the capability registry turned off,
   * each with its reason. Absent in a migration with nothing off. An excluded item is never in `items` and never a pass.
   */
  excluded?: ExcludedItem[];
  /**
   * What can only be verified while the site switches over (the checklist's `cutover` section).
   * Reported apart and never part of `ready`, unless asked with `cutover: true`: then it is an item.
   */
  cutover?: Pick<ReadinessItem, "status" | "detail">;
  /**
   * Only with `cutover: true` and nothing to judge: says that no cutover item was noted, so a gate
   * that compared nothing does not read as one that passed. Never part of `ready`.
   */
  cutoverNote?: string;
  /** Standalone QA only: the profile and site kind this reading was judged under. */
  standalone?: {
    profile: string;
    site?: string;
    /** The parity output dir the runs were read from. */
    output: string;
    /** A second output dir that also holds this site's runs and was not read (`--output` picks one). */
    alsoFound?: string;
    /** Set when qa.json could not be read: nothing was judged, the one item says why. */
    error?: string;
  };
}
export interface ExcludedItem {
  id: string;
  label: string;
  reason: string;
}
export interface ReadinessOptions {
  output?: string;
  /** Verified-identical share of in-use components required. Default 90. */
  minIdentical?: number;
  now?: Date;
  /** Judge the cutover items too: the gate for `done`, not for entering go-live. */
  cutover?: boolean;
  /**
   * Scope to a milestone: plan page PATHS and flow names. Judged scoped: components on those
   * pages, open cards filed on them, the named flows. Everything else stays and is marked
   * site-wide in its label (score, drift...), so a milestone never reads as the whole site.
   */
  pages?: string[];
  flows?: string[];
  /**
   * Standalone QA only: milestone entries that did not resolve to a qa.json page (a path it does not
   * list, or a kind that needs a plan). They are reported by `coverage`, never dropped. A migration
   * ignores this option.
   */
  unresolvedPages?: string[];
  /**
   * `output` was resolved by the caller (the hub always passes one), not chosen by the user. In
   * standalone QA the reader then picks the dir holding this site's newest run, as the CLI does.
   * A migration ignores this option.
   */
  outputIsDefault?: boolean;
}

export function readiness(dir: string, opts: ReadinessOptions = {}): Readiness {
  const r = withoutOffCapabilities(dir, () => judged(dir, opts), opts.now);
  const noted = cutoverReadinessItem(dir);
  const unmoved = opts.cutover ? unmovedNotesItem(dir) : null;
  // Both are read: one note moved and done says nothing about the ones left in migration.json. A
  // checklist failure stays a failure; anything else waits for the notes.
  const cutover = noted && unmoved ? { ...(noted.status === "fail" ? noted : unmoved), detail: `${noted.detail}; ${unmoved.detail}` } : (noted ?? unmoved);
  if (!cutover) return opts.cutover ? { ...r, cutoverNote: "nenhum item da virada foi anotado: nada foi conferido aqui" } : r;
  if (!opts.cutover) return { ...r, cutover: { status: cutover.status, detail: cutover.detail } };
  const item = { ...cutover, evidence: cutover.evidence && evidenceShown(dir)(cutover.evidence) };
  return { ...r, ready: r.ready && cutover.status === "pass", items: [...r.items, item] };
}

/** Move the items of a capability that is off to `excluded`: they neither pass nor hold `ready` back. */
function withoutOffCapabilities(dir: string, judge: () => Readiness, now = new Date()): Readiness {
  let off: ReturnType<typeof capabilitiesOff>;
  try {
    off = capabilitiesOff(dir);
  } catch (e) {
    // What applies is not known, so nothing can be judged: one `unknown` item, as for a broken qa.json.
    // The hub shows it to other machines, so the file is named relative to `dir`.
    const item: ReadinessItem = { id: "capabilities", label: "Registro de capacidades legível", status: "unknown", detail: (e as Error).message.replace(join(dir, "/"), "") };
    return { ready: false, checkedAt: now.toISOString(), items: [item] };
  }
  const r = judge();
  const reasonOf = (i: ReadinessItem) => {
    const o = offOwner(off, "readiness", i.id);
    return o && `capacidade ${o.capability} desligada: ${o.reason}`;
  };
  const excluded = r.items.flatMap((i) => {
    const reason = reasonOf(i);
    return reason ? [{ id: i.id, label: i.label, reason }] : [];
  });
  if (!excluded.length) return r;
  const items = r.items.filter((i) => !reasonOf(i));
  const ready = r.standalone ? standaloneGate(items) : items.every((i) => i.status === "pass");
  return { ...r, ready, items, excluded: [...(r.excluded ?? []), ...excluded] };
}

/**
 * Go-live notes that never reached the checklist: older runs kept them in migration.json, under a key
 * nothing reads. Without this the gate for `done` passes over them. A migration.json that does not
 * parse may hold them too, so it is `unknown`, not "no notes".
 */
function unmovedNotesItem(dir: string): ReadinessItem | null {
  const file = join(dir, "migration.json");
  if (!existsSync(file)) return null;
  const item = (detail: string): ReadinessItem => ({ id: "cutover", label: "Itens da virada verificados", status: "unknown", detail, evidence: file });
  const state = readJson<unknown>(file);
  if (!state || typeof state !== "object" || Array.isArray(state)) return item("migration.json ilegível: não dá para saber se há notas de go-live nele");
  const name = new RegExp(GO_LIVE_NOTES.pattern, "i");
  const left = Object.entries(state)
    .filter(([k]) => name.test(k))
    .map(([k, v]) => ({ k, n: typeof v === "string" ? Number(v.trim() !== "") : Object.keys(v ?? {}).length }))
    .filter(({ n }) => n > 0);
  if (!left.length) return null;
  const total = left.reduce((sum, { n }) => sum + n, 0);
  return item(`${total} nota(s) de go-live ainda em migration.json (${left.map(({ k }) => k).join(", ")}): mova cada uma com \`parity qa checklist add <id> --section cutover --label <o que verificar>\` e, depois de mover todas, apague a chave`);
}

function judged(dir: string, opts: ReadinessOptions): Readiness {
  // Standalone QA: no migration.json, a qa.json (valid or not: an invalid one is reported, never
  // skipped). A migration is never re-judged here, so everything below is exactly what it was
  // before `qa/` existed.
  const standalone = standaloneContext(dir);
  if (standalone) return standaloneReadiness(dir, standalone, opts);
  const output = opts.output ?? defaultOutput(dir);
  const min = opts.minIdentical ?? 90;
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  const queue = parseQueue(queueOf(dir, state));
  const runs = recentRuns(dir, output);
  const full = runs.filter((x) => !x.r.partial);
  const items: ReadinessItem[] = [];
  const add = (i: ReadinessItem) => items.push(i);

  const planned = loadPlan(dir)?.pages.filter((p) => p.status !== "skipped").map((p) => p.path) ?? [];
  const readings = pageScoresOfRecord(dir, output, planned);
  /**
   * The run's own number is over everything at once: a site at its target with a page short of one is not done. By the
   * rule and the readings the page loops stop on; a page no run compared is the `coverage` item's to say.
   */
  const pagesAtTarget = (item: ReadinessItem): ReadinessItem => {
    if (item.status !== "pass") return item;
    // Production was recorded again since these were measured: a pass against the old recording is none against the new.
    const stale = [...readings].filter(([, r]) => r.beforeRecording).map(([path]) => path);
    if (stale.length)
      return { ...item, status: "unknown", detail: `${item.detail} · ${stale.length} página(s) medida(s) na gravação anterior da loja, ainda não medida(s) de novo: ${stale.slice(0, 5).join(", ")}${stale.length > 5 ? `, e mais ${stale.length - 5}` : ""}` };
    const { milestones } = loadMilestones(dir, output);
    const short = [...readings].flatMap(([path, r]) => {
      const visual = targetOf(milestones, state ?? {}, path);
      return visual !== null && belowTarget(r, visual).length ? [`${path} (${groupsSaid(r.groups, visual)})`] : [];
    });
    return short.length
      ? { ...item, status: "fail", detail: `${item.detail} · ${short.length} página(s) abaixo da meta: ${short.slice(0, 5).join(", ")}${short.length > 5 ? `, e mais ${short.length - 5}` : ""}` }
      : item;
  };

  const scoped = opts.pages !== undefined || opts.flows !== undefined;
  const siteWide = (label: string) => (scoped ? `${label} (site-wide)` : label);

  // 1. score
  const target = state ? targetScoreOf(state) : null;
  // The score of record (#816): the orchestrator's declared closing run, else the newest full
  // paired run against prod, flagged. A run without a verdict or an inconclusive one IS that
  // measurement and it did not finish: unknown, never a silent fall-back to an older run's number.
  const sor = scoreOfRecord(dir, output);
  const label = siteWide("Score na meta");
  if (typeof target !== "number") {
    add({ id: "score", label, status: "unknown", detail: "parity.target não está no estado da migração", code: "no-target" });
  } else {
    add(pagesAtTarget(scoreReading(sor, target, label)));
  }

  // 1b. links still waiting for a page the plan never built: nothing may wait at go-live. Shown only when there are
  // some, and not for a milestone, whose links to a later one's pages wait by right.
  const waiting = scoped ? [] : [...new Set([...readings.values()].flatMap((r) => r.waiting ?? []))];
  if (waiting.length)
    add({ id: "waiting-links", label: "Nenhum link à espera de página", status: "fail", detail: `link(s) para página(s) ainda não migrada(s): ${waiting.join(", ")}` });

  const late: Array<{ page: string; urls: number }> = (!scoped && full.find((x) => x.r.seo?.sitemap)?.r.seo.sitemap.waiting) || [];
  if (late.length)
    add({ id: "waiting-sitemap", label: "Nenhuma URL do sitemap à espera de página", status: "fail", detail: `URLs do sitemap de prod que faltam, de página(s) não migrada(s) quando foram medidas: ${late.map((w) => `${w.page} (${w.urls})`).join(", ")}` });

  // 2. open high/critical cards
  const onScope = (c: { page?: string }) => !opts.pages || (c.page !== undefined && opts.pages.includes(c.page));
  const hot = queue.filter((c) => OPEN.has(c.status) && (c.severity === "high" || c.severity === "critical") && onScope(c));
  if (!state) add({ id: "cards", label: opts.pages ? "Nenhum card alto/crítico aberto nas páginas do marco" : "Nenhum card alto/crítico aberto", status: "unknown", detail: "sem migration.json: nada a ler" });
  else {
    const first = hot[0];
    add({ id: "cards", label: opts.pages ? "Nenhum card alto/crítico aberto nas páginas do marco" : "Nenhum card alto/crítico aberto", status: hot.length ? "fail" : "pass", detail: hot.length ? `${hot.length} aberto(s): ${first?.title.slice(0, 90)}` : `0 abertos de ${queue.length} cards`, link: first ? `card:${first.id ?? first.component ?? first.title}` : undefined });
  }

  // 3. login and 4. checkout-to-Pix on cand
  const flowItem = (id: string, label: string, flow: string, step: string, never: string) => add(flowReading(full, id, label, flow, step, never));
  const wants = (f: string) => !opts.flows || opts.flows.includes(f);
  if (wants("login")) flowItem("login", "Login funciona na candidata", "login", "verify-account-area", "o teste de login nunca rodou (rode parity run com o fluxo login e credenciais)");
  if (wants("checkout")) flowItem("checkout", "Checkout até o Pix funciona", "checkout", "select-payment", "o teste de checkout nunca rodou (parity sweep, fluxo checkout)");
  // Only a milestone names this one: every non-skipped step of the newest reading must be ok.
  if (opts.flows?.includes("purchase-journey")) add(journeyReading(full));

  // 5. components verified identical
  const plan = loadPlan(dir);
  add(componentsReading(plan, opts.pages, min));

  // 6. site index complete, legacy candidates decided
  add(siteIndexReading(plan, loadSiteIndex(dir), siteWide("Mapa do site completo e legados decididos")));

  // 6b. coverage (#810): a score over a thin sample must not read as done.
  add(coverageItem(dir, output, state, opts.pages));

  // 7. qa-sweep (a run with the sweep-only `adversarial` flow) and its open findings
  const sweep = full.find((x) => (x.r.flows ?? []).includes("adversarial"));
  const sweepOpen = queue.filter((c) => OPEN.has(c.status) && /sweep/i.test(`${c.id ?? ""} ${c.from ?? ""}`));
  // A sweep that did not finish (watchdog cut, a flow or probe that timed out) with no open card is
  // no reading: its empty queue means "nothing filed", not "nothing broke". An open card still fails.
  const sweepCut = sweep ? interruptedFlows(sweep.r) : [];
  add(!sweep
    ? { id: "qa-sweep", label: siteWide("qa-sweep rodou sem achado aberto"), status: "unknown", detail: "nenhum sweep rodou ainda", code: "sweep-never" }
    : !sweepOpen.length && sweepCut.length
      ? { id: "qa-sweep", label: siteWide("qa-sweep rodou sem achado aberto"), status: "unknown", detail: `o sweep ${sweep.id} não terminou: ${sweepCut.join(", ")}; 0 cards abertos não quer dizer que nada quebrou (rode o sweep de novo)`, evidence: sweep.path, link: `run:${sweep.id}` }
      : { id: "qa-sweep", label: siteWide("qa-sweep rodou sem achado aberto"), status: sweepOpen.length ? "fail" : "pass", detail: sweepOpen.length ? `${sweepOpen.length} achado(s) do sweep abertos: ${sweepOpen[0]?.title.slice(0, 80)}` : `sweep ${sweep.id}, 0 achados abertos`, evidence: sweep.path, link: sweepOpen[0] ? `card:${sweepOpen[0].id ?? sweepOpen[0].title}` : `run:${sweep.id}` });

  // 8. perf regressions: judged by the newest run that judged any perf check on a deployed cand
  const perfCards = queue.filter((c) => OPEN.has(c.status) && c.kind === "perf");
  add(perfReading(full, perfCards, siteWide("Sem regressão de performance aberta")));

  // 9. parked questions
  const open = readQuestions(dir).filter((q) => q.status === "open");
  add({ id: "questions", label: siteWide("Nenhuma pergunta parada"), status: open.length ? "fail" : "pass", detail: open.length ? `${open.length} pergunta(s) esperando você` : "0 perguntas abertas", link: "questions" });
  // The QA checklist (`parity qa checklist`): opt-in, so absent until someone starts one; once
  // started, open items keep it `unknown` and a failed one fails it (src/qa/checklist.ts).
  const manual = checklistReadinessItem(dir);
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
  const drift = (status: ReadinessStatus, detail: string, code?: string): ReadinessItem => ({ id: "drift", label: siteWide("Drift da origem reconciliado"), status, detail, evidence: newest && join(dir, newest.f), ...(code ? { code } : {}) });
  if (state?.source?.kind === "live-only") add(drift("unknown", "origem live-only: não há repositório para medir drift", "drift-live-only"));
  else if (!newest) add(drift("unknown", "parity drift nunca foi reportado (sem source-drift-*.md)", "drift-never"));
  else add(drift(newest.t >= lastRunAt ? "pass" : "fail", newest.t >= lastRunAt ? `relatório ${newest.f} é posterior à última medição` : `${newest.f} é anterior à última medição: rever o drift`));

  // Evidence is for a reader on another machine (the hub is remote): paths are shown from the target
  // repo's root, never as this host's absolute ones. One that escapes the repo keeps only its file name.
  const shown = evidenceShown(dir);
  const shownItems = items.map((i) => (i.evidence ? { ...i, evidence: shown(i.evidence) } : i));

  return { ready: shownItems.every((i) => i.status === "pass"), checkedAt: (opts.now ?? new Date()).toISOString(), items: shownItems };
}

/** 0 ready, 1 something fails, 2 nothing fails but some item could not be judged. */
export const readinessExit = (r: Readiness): 0 | 1 | 2 =>
  r.ready ? 0 : r.items.some((i) => i.status === "fail") ? 1 : 2;

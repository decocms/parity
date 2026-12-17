import { join } from "node:path";
import type { ExcludedItem, Readiness, ReadinessOptions } from "../hub/readiness.ts";
import {
  type RawRun,
  type ReadinessItem,
  componentsReading,
  coverageItem,
  evidenceShown,
  flowReading,
  journeyReading,
  perfReading,
  recentRuns,
  scoreReading,
  siteIndexReading,
} from "../hub/readiness-parts.ts";
import { type CoveragePlan, hostOf, normPath } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { scoreOfRecord } from "../migrate/score.ts";
import { loadSiteIndex } from "../migrate/site-index.ts";
import type { StandaloneContext } from "./mode.ts";
import { pickOutput } from "./output.ts";
import { ITEM_IDS, type ItemId, type ItemRule, STORE_ONLY_ITEMS } from "./profiles.ts";

/**
 * Readiness for QA of a site that has no `migration.json`: the same file-only judgement as
 * `hub/readiness.ts`, with the inputs the orchestrator would have supplied taken from
 * `intake.json` (the prod URL, the pages, the target score, the profile) and from the run reports.
 *
 * What differs from a migration, and why:
 * - An item the profile (or the content-site axis) does not apply to goes to `excluded` with its
 *   reason. It is not in `items`, so it can neither pass nor be counted: "not applicable" must not
 *   read as "checked and fine".
 * - `ready` also needs at least one RESULT item (`score` or `cards`) and one FLOW item judged. A
 *   profile that excluded everything it could measure would otherwise be vacuously ready.
 * - There is no card queue, so `cards` reads the newest run's own findings, under a label that says
 *   so, and `qa-sweep` counts the sweep report's findings instead of the queue. In a migration an
 *   empty queue means "nothing open"; here it would mean "nobody filed", which proves nothing.
 * - Items whose only source is the orchestrator (`questions`, `route-unenforced`, `drift`) have no
 *   standalone reader: they are excluded by every profile, and `unknown` (never a pass) should a
 *   profile ever turn one on.
 */

const LABELS: Record<ItemId, string> = {
  score: "Score na meta",
  cards: "Nenhum achado alto/crítico no último run",
  login: "Login funciona na candidata",
  checkout: "Checkout até o Pix funciona",
  "purchase-journey": "Jornada de compra funciona na candidata",
  coverage: "Páginas do intake comparadas nos dois lados",
  "qa-sweep": "qa-sweep rodou sem achado",
  perf: "Sem regressão de performance aberta",
  components: "Componentes em uso idênticos",
  "site-index": "Mapa do site completo e legados decididos",
  questions: "Nenhuma pergunta parada",
  "route-unenforced": "Merges sem route check",
  drift: "Drift da origem reconciliado",
};

/** Items that decide whether the result is good, and items that show the site was exercised. */
const RESULT_ITEMS: readonly ItemId[] = ["score", "cards"];
const FLOW_ITEMS: readonly ItemId[] = ["login", "checkout", "purchase-journey", "coverage", "qa-sweep"];

/** Findings that block: the sweep files from `medium` up by default, and a low one never gates a launch. */
const BLOCKING = new Set(["medium", "high", "critical"]);
const HOT = new Set(["high", "critical"]);

/** A finding that counts: not withheld as inconclusive, not accepted by the owner as-is. */
const live = (i: RawRun) => !i.inconclusive && !i.accepted;

/** A run with no verdict (killed mid-write) or an inconclusive one measured too little to say clean. */
const unjudged = (r: RawRun) => !r.verdict || r.verdict.status === "inconclusive" || !Array.isArray(r.issues);

function withCaveat(item: ReadinessItem, rule: ItemRule): ReadinessItem {
  return typeof rule === "object" && "on" in rule ? { ...item, detail: `${item.detail} · ${rule.on}` } : item;
}

/**
 * Pass needs every judged item green AND something judged on both axes (a result and a flow): an
 * empty or one-sided reading never opens the gate, however green what is left is.
 */
export function standaloneGate(items: Array<Pick<ReadinessItem, "id" | "status">>): boolean {
  const has = (ids: readonly ItemId[]) => items.some((i) => (ids as readonly string[]).includes(i.id));
  return items.every((i) => i.status === "pass") && has(RESULT_ITEMS) && has(FLOW_ITEMS);
}

export function standaloneReadiness(dir: string, ctx: StandaloneContext, opts: ReadinessOptions = {}): Readiness {
  const { intake, qa, profile } = ctx;
  const choice = opts.output ? { output: opts.output } : pickOutput(dir);
  const output = choice.output;
  const min = opts.minIdentical ?? 90;
  const runs = recentRuns(dir, output);
  const full = runs.filter((x) => !x.r.partial);
  const scoped = opts.pages !== undefined || opts.flows !== undefined;
  const siteWide = (label: string) => (scoped ? `${label} (site-wide)` : label);
  const pages = (intake.scope?.pages ?? []).map(String);
  const content = qa.site?.kind === "content";
  const contentWhy = `site de conteúdo: ${qa.site?.evidence ?? "declarado no intake"}`;

  const items: ReadinessItem[] = [];
  const excluded: ExcludedItem[] = [];
  const wants = (f: string) => !opts.flows || opts.flows.includes(f);

  /** Build one item; a reader that cannot judge returns unknown, never a pass. */
  const read = (id: ItemId): ReadinessItem | null => {
    switch (id) {
      case "score": {
        const label = siteWide(LABELS.score);
        if (typeof qa.target !== "number")
          return { id, label, status: "unknown", detail: "sem meta de score: defina --target no `parity qa init` (nenhum padrão escondido)" };
        const sor = scoreOfRecord(dir, output, { standalone: { prodHost: hostOf(intake.site.prodUrl) ?? undefined, pages } });
        const item = scoreReading(sor, qa.target, label);
        return !sor.measured ? { ...item, detail: `nenhuma medição ainda: nem run completo contra ${hostOf(intake.site.prodUrl) ?? "a prod"} (rode parity run --output ${output})` } : item;
      }
      case "cards": {
        const label = opts.pages ? "Nenhum achado alto/crítico no último run, nas páginas do marco" : LABELS.cards;
        const last = full[0];
        if (!last) return { id, label, status: "unknown", detail: `nenhum run lido em ${output}` };
        if (unjudged(last.r))
          return { id, label, status: "unknown", detail: `o último run (${last.id}) não mediu o bastante: sem veredito, inconclusivo ou sem lista de achados`, evidence: last.path, link: `run:${last.id}` };
        const onPage = (i: RawRun) => !opts.pages || (typeof i.page === "string" && opts.pages.map(normPath).includes(normPath(i.page)));
        const hot = (last.r.issues as RawRun[]).filter((i) => live(i) && HOT.has(i.severity) && onPage(i));
        return {
          id,
          label,
          status: hot.length ? "fail" : "pass",
          detail: hot.length ? `${hot.length} achado(s) alto/crítico no run ${last.id}: ${String(hot[0]?.summary).slice(0, 90)}` : `0 achados altos/críticos em ${last.r.issues.length} achados do run ${last.id}`,
          evidence: last.path,
          link: `run:${last.id}`,
        };
      }
      case "login":
        return flowReading(full, id, LABELS.login, "login", "verify-account-area", "o teste de login nunca rodou (rode parity run com o fluxo login e credenciais)");
      case "checkout":
        return flowReading(full, id, LABELS.checkout, "checkout", "select-payment", "o teste de checkout nunca rodou (parity sweep, fluxo checkout)");
      case "purchase-journey":
        return journeyReading(full);
      case "coverage": {
        const plan: CoveragePlan = { url: intake.site.prodUrl ?? "", pages: pages.map((path) => ({ path, kind: "unknown" })), components: [] };
        const c = coverageItem(dir, output, null, opts.pages, plan);
        return { ...c, label: opts.pages ? "Páginas do marco comparadas nos dois lados" : LABELS.coverage };
      }
      case "qa-sweep": {
        const label = siteWide(LABELS["qa-sweep"]);
        const sweep = full.find((x) => (x.r.flows ?? []).includes("adversarial") || x.r.mode === "sweep");
        if (!sweep) return { id, label, status: "unknown", detail: "nenhum sweep rodou ainda (parity sweep)" };
        // The migration reader counts open queue cards, so an empty queue passes. There is no queue
        // here: only the sweep's own findings can say it found nothing, and only if it measured.
        if (unjudged(sweep.r))
          return { id, label, status: "unknown", detail: `o sweep ${sweep.id} não mediu o bastante: sem veredito, inconclusivo ou sem lista de achados`, evidence: sweep.path, link: `run:${sweep.id}` };
        const found = (sweep.r.issues as RawRun[]).filter((i) => live(i) && BLOCKING.has(i.severity));
        return {
          id,
          label,
          status: found.length ? "fail" : "pass",
          detail: found.length ? `${found.length} achado(s) do sweep ${sweep.id}: ${String(found[0]?.summary).slice(0, 80)}` : `sweep ${sweep.id}, 0 achados medium ou acima (de ${sweep.r.issues.length})`,
          evidence: sweep.path,
          link: `run:${sweep.id}`,
        };
      }
      case "perf":
        return perfReading(full, [], siteWide(LABELS.perf));
      case "components":
        return componentsReading(loadPlan(dir), opts.pages, min);
      case "site-index":
        return siteIndexReading(loadPlan(dir), loadSiteIndex(dir), siteWide(LABELS["site-index"]));
      default:
        return { id, label: siteWide(LABELS[id]), status: "unknown", detail: "sem leitor standalone para este item" };
    }
  };

  for (const id of ITEM_IDS) {
    const rule = profile.readiness[id];
    const exclude = (reason: string) => excluded.push({ id, label: LABELS[id], reason });
    if (typeof rule === "object" && "off" in rule) {
      exclude(rule.off);
      continue;
    }
    if (content && STORE_ONLY_ITEMS.includes(id)) {
      exclude(contentWhy);
      continue;
    }
    if (typeof rule === "object" && "optional" in rule) {
      const present = id === "components" ? Boolean(loadPlan(dir)) : Boolean(loadSiteIndex(dir));
      if (!present) {
        exclude(rule.optional);
        continue;
      }
    }
    // A milestone names the flows it judges: the others are out of scope, as in a migration.
    if ((id === "login" || id === "checkout" || id === "purchase-journey") && !wants(id)) continue;
    if (typeof rule === "object" && "unknown" in rule) {
      items.push({ id, label: siteWide(LABELS[id]), status: "unknown", detail: rule.unknown });
      continue;
    }
    const item = read(id);
    if (item) items.push(withCaveat(item, rule));
  }

  const shown = evidenceShown(dir);
  const shownItems = items.map((i) => (i.evidence ? { ...i, evidence: shown(i.evidence) } : i));
  const reading: Readiness = {
    ready: standaloneGate(shownItems),
    checkedAt: (opts.now ?? new Date()).toISOString(),
    items: shownItems,
    excluded,
    standalone: { profile: profile.id, ...(qa.site ? { site: qa.site.kind } : {}), output: shown(output), ...(choice.alsoFound ? { alsoFound: shown(choice.alsoFound) } : {}) },
  };
  return reading;
}

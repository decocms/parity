import { checklistAttestation, checklistFile, checklistReadinessItem } from "./checklist.ts";
import { join } from "node:path";
import { readJson } from "../hub/data.ts";
import type { ExcludedItem, Readiness, ReadinessOptions } from "../hub/readiness.ts";
import {
  type RawRun,
  type ReadinessItem,
  type Runs,
  componentsReading,
  coverageItem,
  evidenceShown,
  flowReading,
  journeyReading,
  perfReading,
  scoreReading,
  siteIndexReading,
} from "../hub/readiness-parts.ts";
import { type CoveragePlan, normPath } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { scoreOfRecord } from "../migrate/score.ts";
import { loadSiteIndex } from "../migrate/site-index.ts";
import { discoverRuns } from "../storage/fs.ts";
import { QA_FILE, looseKey, sameHost, siteKey } from "./contract.ts";
import type { Standalone, StandaloneContext } from "./mode.ts";
import { pickOutput } from "./output.ts";
import { ITEM_IDS, type ItemId, type ItemRule, STORE_ONLY_ITEMS } from "./profiles.ts";
import { belongsTo, covers, findingsOf, interruptedFlows, isPaired, isSingleSite, qaSite, type QaSite, unjudged } from "./runs.ts";

/**
 * Readiness for QA of a site that has no `migration.json`: the same file-only judgement as
 * `hub/readiness.ts`, with the inputs the orchestrator would have supplied taken from `qa.json`
 * (the prod and candidate URLs, the pages, the target score, the profile) and from the run reports.
 *
 * What differs from a migration, and why:
 * - Every item reads only the runs of the site in `qa.json` (`qa/runs.ts`): the output dir is
 *   shared, and a clean run of another store must not pass anything here.
 * - An item the profile (or the owner's `--site content`) does not apply to goes to `excluded` with
 *   its reason. It is not in `items`, so it can neither pass nor be counted: "not applicable" must
 *   not read as "checked and fine".
 * - An item no run can judge for the profile (`attest`) is `unknown` until a human attestation is
 *   recorded in `qa.json`, then a pass that names who and when.
 * - `ready` also needs at least one RESULT item (`score` or `cards`) and one FLOW item judged. A
 *   profile that excluded everything it could measure would otherwise be vacuously ready.
 * - There is no card queue, so `cards` reads the findings of the newest run that compared the
 *   contract's pages, under a label that says so, and `qa-sweep` counts the sweep report's findings
 *   instead of the queue. In a migration an empty queue means "nothing open"; here it would mean
 *   "nobody filed", which proves nothing.
 * - Items whose only source is the orchestrator (`questions`, `route-unenforced`, `drift`) have no
 *   standalone reader: they are excluded by every profile, and `unknown` (never a pass) should a
 *   profile ever turn one on.
 * - A `qa.json` that does not parse is one `unknown` item naming the errors: never a fall-through to
 *   the migration reader, never a pass.
 */

const LABELS: Record<ItemId, string> = {
  score: "Score na meta",
  cards: "Nenhum achado alto/crítico no último run",
  login: "Login funciona na candidata",
  checkout: "Checkout até o Pix funciona",
  "purchase-journey": "Jornada de compra funciona na candidata",
  coverage: "Páginas do qa.json comparadas nos dois lados",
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
const FLOW_ITEMS: readonly ItemId[] = [
  "login",
  "checkout",
  "purchase-journey",
  "coverage",
  "qa-sweep",
];

/** Findings that block: the sweep files from `medium` up by default, and a low one never gates a launch. */
const BLOCKING = new Set(["medium", "high", "critical"]);
const HOT = new Set(["high", "critical"]);

/** A finding that counts: not withheld as inconclusive, not accepted by the owner as-is. */
const live = (i: RawRun) => !i.inconclusive && !i.accepted;


function withCaveat(item: ReadinessItem, rule: ItemRule): ReadinessItem {
  return typeof rule === "object" && "on" in rule
    ? { ...item, detail: `${item.detail} · ${rule.on}` }
    : item;
}

/**
 * Pass needs every judged item green AND something judged on both axes (a result and a flow): an
 * empty or one-sided reading never opens the gate, however green what is left is.
 */
export function standaloneGate(items: Array<Pick<ReadinessItem, "id" | "status">>): boolean {
  const has = (ids: readonly ItemId[]) =>
    items.some((i) => (ids as readonly string[]).includes(i.id));
  return items.every((i) => i.status === "pass") && has(RESULT_ITEMS) && has(FLOW_ITEMS);
}

/** A host whose vitals say nothing about the site that ships: a dev server, a LAN box, a container. */
const LOCAL =
  /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1?\]|\[f[cd][0-9a-f:]*\]|\[fe80[0-9a-f:]*\]|0\.0\.0\.0|169\.254\.\d+\.\d+|.+\.local|host\.docker\.internal)$/;

const isLocal = (u: unknown): boolean => {
  try {
    return LOCAL.test(new URL(String(u)).hostname);
  } catch {
    return true; // no readable host: nothing ties the numbers to a deployed site
  }
};

/**
 * The candidate's own pages this single-site report measured the load of: an LCP number on a
 * capture of the report's host (`finalUrl`, else `url`) that answered 2xx/3xx. Not "any number": the
 * collector seeds `cls: 0` before anything is observed (engine/collect.ts), so every capture carries
 * one, and counting it would pass perf on a run whose LCP, FCP and TTFB never fired. Not another
 * host's page: flows leave the site (login on the platform's host, checkout on a `secure.`
 * subdomain), and their LCP says nothing about the candidate. An error page answers fast, and its
 * vitals are not the site's. `of` is every answering capture of the host, for the detail.
 */
function measuredLoad(r: RawRun): { measured: number; of: number; missing: string[] } {
  let host: string;
  try {
    host = new URL(String(r.url)).host;
  } catch {
    return { measured: 0, of: 0, missing: [] };
  }
  const paths = new Map<string, boolean>();
  for (const f of Array.isArray(r.flowCaptures) ? r.flowCaptures : [])
    for (const pg of Array.isArray(f?.pages) ? f.pages : []) {
      if (!(typeof pg?.status === "number" && pg.status >= 200 && pg.status < 400)) continue;
      let u: URL;
      try {
        u = new URL(String(pg.finalUrl || pg.url));
      } catch {
        continue;
      }
      // `www.new.example` is the `new.example` of the report: an apex that redirects to www is one site.
      if (looseKey(u.host) !== looseKey(host)) continue;
      const key = normPath(u.href);
      paths.set(key, Boolean(paths.get(key)) || typeof pg?.vitals?.lcp === "number");
    }
  const missing = [...paths].filter(([, lcp]) => !lcp).map(([path]) => path);
  return { measured: paths.size - missing.length, of: paths.size, missing };
}

/**
 * Perf of a site with no prod to compare against (`new-site`): `parity e2e` / `parity sweep` record
 * each page's Web Vitals on its flow captures and file what misses Core Web Vitals' "good" zone as
 * `audit-vitals` findings in `allIssues` (audit/vitals.ts). Read from the NEWEST single-site report
 * only: when it measured nothing, an older clean one must not stand in for it. No finding in a
 * report that measured nothing, or that has no finding list, is no reading, never a pass.
 */
function singleSitePerfReading(full: Runs, label: string): ReadinessItem {
  const unknown = (detail: string, at?: { id: string; path: string }): ReadinessItem => ({
    id: "perf",
    label,
    status: "unknown",
    detail,
    ...(at ? { evidence: at.path, link: `run:${at.id}` } : {}),
  });
  const hit = full.find((x) => isSingleSite(x.r));
  if (!hit) return unknown("performance não foi julgada: nenhum e2e/sweep da candidata rodou ainda");
  if (isLocal(hit.r.url))
    return unknown(`performance não foi julgada: o run ${hit.id} mediu ${String(hit.r.url)}, um host local (rode o e2e/sweep na candidata publicada)`, hit);
  if (unjudged(hit.r)) return unknown(`o run ${hit.id} não mediu o bastante: sem lista de achados ou sem página capturada`, hit);
  const load = measuredLoad(hit.r);
  if (!load.measured)
    return unknown(`performance não foi julgada: o run ${hit.id} não registrou LCP em nenhuma página de ${String(hit.r.url)} que respondeu`, hit);
  const bad = (findingsOf(hit.r) ?? []).filter((i) => live(i) && i.check === "audit-vitals");
  // The count is the verdict's, not decoration: a page of the candidate whose load never fired an
  // LCP was not judged, and "the others were fine" is no reading of it. A finding still fails.
  if (!bad.length && load.missing.length)
    return unknown(
      `LCP medido em ${load.measured} de ${load.of} página(s) da candidata no run ${hit.id}; sem LCP: ${load.missing.slice(0, 5).join(", ")}${load.missing.length > 5 ? `, e mais ${load.missing.length - 5}` : ""}`,
      hit,
    );
  return {
    id: "perf",
    label,
    status: bad.length ? "fail" : "pass",
    detail: bad.length
      ? `${bad.length} métrica(s) fora da faixa "good" no run ${hit.id}: ${String(bad[0]?.summary).slice(0, 90)}`
      : `0 métricas fora da faixa "good" no run ${hit.id} (LCP medido em ${load.of} de ${load.of} página(s) da candidata)`,
    evidence: hit.path,
    link: `run:${hit.id}`,
  };
}

const MAX_RUNS = 20;

/** The newest runs of this QA's site, and how many reports of other sites were passed over. */
function siteRuns(
  dir: string,
  output: string,
  belongs: (r: RawRun) => boolean,
): { runs: Runs; others: number } {
  const runs: Runs = [];
  let others = 0;
  for (const { id, reportPath } of discoverRuns(dir, output)) {
    const r = readJson<RawRun>(reportPath);
    if (!r) continue;
    if (!belongs(r)) {
      others++;
      continue;
    }
    if (runs.length < MAX_RUNS) runs.push({ id, path: reportPath, r });
  }
  return { runs, others };
}

const siteText = (site: QaSite) =>
  [
    site.prodHost ? `prod ${site.prodHost}` : "",
    site.candHost ? `candidata ${site.candHost}` : "candidata qualquer",
  ]
    .filter(Boolean)
    .join(", ");

/** The reading of a `qa.json` that does not parse: one item, unknown, naming every error. */
function invalidReading(
  dir: string,
  bad: Extract<Standalone, { state: "invalid" }>,
  opts: ReadinessOptions,
): Readiness {
  const shown = evidenceShown(dir);
  return {
    ready: false,
    checkedAt: (opts.now ?? new Date()).toISOString(),
    items: [
      {
        id: QA_FILE,
        label: "Contrato de QA (qa.json) válido",
        status: "unknown",
        detail: `qa.json inválido, nada foi julgado: ${bad.errors.slice(0, 5).join("; ")}${bad.errors.length > 5 ? `; e mais ${bad.errors.length - 5}` : ""} (refaça com parity qa init --force)`,
        evidence: shown(bad.path),
      },
    ],
    excluded: [],
    standalone: {
      profile: bad.profile ?? "",
      output: shown(opts.output ?? join(dir, "parity-output")),
      error: "qa.json inválido",
    },
  };
}

export function standaloneReadiness(
  dir: string,
  standalone: Standalone,
  opts: ReadinessOptions = {},
): Readiness {
  if (standalone.state === "invalid") return invalidReading(dir, standalone, opts);
  return contractReadiness(dir, standalone.ctx, opts);
}

function contractReadiness(dir: string, ctx: StandaloneContext, opts: ReadinessOptions): Readiness {
  const { qa, profile } = ctx;
  const site = qaSite(qa);
  const belongs = belongsTo(site);
  // An output the caller DEFAULTED (the hub always resolves one) is not a choice: pick the dir that
  // holds this site's newest run, as the CLI does, so the hub and the CLI never read different runs.
  const choice = opts.output && !opts.outputIsDefault ? { output: opts.output } : pickOutput(dir, belongs);
  const output = choice.output;
  const min = opts.minIdentical ?? 90;
  const { runs, others } = siteRuns(dir, output, belongs);
  const full = runs.filter((x) => !x.r.partial);
  const scoped = opts.pages !== undefined || opts.flows !== undefined;
  const siteWide = (label: string) => (scoped ? `${label} (site-wide)` : label);
  const pages = qa.pages ?? [];
  const content = qa.site?.kind === "content";
  const contentWhy = `site de conteúdo: ${qa.site?.evidence ?? "declarado no qa.json"}`;
  /** What was looked for, so "nothing found" says where and what else was there. */
  // A run of this site that was cut short is still a run of this site: "none" would send the owner
  // looking for a missing run when the fix is to run it again to the end.
  const cutShort = runs.length - full.length;
  const nothing = full.length || !cutShort
    ? `nenhum run deste site (${siteText(site)}) em ${output}${others ? `; ${others} run(s) de outros sites ignorado(s)` : ""}`
    : `nenhum run completo deste site (${siteText(site)}) em ${output}: ${cutShort} run(s) parcial(is) ignorado(s), interrompido(s) antes de terminar (rode de novo até o fim)${others ? `; ${others} run(s) de outros sites ignorado(s)` : ""}`;

  const items: ReadinessItem[] = [];
  const excluded: ExcludedItem[] = [];
  const wants = (f: string) => !opts.flows || opts.flows.includes(f);
  const shown = evidenceShown(dir);

  /** Build one item; a reader that cannot judge returns unknown, never a pass. */
  const read = (id: ItemId): ReadinessItem | null => {
    switch (id) {
      case "score": {
        const label = siteWide(LABELS.score);
        if (typeof qa.target !== "number")
          return {
            id,
            label,
            status: "unknown",
            detail:
              "sem meta de score: defina --target no `parity qa init` (nenhum padrão escondido)",
          };
        const sor = scoreOfRecord(dir, output, {
          ignoreDeclared: true,
          standalone: { belongs, covers: (r) => covers(r, pages), prodHost: site.prodHost },
        });
        // No closing measurement is ever declared in standalone QA: the caveat would read as a missed step.
        const item = scoreReading(sor, qa.target, label, { standalone: true });
        return !sor.measured
          ? {
              ...item,
              detail: `nenhuma medição ainda: nenhum run completo pareado deste site (${siteText(site)})${pages.length ? ` que tenha comparado as ${pages.length} página(s) do qa.json` : ""} em ${output} (rode parity run --output ${output})`,
            }
          : item;
      }
      case "cards": {
        const scope = opts.pages ?? pages;
        const label = opts.pages
          ? "Nenhum achado alto/crítico no último run, nas páginas do marco"
          : LABELS.cards;
        if (!full.length) return { id, label, status: "unknown", detail: nothing };
        // With no page to look for, `covers` accepts any run: the last run of ANY page would be the
        // verdict (new-site has no coverage item to catch it). Say what is missing instead.
        if (!scope.length)
          return {
            id,
            label,
            status: "unknown",
            detail:
              "o qa.json não lista páginas: um run de qualquer página não basta para este veredito (parity qa init --pages /,/produto)",
          };
        // The newest run that compared the pages in scope: a clean run of OTHER pages says nothing
        // about these, however recent.
        // A profile that pairs with prod judges a paired run: a sweep of the candidate crawls the same
        // pages and would otherwise stand in for the comparison.
        const pool = profile.needsProd ? full.filter((x) => isPaired(x.r)) : full;
        const last = pool.find((x) => covers(x.r, scope));
        if (!last)
          return {
            id,
            label,
            status: "unknown",
            detail: `nenhum dos ${pool.length} run(s)${profile.needsProd ? " pareados" : ""} deste site comparou todas as ${scope.length} página(s) ${opts.pages ? "do marco" : "do qa.json"}: ${scope.slice(0, 5).join(", ")}${profile.needsProd ? " (rode parity run com --pages)" : ""}`,
          };
        if (unjudged(last.r))
          return {
            id,
            label,
            status: "unknown",
            detail: `o último run (${last.id}) não mediu o bastante: sem veredito, inconclusivo ou sem lista de achados`,
            evidence: last.path,
            link: `run:${last.id}`,
          };
        const inScope = new Set(scope.map(normPath));
        // A finding with no page cannot be placed outside the milestone, so it counts: dropping it
        // would let a milestone read clean over a finding nobody could attribute.
        const onPage = (i: RawRun) =>
          !opts.pages || typeof i.page !== "string" || inScope.has(normPath(i.page));
        const lastFindings = findingsOf(last.r) ?? [];
        const hot = lastFindings.filter(
          (i) => live(i) && HOT.has(i.severity) && onPage(i),
        );
        const provisional = "leitura provisória: achados do run, não os cards do board";
        const unplaced = opts.pages ? hot.filter((i) => typeof i.page !== "string").length : 0;
        // Milestone entries that resolved to no qa.json page were never looked at: no pass over them.
        const lost = opts.unresolvedPages ?? [];
        if (!hot.length && lost.length)
          return {
            id,
            label,
            status: "unknown",
            detail: `${lost.length} item(ns) do marco não resolvem a páginas do qa.json e não foram lidos: ${lost.slice(0, 5).join(", ")} (parity qa init --pages)`,
            evidence: last.path,
            link: `run:${last.id}`,
          };
        return {
          id,
          label,
          status: hot.length ? "fail" : "pass",
          detail: hot.length
            ? `${hot.length} achado(s) alto/crítico no run ${last.id}: ${String(hot[0]?.summary).slice(0, 90)}${unplaced ? ` (${unplaced} sem página: contado no marco por precaução)` : ""} (${provisional})`
            : `0 achados altos/críticos em ${lastFindings.length} achados do run ${last.id} (${provisional})`,
          evidence: last.path,
          link: `run:${last.id}`,
        };
      }
      case "login":
        return flowReading(
          full,
          id,
          LABELS.login,
          "login",
          "verify-account-area",
          full.length
            ? "o teste de login nunca rodou (rode parity run com o fluxo login e credenciais)"
            : nothing,
        );
      case "checkout":
        return flowReading(
          full,
          id,
          LABELS.checkout,
          "checkout",
          "select-payment",
          full.length ? "o teste de checkout nunca rodou (parity sweep, fluxo checkout)" : nothing,
        );
      case "purchase-journey":
        return full.length
          ? journeyReading(full)
          : { id, label: LABELS["purchase-journey"], status: "unknown", detail: nothing };
      case "coverage": {
        const plan: CoveragePlan = {
          url: qa.prodUrl ?? "",
          pages: pages.map((path) => ({ path, kind: "unknown" })),
          components: [],
        };
        const c = coverageItem(dir, output, null, opts.pages, {
          plan,
          keep: (r) => belongs(r as RawRun),
          unresolved: opts.unresolvedPages,
        });
        return {
          ...c,
          label: opts.pages ? "Páginas do marco comparadas nos dois lados" : LABELS.coverage,
        };
      }
      case "qa-sweep": {
        const label = siteWide(LABELS["qa-sweep"]);
        // The NEWEST sweep, partial or not: skipping a cut-short one would hand the verdict to an
        // older sweep, as if the latest had never run. A cut-short one is judged below.
        const sweep = runs.find(
          (x) => (x.r.flows ?? []).includes("adversarial") || x.r.mode === "sweep",
        );
        if (!sweep)
          return {
            id,
            label,
            status: "unknown",
            detail: site.candHost
              ? `nenhum sweep da candidata ${site.candHost} rodou ainda (parity sweep --url ${qa.candUrl})`
              : "o qa.json não tem candUrl: um sweep (um site só) não pode ser atribuído à candidata (parity qa init --cand)",
          };
        // The migration reader counts open queue cards, so an empty queue passes. There is no queue
        // here: only the sweep's own findings can say it found nothing, and only if it measured.
        if (unjudged(sweep.r))
          return {
            id,
            label,
            status: "unknown",
            detail: `o sweep ${sweep.id} não mediu o bastante: sem veredito, inconclusivo ou sem lista de achados`,
            evidence: sweep.path,
            link: `run:${sweep.id}`,
          };
        const sweepFindings = findingsOf(sweep.r) ?? [];
        const found = sweepFindings.filter(
          (i) => live(i) && BLOCKING.has(i.severity),
        );
        // A finding is real whether or not the sweep finished; "nothing found" is not, when the
        // watchdog cut the run, a flow (the adversarial probes, the journey) hit its own timeout, or
        // a post-report probe did not finish.
        // `partial` comes from a paired `parity run` whose flows include `adversarial` (it can stand
        // as the sweep); e2e/sweep mark a watchdog cut as `interrupted`, read in `interruptedFlows`.
        const cut = interruptedFlows(sweep.r);
        if (!found.length && (sweep.r.partial || cut.length))
          return {
            id,
            label,
            status: "unknown",
            detail: `o sweep ${sweep.id} não terminou${sweep.r.partial ? ` (${String(sweep.r.partialReason ?? "interrompido")})` : ""}${cut.length ? `: ${cut.join(", ")}` : ""}; 0 achados não quer dizer que nada quebrou (rode o sweep de novo)`,
            evidence: sweep.path,
            link: `run:${sweep.id}`,
          };
        return {
          id,
          label,
          status: found.length ? "fail" : "pass",
          detail: found.length
            ? `${found.length} achado(s) do sweep ${sweep.id}: ${String(found[0]?.summary).slice(0, 80)}`
            : `sweep ${sweep.id}, 0 achados medium ou acima (de ${sweepFindings.length})`,
          evidence: sweep.path,
          link: `run:${sweep.id}`,
        };
      }
      case "perf":
        if (!full.length) return { id, label: siteWide(LABELS.perf), status: "unknown", detail: nothing };
        // A profile with no prod judges one site: its reports carry no paired perf `checks`, so the
        // paired reader would leave perf `unknown` forever and the profile could never be ready.
        return profile.needsProd
          ? perfReading(full, [], siteWide(LABELS.perf))
          : singleSitePerfReading(full, siteWide(LABELS.perf));
      case "components":
        return componentsReading(loadPlan(dir), opts.pages, min);
      case "site-index":
        return siteIndexReading(loadPlan(dir), loadSiteIndex(dir), siteWide(LABELS["site-index"]));
      default:
        return {
          id,
          label: siteWide(LABELS[id]),
          status: "unknown",
          detail: "sem leitor standalone para este item",
        };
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
    if (typeof rule === "object" && "attest" in rule) {
      // No run can judge this item for this profile: only a person who did it by hand can.
      // `qa attest` (qa.json) or a done checklist item that attests it: one human record, two doors,
      // and one rule: it vouches for the candidate it was recorded against, never for the next one.
      const fromQa = qa.attestations?.[id];
      const fromChecklist = fromQa ? null : checklistAttestation(dir, id);
      const a = fromQa ?? fromChecklist ?? undefined;
      const stale = a && !sameHost(a.cand, siteKey(qa.candUrl), site.strict);
      items.push(
        a && !stale
          ? {
              id,
              label: siteWide(LABELS[id]),
              status: "pass",
              detail: `atestado por ${a.by} em ${a.at.slice(0, 10)}: ${a.note} (atestado humano, não um run)`,
              evidence: fromChecklist ? checklistFile(dir) : ctx.path,
            }
          : {
              id,
              label: siteWide(LABELS[id]),
              status: "unknown",
              detail: stale
                ? `atestado de outro candidato; refaça qa attest ou o item da checklist (${id}: atestado para ${a.cand ?? "candidato não registrado"}, candidata atual ${siteKey(qa.candUrl) ?? "sem candUrl"}) (parity qa attest ${id} --by <quem> --note <o que foi verificado>)`
                : `${rule.attest} (parity qa attest ${id} --by <quem> --note <o que foi verificado>, ou o item da checklist que atesta ${id})`,
            },
      );
      continue;
    }
    const item = read(id);
    if (item) items.push(withCaveat(item, rule));
  }

  // The QA checklist: opt-in in both modes, same rule as the migration reader.
  const manual = checklistReadinessItem(dir);
  if (manual) items.push({ ...manual, label: siteWide(manual.label) });

  const shownItems = items.map((i) => (i.evidence ? { ...i, evidence: shown(i.evidence) } : i));
  return {
    ready: standaloneGate(shownItems),
    checkedAt: (opts.now ?? new Date()).toISOString(),
    items: shownItems,
    excluded,
    standalone: {
      profile: profile.id,
      ...(qa.site ? { site: qa.site.kind } : {}),
      output: shown(output),
      ...(choice.alsoFound ? { alsoFound: shown(choice.alsoFound) } : {}),
    },
  };
}

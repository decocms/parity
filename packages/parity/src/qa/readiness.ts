import { checklistAttestation, checklistFile, checklistReadinessItem } from "./checklist.ts";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJson } from "../hub/data.ts";
import { OVERLAY_FILE } from "../hub/queue-overlay.ts";
import type { ExcludedItem, Readiness, ReadinessOptions } from "../hub/readiness.ts";
import {
  OPEN,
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
import { type BoardCard, findingFingerprints, readBoardSync } from "./board-cards.ts";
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
 * - There is no card queue. `cards` reads the Studio board once `parity qa cards sync` has written
 *   it into `queue-sync.json` (`qa/board-cards.ts`), and otherwise the findings of the newest run
 *   that compared the contract's pages, under a label that says it is provisional. `qa-sweep`
 *   counts the sweep report's findings instead of the queue. In a migration an empty queue means
 *   "nothing open"; here an empty board would mean "nobody filed", which proves nothing, so the
 *   board reading also needs a card of this site on it and every high finding of the newest run
 *   filed.
 * - Items whose only source is the orchestrator (`questions`, `route-unenforced`, `drift`) have no
 *   standalone reader: they are excluded by every profile, and `unknown` (never a pass) should a
 *   profile ever turn one on. `drift` stays out on purpose: it counts commits on a source repo since
 *   a recorded cut, and `qa.json` records neither (the reason is in `qa/profiles.ts`).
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
const SEVERITIES = new Set(["critical", "high", "medium", "low"]);

const mtimeOf = (p: string): number => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

/** A board read older than this is no reading of today's board: cards open and close every day. */
export const BOARD_MAX_AGE_MS = 48 * 3_600_000;

/**
 * When the run began measuring: its `timestamp` when it parses, else its report's mtime (the end,
 * the later and so the stricter bound for "closed before the run").
 */
function runStartMs(x: { path: string; r: RawRun }): number {
  const t = typeof x.r.timestamp === "string" ? Date.parse(x.r.timestamp) : Number.NaN;
  return Number.isFinite(t) ? t : mtimeOf(x.path);
}

/** Finding ids the card-reviewer held in this run (`card-review.json` next to the report), with why. */
function heldByReview(reportPath: string): Map<string, string> {
  const r = readJson<{ hold?: Array<{ id?: unknown; reason?: unknown }> }>(join(dirname(reportPath), "card-review.json"));
  const out = new Map<string, string>();
  for (const h of Array.isArray(r?.hold) ? r.hold : [])
    if (typeof h?.id === "string") out.set(h.id, typeof h.reason === "string" ? h.reason : "sem motivo");
  return out;
}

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

  /**
   * The newest run that compared the pages in scope, and its live high/critical findings on them. A
   * clean run of OTHER pages says nothing about these, however recent; a profile that pairs with prod
   * judges a paired run (a sweep of the candidate crawls the same pages and would otherwise stand in
   * for the comparison). `detail` is set when no run can be read for this.
   */
  const cardsRun = (scope: string[]): { last?: Runs[number]; hot: RawRun[]; total: number; detail?: string } => {
    if (!full.length) return { hot: [], total: 0, detail: nothing };
    // With no page to look for, `covers` accepts any run: the last run of ANY page would be the
    // verdict (new-site has no coverage item to catch it). Say what is missing instead.
    if (!scope.length)
      return {
        hot: [],
        total: 0,
        detail: "o qa.json não lista páginas: um run de qualquer página não basta para este veredito (parity qa init --pages /,/produto)",
      };
    const pool = profile.needsProd ? full.filter((x) => isPaired(x.r)) : full;
    const last = pool.find((x) => covers(x.r, scope));
    if (!last)
      return {
        hot: [],
        total: 0,
        detail: `nenhum dos ${pool.length} run(s)${profile.needsProd ? " pareados" : ""} deste site comparou todas as ${scope.length} página(s) ${opts.pages ? "do marco" : "do qa.json"}: ${scope.slice(0, 5).join(", ")}${profile.needsProd ? " (rode parity run com --pages)" : ""}`,
      };
    if (unjudged(last.r))
      return {
        last,
        hot: [],
        total: 0,
        detail: `o último run (${last.id}) não mediu o bastante: sem veredito, inconclusivo ou sem lista de achados`,
      };
    const inScope = new Set(scope.map(normPath));
    // A finding with no page cannot be placed outside the milestone, so it counts: dropping it
    // would let a milestone read clean over a finding nobody could attribute.
    const onPage = (i: RawRun) => !opts.pages || typeof i.page !== "string" || inScope.has(normPath(i.page));
    const all = findingsOf(last.r) ?? [];
    return { last, hot: all.filter((i) => live(i) && HOT.has(i.severity) && onPage(i)), total: all.length };
  };

  /**
   * `cards`: the Studio board when `parity qa cards sync` has read it (`qa/board-cards.ts`), else the
   * newest run's findings under a label that says it is provisional.
   *
   * Once a sync exists the board is the reading, and every way it can be wrong is `unknown`, never a
   * fallback and never a pass: a read that failed, a read of another candidate, a read older than the
   * newest run (that run's cards may not be on it) or older than `BOARD_MAX_AGE_MS`, and a high
   * finding of the newest run with no card at all (filed nowhere, so "0 open cards" would hide it).
   *
   * A filed finding's card speaks for it, but not every closed lane says the same thing. `archived`
   * is the owner's decision (won't fix, as-is) and is final. `done`/`merged` only CLAIM a fix, and the
   * run is the measurement: closed before a run that still reproduces the finding is a regression
   * (fail); closed after the run is a fix no run has verified yet (unknown, run again).
   *
   * A board with no card of this site is not a blocker by itself: the newest run's high findings must
   * all be on the board, so with none of them there is nothing to file (`qa file` files nothing for an
   * empty list, and a sweep summary card exists only for sweeps). That pass says its basis is the run.
   */
  const cardsItem = (): ReadinessItem => {
    const id = "cards";
    const scope = opts.pages ?? pages;
    const lost = opts.unresolvedPages ?? [];
    const run = cardsRun(scope);
    const runAt = run.last ? { evidence: run.last.path, link: `run:${run.last.id}` } : {};
    const board = readBoardSync(dir);
    if (!board) {
      const label = opts.pages ? "Nenhum achado alto/crítico no último run, nas páginas do marco" : LABELS.cards;
      const provisional = "leitura provisória: achados do run, não os cards do board (parity qa cards sync lê o board)";
      if (run.detail || !run.last) return { id, label, status: "unknown", detail: run.detail ?? nothing, ...runAt };
      const unplaced = opts.pages ? run.hot.filter((i) => typeof i.page !== "string").length : 0;
      // Milestone entries that resolved to no qa.json page were never looked at: no pass over them.
      if (!run.hot.length && lost.length)
        return {
          id,
          label,
          status: "unknown",
          detail: `${lost.length} item(ns) do marco não resolvem a páginas do qa.json e não foram lidos: ${lost.slice(0, 5).join(", ")} (parity qa init --pages)`,
          ...runAt,
        };
      return {
        id,
        label,
        status: run.hot.length ? "fail" : "pass",
        detail: run.hot.length
          ? `${run.hot.length} achado(s) alto/crítico no run ${run.last.id}: ${String(run.hot[0]?.summary).slice(0, 90)}${unplaced ? ` (${unplaced} sem página: contado no marco por precaução)` : ""} (${provisional})`
          : `0 achados altos/críticos em ${run.total} achados do run ${run.last.id} (${provisional})`,
        ...runAt,
      };
    }

    const label = opts.pages ? "Nenhum card alto/crítico aberto no board, nas páginas do marco" : "Nenhum card alto/crítico aberto no board";
    const { record: rec, cards } = board;
    const at = rec.syncedAt;
    const ev = { evidence: join(dir, OVERLAY_FILE) };
    const unknown = (detail: string, extra: Partial<ReadinessItem> = {}): ReadinessItem => ({ id, label, status: "unknown", detail, ...ev, ...extra });
    const runHot = run.last && run.hot.length ? ` · o run ${run.last.id} tem ${run.hot.length} achado(s) alto/crítico` : "";
    if (!rec.ok)
      return unknown(`a última leitura do board (${at}) falhou: ${String(rec.error ?? "sem motivo registrado").slice(0, 160)}; nenhum card lido não quer dizer nenhum aberto (parity qa cards sync)${runHot}`);
    if (!sameHost(rec.site ?? null, site.candHost, site.strict))
      return unknown(`o board foi lido para a candidata ${rec.site ?? "(nenhuma)"}, e o qa.json aponta ${site.candHost ?? "nenhuma candidata"} (parity qa cards sync)`);
    const newest = runs
      .map((x) => ({ x, t: mtimeOf(x.path) }))
      .sort((a, b) => b.t - a.t)[0];
    const syncedMs = Date.parse(at);
    if (newest && !(syncedMs >= newest.t))
      return unknown(`o board foi lido em ${at}, antes do run mais novo deste site (${newest.x.id}): os cards desse run podem não estar lá (parity qa cards sync)${runHot}`);
    const nowMs = (opts.now ?? new Date()).getTime();
    if (!(nowMs - syncedMs <= BOARD_MAX_AGE_MS))
      return unknown(`leitura do board antiga: lido em ${at}, há mais de ${BOARD_MAX_AGE_MS / 3_600_000} h; cards podem ter sido abertos ou fechados desde então (parity qa cards sync)`);
    const inScope = new Set(scope.map(normPath));
    const onPage = (c: BoardCard) => !opts.pages || c.page === undefined || inScope.has(normPath(c.page));
    const open = cards.filter((c) => OPEN.has(c.status) && onPage(c));
    const hot = open.filter((c) => HOT.has(c.severity ?? ""));
    const ref = (c: BoardCard) => (c.keySeq ? `#${c.keySeq}` : (c.id ?? c.title));
    if (hot.length)
      return {
        id,
        label,
        status: "fail",
        detail: `${hot.length} card(s) alto/crítico aberto(s) no board (lido em ${at}): ${ref(hot[0]!)} ${hot[0]!.title.slice(0, 90)}`,
        ...ev,
        link: `card:${hot[0]!.id ?? hot[0]!.title}`,
      };
    const unread = open.filter((c) => !SEVERITIES.has(c.severity ?? ""));
    if (unread.length)
      return unknown(`${unread.length} card(s) aberto(s) deste site sem severidade legível no board: ${ref(unread[0]!)} ${unread[0]!.title.slice(0, 80)} (escreva "Severidade: <nível>" no card ou dê uma prioridade)`, { link: `card:${unread[0]!.id ?? unread[0]!.title}` });
    if (run.detail || !run.last) return unknown(`board sem card alto/crítico aberto, mas nenhum run para conferir: ${run.detail ?? nothing}`, runAt);
    const last = run.last;

    // Each high finding of the newest run, against the cards it was filed as: by fingerprint (the
    // page-less one too, for grouped cards) or by finding id (a card-review rewrite keeps the id).
    const hosts = [...new Set([...cards.map((c) => c.host).filter((h): h is string => Boolean(h)), site.candHost!])];
    const byFp = new Map<string, BoardCard[]>();
    const byId = new Map<string, BoardCard[]>();
    for (const c of cards) {
      if (c.fp) byFp.set(c.fp, [...(byFp.get(c.fp) ?? []), c]);
      if (c.findingId) byId.set(c.findingId, [...(byId.get(c.findingId) ?? []), c]);
    }
    const runStart = runStartMs(last);
    const unfiled: RawRun[] = [];
    const regressed: Array<{ f: RawRun; c: BoardCard }> = [];
    const unverified: Array<{ f: RawRun; c: BoardCard }> = [];
    const unanswered: Array<{ f: RawRun; c: BoardCard }> = [];
    for (const f of run.hot) {
      // A finding id is check + page (`vitals:/::mobile`, `visual:heatmap:<key>:<i>`), not a defect:
      // the same id months apart can be two different defects. So the id alone only says the
      // finding was FILED; a card answers for it (open, archived, done) only on a fingerprint match,
      // or on the same id filed from this very run (the card footer's run id).
      const byFingerprint = findingFingerprints(f, hosts).flatMap((fp) => byFp.get(fp) ?? []);
      const sameId = typeof f.id === "string" ? (byId.get(f.id) ?? []) : [];
      const ms = [...new Set([...byFingerprint, ...sameId.filter((c) => c.runId === last.id)])];
      if (!ms.length) {
        if (sameId.length) unanswered.push({ f, c: sameId[0]! });
        else unfiled.push(f);
      }
      // Still open: the board tracks it (an open high card already failed above; a lower one is the
      // owner's call on severity).
      else if (ms.some((c) => OPEN.has(c.status))) continue;
      // Archived: decided, final.
      else if (ms.some((c) => c.boardStatus === "archived")) continue;
      else {
        // done/merged: a claimed fix, weighed against when the run started.
        const closed = ms
          .map((c) => ({ c, t: c.closedAt ? Date.parse(c.closedAt) : Number.NaN }))
          .sort((a, b) => (b.t || 0) - (a.t || 0))[0]!;
        if (Number.isFinite(closed.t) && Number.isFinite(runStart) && closed.t < runStart) regressed.push({ f, c: closed.c });
        else unverified.push({ f, c: closed.c });
      }
    }
    if (regressed.length) {
      const { f, c } = regressed[0]!;
      return {
        id,
        label,
        status: "fail",
        detail: `${regressed.length} achado(s) alto/crítico voltaram: ${ref(c)} foi para ${c.boardStatus} em ${c.closedAt}, antes do run ${last.id}, que ainda reproduz: ${String(f.summary).slice(0, 90)} (regressão ou correção que não chegou ao deploy)`,
        ...ev,
        link: `card:${c.id ?? c.title}`,
      };
    }
    if (unfiled.length) {
      const held = heldByReview(last.path);
      const why = unfiled.map((f) => held.get(String(f.id))).find(Boolean);
      return unknown(
        `${unfiled.length} achado(s) alto/crítico do run ${last.id} não estão no board: ${String(unfiled[0]?.summary).slice(0, 90)}${
          why
            ? ` (retido pela revisão de cards: ${why.slice(0, 80)})`
            : " (nunca arquivado, ou retido pela revisão de cards ou pelo gate de prova do qa file: arquive com evidência via parity qa file --yes, ou rode de novo para confirmar a correção)"
        }`,
        runAt,
      );
    }
    if (unanswered.length) {
      const { f, c } = unanswered[0]!;
      return unknown(
        `${unanswered.length} achado(s) alto/crítico do run ${last.id} só casam por id com um card de outro run: ${ref(c)} (${c.boardStatus}${c.runId ? `, run ${c.runId}` : ""}) não responde por ${String(f.summary).slice(0, 80)}; o id é check + página, não o defeito (arquive este achado, ou rode de novo)`,
        { ...runAt, evidence: ev.evidence },
      );
    }
    if (unverified.length) {
      const { f, c } = unverified[0]!;
      return unknown(
        `correção não verificada por um run: ${ref(c)} foi para ${c.boardStatus}${c.closedAt ? ` em ${c.closedAt}` : " (sem data no board)"}, depois do início do run ${last.id}, que ainda tem o achado: ${String(f.summary).slice(0, 80)} (rode de novo)`,
        { ...runAt, evidence: ev.evidence },
      );
    }
    if (lost.length)
      return unknown(`${lost.length} item(ns) do marco não resolvem a páginas do qa.json e não foram lidos: ${lost.slice(0, 5).join(", ")} (parity qa init --pages)`);
    return {
      id,
      label,
      status: "pass",
      detail: !run.hot.length
        ? `0 cards alto/crítico abertos de ${rec.matched ?? cards.length} card(s) de ${rec.site} no board (lido em ${at}); base: o run ${last.id}, sem achado alto/crítico${rec.matched ? "" : " (nenhum card deste site no board: não havia o que arquivar)"}`
        : `0 cards alto/crítico abertos de ${rec.matched ?? cards.length} card(s) de ${rec.site} no board (lido em ${at}); os ${run.hot.length} achado(s) alto/crítico do run ${last.id} estão no board, arquivados ou abertos com severidade menor`,
      ...ev,
      link: `run:${last.id}`,
    };
  };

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
      case "cards":
        return cardsItem();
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

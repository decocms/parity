/**
 * Matching for divergences the team already decided are intentional. Issue #296.
 *
 * The motivating case: a migration target that deliberately ships a BETTER component than prod —
 * usually one brought over from another site. prod stops being the reference for it, so every run
 * reports the same difference forever, the score never reaches its target, and the finding trains
 * the reader to ignore the visual module entirely.
 *
 * Reclassify, don't silence. Suppressing the region would hide a real regression inside the
 * improved component just as effectively as it hides the expected difference.
 */

import { recountPassed } from "../checks/lib/counts.ts";
import { captureKey } from "../checks/lib/pairing.ts";
import { retiredCauseOf } from "../checks/lib/stack-causes.ts";
import { MODULES, moduleOfCheck } from "../checks/modules.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import type { MigrationPlan } from "../migrate/plan.ts";
import type {
  CheckResult,
  ExpectedDivergence,
  Issue,
  PageCapture,
  VisualDiffPage,
} from "../types/schema.ts";
import { namesComponent } from "./decision-match.ts";
import type { ProductMatch } from "./product-identity.ts";

/**
 * The migration plan's per-component decisions as acceptance rules (#541). A component the plan
 * marks `as-is`, `upgrade`, `skipped` or `vanished` was decided by a person (or the standing
 * `vanished` rule), so a finding that names it is a known difference, not new work. Pending,
 * partial and done rows decide nothing and yield no rule — a finding is only ever accepted
 * because a decision exists, and it stays in the report, tagged, with the plan's note.
 */
export function planDecisionRules(plan: Pick<MigrationPlan, "components">): ExpectedDivergence[] {
  const decided = new Set(["as-is", "upgrade", "skipped", "vanished"]);
  return plan.components
    .filter((c) => decided.has(c.status) && c.name.trim().length >= 3)
    .map((c) => ({
      match: c.name,
      // Who set it, when the plan knows: a row a person decided and one a reconcile closed are not the same decision.
      note: `plan ${c.status}${c.statusSource ? ` (set by ${c.statusSource})` : ""}: ${c.reference?.note?.trim() || "no note recorded"}`,
    }));
}

/**
 * The first entry whose `match` appears in any of `haystacks` (case-insensitive), or null.
 *
 * Substring rather than exact: one component surfaces as a section name (`ProductShelf`), a region
 * label (`main`), and prose from the LLM ("the product shelf uses a different card layout"), and a
 * team should not have to write three rules for one decision.
 */
export function matchExpectedDivergence(
  haystacks: (string | undefined)[],
  expected: ExpectedDivergence[],
): ExpectedDivergence | null {
  if (expected.length === 0) return null;
  const text = haystacks
    .filter((h): h is string => Boolean(h))
    .join("   ")
    .toLowerCase();
  if (!text) return null;
  for (const e of expected) {
    const needle = (e.match ?? "").trim().toLowerCase();
    // An empty `match` would silently swallow every finding — the worst possible failure mode for
    // a feature whose whole point is making decisions visible.
    if (!needle) continue;
    if (text.includes(needle)) return e;
  }
  return null;
}

/** Split section names into the ones already accounted for and the ones still worth reporting. */
export function partitionExpectedSections(
  sections: string[],
  expected: ExpectedDivergence[],
): { reportable: string[]; accepted: { section: string; note: string }[] } {
  const reportable: string[] = [];
  const accepted: { section: string; note: string }[] = [];
  for (const section of sections) {
    const hit = matchExpectedDivergence([section], expected);
    if (hit) accepted.push({ section, note: hit.note });
    else reportable.push(section);
  }
  return { reportable, accepted };
}

/**
 * Scoped entries (`check`/`id` set) — findings the USER accepted as-is (#481). Unlike the unscoped
 * visual rule above, the finding keeps its severity and is not made `inconclusive`: it is tagged
 * `accepted` and the caller scores twice — headline without it, `rawScore` with it — so the
 * headline tracks remaining work while the raw number still shows how far cand is from prod.
 *
 * Scope is the conjunction of whatever the entry sets. No `page` means every page on purpose: the
 * motivating cases (third-party trackers, an image CDN, SEO copy) repeat on every page, and one
 * decision should not need one rule per page. Set `page` (or `id`) to accept a single occurrence —
 * the same check on another page is then still reported.
 *
 * A `critical` finding is only accepted by an entry naming its exact `id`. A check-wide rule is
 * written once against today's findings and then applies to every later run, so without this a
 * NEW critical one under `--check network` would vanish from the score, top issues and `--fail-on`.
 */
export function applyAcceptedFindings(
  checks: CheckResult[],
  expected: ExpectedDivergence[],
  planRules: ExpectedDivergence[] = [],
): {
  accepted: number;
  bySeverity: Record<Issue["severity"], number>;
  stale: ExpectedDivergence[];
} {
  const scoped = expected.filter((e) => e.check || e.id);
  const rules = [...scoped, ...planRules];
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  if (rules.length === 0) return { accepted: 0, bySeverity, stale: [] };
  const hits = new Set<ExpectedDivergence>();
  let accepted = 0;
  for (const check of checks) {
    let acceptedHere = 0;
    for (const issue of check.issues) {
      const rule = rules.find((r) =>
        planRules.includes(r)
          ? issue.severity !== "critical" && namesComponent(r, issue)
          : ruleMatches(r, issue),
      );
      if (!rule) continue;
      hits.add(rule);
      issue.accepted = { note: rule.note };
      accepted++;
      acceptedHere++;
      bySeverity[issue.severity]++;
    }
    // An accepted finding is a decided difference, so its unit is clean again in the audit counts.
    if (acceptedHere > 0) recountPassed(check);
  }
  // Stale only when the scope actually ran: under `--only seo` a `network` acceptance matched
  // nothing because nothing was measured, not because the difference is gone. A `check` that names
  // no known check or module (a typo) can never match, so it is stale on every run.
  const ran = checks.filter((c) => c.status !== "skipped").map((c) => c.name);
  const scopeRan = (scope: string) =>
    !Object.hasOwn(MODULES, scope) && !moduleOfCheck(scope)
      ? true
      : ran.some((name) => name === scope || moduleOfCheck(name) === scope);
  // A plan decision with no finding is the good case (the component is clean), not a stale rule.
  const stale = scoped.filter((r) => !hits.has(r) && (!r.check || scopeRan(r.check)));
  return { accepted, bySeverity, stale };
}

function ruleMatches(rule: ExpectedDivergence, issue: Issue): boolean {
  if (issue.severity === "critical" && !rule.id) return false;
  if (rule.id && rule.id !== issue.id) return false;
  if (rule.check && rule.check !== issue.check && moduleOfCheck(issue.check) !== rule.check)
    return false;
  if (rule.page && rule.page !== issue.page) return false;
  if (
    rule.match?.trim() &&
    !matchExpectedDivergence([issue.summary, issue.details, retiredCauseOf(issue)], [rule])
  )
    return false;
  return true;
}

/**
 * What the headline verdict is computed over: accepted issues dropped, and a check whose every
 * finding was accepted counted as passing — otherwise a check that sets `fail` on a non-critical
 * finding (meta-seo does) keeps the score under `FAIL_SCORE_CAP` forever over a decided difference.
 *
 * Same when what is left is only `inconclusive`: those are informational and carry no penalty, so
 * a `fail` resting on them alone capped a run whose every real finding was decided. It drops to
 * `warn`, not `pass` — the check still could not judge something, and that has to stay visible.
 */
export function withoutAccepted(checks: CheckResult[]): CheckResult[] {
  return checks.map((c) => {
    const issues = c.issues.filter((i) => !i.accepted);
    if (issues.length === c.issues.length) return c;
    const status =
      issues.length === 0
        ? "pass"
        : c.status === "fail" && issues.every((i) => i.inconclusive)
          ? "warn"
          : c.status;
    return { ...c, issues, status };
  });
}

/** ` (0 critical, 3 high, 9 medium, 2 low)` — empty for reports written before the breakdown. */
export function formatAcceptedSeverities(by?: Record<Issue["severity"], number>): string {
  if (!by) return "";
  return ` (${by.critical} critical, ${by.high} high, ${by.medium} medium, ${by.low} low)`;
}

/**
 * What a product page says about the product it shows, not about how the page is built (#1067, #482). When the two
 * sides show different products (`productMatch`), a finding of one of these kinds is not a defect: it is made
 * `inconclusive` (kept, outside the score) and listed as not compared. The one list: a check that files a product's
 * values as a difference is declared here, not taught to look away by itself.
 *
 * Deliberately left out, so they stay defects whatever the product: anything `critical`, a part or section one side
 * lacks (`server-html:part-missing`, `section-missing`, `pdp-gallery:*:lost-*`, `missing-cta`, a Product JSON-LD or a
 * field of it that vanished), and everything about sizes, styles, order and behaviour. `server-html-parity` reads
 * the same answer and compares by structure itself (`structureOf`), so it is not listed.
 */
export const PRODUCT_VALUES: ReadonlyArray<{ what: string; is: (i: Issue) => boolean }> = [
  {
    what: "Product JSON-LD values (name, sku, price, image, description)",
    is: (i) => i.id.startsWith("seo:jsonld-product-changed:"),
  },
  {
    what: "breadcrumb depth (the product's category)",
    is: (i) => i.id.startsWith("seo:jsonld-breadcrumb-count:"),
  },
  {
    // Only when every differing key is the product's text and cand has a value: a title cand lost is still a defect.
    what: "title, description and share tags",
    is: (i) => i.id.startsWith("meta-seo:") && metaIsProductText(i.details),
  },
  {
    // A region whose pixels differ with no box or style behind it, or a different image: that is the content.
    what: "images and text pixels",
    is: (i) =>
      i.id.startsWith("visual:heatmap:") && /^\[(image-source|unattributed)\]/.test(i.summary),
  },
  {
    what: "element counts (variants, thumbnails, reviews come from the catalog)",
    is: (i) => i.id.startsWith("html-structural:counts:"),
  },
];

const PRODUCT_META = /^(title|description|canonical|og:(title|description|image|url)|twitter:\S+)$/;

/** `meta-seo-parity` lists each key as `• key\n  prod: …\n  cand: …`, with `—` for no value. */
function metaIsProductText(details: string | undefined): boolean {
  const keys = [...(details ?? "").matchAll(/^• (\S+)\n {2}prod: (.*)\n {2}cand: (.*)$/gm)];
  return (
    keys.length > 0 &&
    keys.every(([, k, prod, cand]) => PRODUCT_META.test(k ?? "") && prod !== "—" && cand !== "—")
  );
}

/** A page whose two sides show different products, and what of it was not compared. Stored in `report.products`. */
export interface ProductsOnPage {
  page: string;
  by: "declared" | "id" | "name";
  prod?: string;
  cand?: string;
  /** Kinds of findings set aside as the product's values (`PRODUCT_VALUES[].what`), and their ids. */
  notCompared: { what: string; id: string }[];
  /** False when nothing comparable was left: no structure lined up and no live finding. The page is inconclusive. */
  comparable: boolean;
}

const pathOfKey = (key: string | undefined) => (key ?? "").split("::")[0] ?? "";

/**
 * Sets the product's values aside on every page whose sides show different products (`PRODUCT_VALUES`), in place,
 * before the score: `inconclusive`, with why in the details. A check left resting only on those drops from `fail` to
 * `warn`, and a unit it judged only by them moves from compared to inconclusive. Returns one entry per such page;
 * one where nothing comparable was left (no structure lined up, no live finding) is `comparable: false`, which the
 * page's score reads as no verdict (`page-score.ts`), so it never reads as a clean page.
 */
export function applyProductDivergence(
  checks: CheckResult[],
  matches: ReadonlyMap<string, ProductMatch>,
): ProductsOnPage[] {
  const differ = new Map(
    [...matches].flatMap(([path, m]) => (m.answer === "different" ? [[path, m] as const] : [])),
  );
  if (differ.size === 0) return [];
  const pages = new Map<string, ProductsOnPage>();
  for (const [path, m] of differ)
    pages.set(path, {
      page: path,
      by: m.by,
      ...(m.prod ? { prod: m.prod } : {}),
      ...(m.cand ? { cand: m.cand } : {}),
      notCompared: [],
      comparable: false,
    });
  for (const check of checks) {
    const before = new Set(check.issues.filter((i) => !i.inconclusive).map((i) => i.page ?? i.id));
    let touched = false;
    for (const issue of check.issues) {
      const page = pages.get(pathOfKey(issue.page));
      if (!page || issue.inconclusive || issue.severity === "critical") continue;
      const kind = PRODUCT_VALUES.find((k) => k.is(issue));
      if (!kind) continue;
      issue.inconclusive = true;
      issue.details = `Not compared: the two sides show different products (${describeDiffer(page)}), so ${kind.what} differ by nature.${issue.details ? `\n\n${issue.details}` : ""}`;
      page.notCompared.push({ what: kind.what, id: issue.id });
      touched = true;
    }
    if (touched) recountSetAside(check, before);
  }
  // Comparable: the structure was lined up on this page (`server-html-parity`'s `structure`), or a finding about
  // it still stands. Neither, and the run judged nothing of the page that the products do not explain.
  const structured = new Set(
    checks.flatMap((c) =>
      (
        (c.data?.pages as Array<{
          page?: string;
          structure?: { compared?: boolean; unaligned?: boolean };
        }>) ?? []
      )
        .filter((p) => p.structure && p.structure.compared !== false && !p.structure.unaligned)
        .map((p) => pathOfKey(p.page)),
    ),
  );
  const live = new Set(
    checks.flatMap((c) =>
      c.status === "skipped"
        ? []
        : c.issues.filter((i) => !i.inconclusive).map((i) => pathOfKey(i.page)),
    ),
  );
  const out = [...pages.values()];
  for (const p of out) p.comparable = structured.has(p.page) || live.has(p.page);
  return out;
}

/** `name: prod "a", cand "b"` or `declared with --different-product`. */
export function describeDiffer(p: Pick<ProductsOnPage, "by" | "prod" | "cand">): string {
  return p.by === "declared"
    ? "declared with --different-product"
    : `by ${p.by}: prod ${JSON.stringify(p.prod)}, cand ${JSON.stringify(p.cand)}`;
}

/** One page × viewport of the golden's own variation (`migrate/prod-varies.ts`), as the gate reads it. */
export interface VaryingPage {
  state: "steady" | "varies" | "unsteady" | "unchecked";
  /** `type`: how production differed from itself there (the visual pass's finding type). */
  regions: ReadonlyArray<{ x: number; y: number; width: number; height: number; type?: string }>;
  reason?: string;
}

/** What the gate did with production's own variation on one page × viewport. Stored in `report.prodVaries.pages`. */
export interface ProdVariesOnPage {
  /** `path::viewport`, the visual pass's key. */
  page: string;
  state: VaryingPage["state"];
  /** Regions where production differs from itself (0 unless `varies` or `unsteady`). */
  regions: number;
  /** Ids of the findings set aside as lying wholly inside one of them. */
  setAside: string[];
  reason?: string;
}

/** Another image or other text in the same box: what a rotating banner or a recommended shelf changes. */
const CONTENT_FINDINGS = new Set(["image-source", "unattributed"]);

/**
 * THE rule of production's own variation (#908), for every reader of a difference (`applyProdVariance` in a
 * `run --golden` and its replay, `heatmap --golden` in an author's self check): the region of `page` that explains
 * `f`, or null when `f` stays a defect. Only a page that `varies` sets anything aside; a `missing` element and a
 * page-level overflow never; another image or other text (`CONTENT_FINDINGS`) inside any region, any other kind only
 * inside a region production itself changed that way; and only WHOLLY inside (grown by `pad`).
 *
 * `offset` is where `f`'s coordinates start in the recording's full-page screenshot, in its px: 0 for a finding of
 * the whole page, the component's own box (CSS px × dpr) for one measured on a crop of it. Severity is the caller's:
 * a heatmap finding has none.
 */
export function varyingRegionOf(
  f: { type: string; hotspot: { x: number; y: number; width: number; height: number } },
  page: VaryingPage | undefined,
  pad = TOLERANCES.visual.prodVariesPadPx.value,
  offset: { x: number; y: number } = { x: 0, y: 0 },
): VaryingPage["regions"][number] | null {
  if (page?.state !== "varies" || f.type === "missing" || f.type === "horizontal-overflow")
    return null;
  const x = f.hotspot.x + offset.x;
  const y = f.hotspot.y + offset.y;
  return (
    page.regions.find(
      (g) =>
        (CONTENT_FINDINGS.has(f.type) || f.type === g.type) &&
        x >= g.x - pad &&
        y >= g.y - pad &&
        x + f.hotspot.width <= g.x + g.width + pad &&
        y + f.hotspot.height <= g.y + g.height + pad,
    ) ?? null
  );
}

/**
 * Production's own variation (#908): a pixel finding that lies WHOLLY inside a region where the golden's two loads
 * of production already differed is not the candidate's defect. It is made `inconclusive` (kept, outside the score,
 * counted in the returned `setAside`), in place, before the score, the same way `applyProductDivergence` does.
 *
 * Only `visual:heatmap:` findings: they are the ones with a box, in the coordinates of the golden's screenshot that
 * `varies` was measured on. What stays a defect whatever the region: a `missing` element (a region production has
 * and the candidate lacks is still missing, varying or not), a size, a style or a spacing that production itself did
 * not change there (a banner that rotates explains another image, never another height), anything `critical`, a
 * finding only partly inside a
 * region, and every finding of a page that is `unsteady` (no bounded region can say where it varies) or `unchecked`.
 *
 * Every page the run compared visually gets an entry, `unchecked` when `varies` has none for it: a page nobody
 * measured never reads as one that does not vary.
 */
export function applyProdVariance(
  checks: CheckResult[],
  varies: ReadonlyMap<string, VaryingPage>,
  pad = TOLERANCES.visual.prodVariesPadPx.value,
): ProdVariesOnPage[] {
  const visual = checks.find((c) => c.name === "visual-regression-keyframes");
  const results =
    (visual?.data?.visualDiff as { results?: VisualDiffPage[] } | undefined)?.results ?? [];
  const out = new Map<string, ProdVariesOnPage>();
  for (const r of results) {
    const v = varies.get(r.pageKey);
    out.set(r.pageKey, {
      page: r.pageKey,
      state: v?.state ?? "unchecked",
      regions: v && (v.state === "varies" || v.state === "unsteady") ? v.regions.length : 0,
      setAside: [],
      ...(v ? (v.reason ? { reason: v.reason } : {}) : { reason: "not measured in the recording" }),
    });
  }
  if (!visual) return [...out.values()];
  const before = new Set(visual.issues.filter((i) => !i.inconclusive).map((i) => i.page ?? i.id));
  for (const issue of visual.issues) {
    if (
      !issue.id.startsWith("visual:heatmap:") ||
      issue.inconclusive ||
      issue.severity === "critical"
    )
      continue;
    const at = issue.id.lastIndexOf(":");
    const key = issue.id.slice("visual:heatmap:".length, at);
    const v = varies.get(key);
    if (v?.state !== "varies") continue;
    const f = results.find((r) => r.pageKey === key)?.findings?.[Number(issue.id.slice(at + 1))];
    const inside = f && varyingRegionOf(f, v, pad);
    if (!inside) continue;
    issue.inconclusive = true;
    issue.details = `Not a defect of the candidate: it lies wholly inside a region where production differs from itself (two loads of the golden recording differed at ${inside.x},${inside.y} ${inside.width}×${inside.height}).${issue.details ? `\n\n${issue.details}` : ""}`;
    out.get(key)?.setAside.push(issue.id);
  }
  if ([...out.values()].some((p) => p.setAside.length)) {
    recountSetAside(visual, before);
    // The visual check fails on a live high or critical finding only (`visualRegressionKeyframes`).
    const blocking = visual.issues.some(
      (i) => !i.inconclusive && (i.severity === "critical" || i.severity === "high"),
    );
    if (visual.status === "fail" && !blocking) visual.status = "warn";
  }
  return [...out.values()];
}

/** A finding production has against itself (#1264), measured on the recording's two loads (`migrate/prod-varies.ts`). */
export interface ProdFinding {
  check: string;
  id: string;
  /** Path of the page it was measured on, also for a finding that names none (the sitemap). */
  page: string;
  severity: Issue["severity"];
  summary: string;
  details?: string;
  /** `both`: one load compared with itself has it too, so it is no difference. `differs`: only the second load has it. */
  kind: "both" | "differs";
}

/** One finding of the candidate set aside because production has it against itself. In `report.prodVaries.findings`. */
export interface ProdFindingSetAside {
  id: string;
  check: string;
  page?: string;
  kind: ProdFinding["kind"];
  summary: string;
  reason: string;
}

/** The page a finding is on: of a link that fails, the page that has the link, never the one it leads to. */
export const findingPath = (i: Pick<Issue, "page" | "linkedFrom">): string | undefined =>
  pathOfKey(i.linkedFrom ?? i.page) || undefined;

/** Findings whose details are a list that names each thing by itself: part of production's own list is not worse. */
const LISTS = /^(?:3p-scripts:missing:|seo:sitemap-priority-pages$)/;
const linesOf = (details = "") => details.split("\n").filter((l) => l.trim());

/** `CLS: prod=0.010, cand=0.200 (…)`, as `checks/web-vitals.ts` writes each metric that failed. */
const vitalsOf = (details = "") =>
  new Map(
    [...details.matchAll(/^(LCP|FCP|TTFB|INP|CLS): prod=\S+, cand=([\d.]+)/gm)].map((m) => [
      m[1] as string,
      Number(m[2]),
    ]),
  );

/**
 * Chrome's "Failed to load resource" names no resource, and the id of a console finding hides its numbers: production's
 * 404 of a pixel and the candidate's 500 of its own bundle are one id. So it is never recognised as production's.
 */
const NAMELESS = /^Failed to load resource/;
/** The HTTP errors an error's own text names: of the numbers the id hides, the ones that make it another error. */
const httpErrorsIn = (details = "") =>
  (details.split("\n\nObserved on:")[0]?.match(/\b[45]\d\d\b/g) ?? []).join();

/**
 * Does production have `f` against itself, and at least this bad? `text` is `f`'s words with the candidate's origin
 * read as production's: the one normalisation. Numbers are never normalised, so a count or a time that is not the
 * same is another finding; the three kinds below are the ones where "no worse" can be told without guessing.
 */
function prodHas(f: Issue, own: ProdFinding[], paths: string[], text: (s: string) => string) {
  const on = findingPath(f);
  // One that names no page is known to be production's only where the page this run measured is the one it was seen on.
  const pages = on ? [on] : paths;
  const same = own.filter((n) => n.check === f.check && n.id === f.id && pages.includes(n.page));
  // The id is the error itself, and the words also say on how many loads and flows it was seen.
  if (f.check === "console-errors-baseline")
    return NAMELESS.test(f.details ?? "")
      ? undefined
      : same.find((n) => httpErrorsIn(n.details) === httpErrorsIn(f.details));
  const equal = same.filter((n) => n.severity === f.severity);
  const details = text(f.details ?? "");
  if (f.id.startsWith("vitals:")) {
    const mine = [...vitalsOf(details)];
    return equal.find((n) => {
      const its = vitalsOf(n.details);
      return mine.length > 0 && mine.every(([k, v]) => v <= (its.get(k) ?? Number.NEGATIVE_INFINITY));
    });
  }
  if (LISTS.test(f.id)) {
    const known = new Set(equal.flatMap((n) => linesOf(n.details)));
    const mine = linesOf(details);
    return mine.length > 0 && mine.every((l) => known.has(l)) ? equal[0] : undefined;
  }
  const words = equal.filter((n) => n.summary === text(f.summary) && (n.details ?? "") === details);
  return pages.every((p) => words.some((n) => n.page === p)) ? words[0] : undefined;
}

/**
 * A finding production has against itself (#1264) is not the candidate's defect: made `inconclusive` in place, before
 * the score, the same way `applyProdVariance` does with a region, and returned so the report lists it. Only that
 * finding, on that page, and never a worse one (`prodHas`); never a `critical` one.
 */
export function applyProdFindings(
  checks: CheckResult[],
  own: ProdFinding[],
  run: { prodPages: PageCapture[]; candPages: PageCapture[] },
): ProdFindingSetAside[] {
  const origin = (p?: PageCapture) => (p && URL.canParse(p.url) ? new URL(p.url).origin : "");
  const [prod, cand] = [origin(run.prodPages[0]), origin(run.candPages[0])];
  const text = (s: string) => (cand && prod ? s.replaceAll(cand, prod) : s);
  const paths = [...new Set(run.candPages.map((p) => pathOfKey(captureKey(p))))];
  const out: ProdFindingSetAside[] = [];
  for (const check of checks) {
    const before = new Set(check.issues.filter((i) => !i.inconclusive).map((i) => i.page ?? i.id));
    const had = out.length;
    for (const issue of check.issues) {
      if (issue.inconclusive || issue.severity === "critical") continue;
      const n = prodHas(issue, own, paths, text);
      if (!n) continue;
      const reason =
        n.kind === "both"
          ? "production has this same finding itself"
          : "production's second load has this finding against its first, and no less of it";
      issue.inconclusive = true;
      issue.details = `Not a defect of the candidate: ${reason} (two loads of the golden recording compared).${issue.details ? `\n\n${issue.details}` : ""}`;
      out.push({
        ...{ id: issue.id, check: check.name, kind: n.kind, summary: issue.summary, reason },
        ...(issue.page ? { page: issue.linkedFrom ?? issue.page } : {}),
      });
    }
    if (out.length > had) recountSetAside(check, before);
  }
  return out;
}

/** A check whose findings were set aside: `fail` resting on none drops to `warn`; a unit left with none is inconclusive. */
function recountSetAside(check: CheckResult, before: Set<string>): void {
  const live = check.issues.filter((i) => !i.inconclusive);
  if (check.status === "fail" && live.length === 0) check.status = "warn";
  const after = new Set(live.map((i) => i.page ?? i.id));
  const gone = [...before].filter((k) => !after.has(k)).length;
  if (gone && check.compared !== undefined) {
    check.compared = Math.max(0, check.compared - gone);
    check.inconclusive = (check.inconclusive ?? 0) + gone;
    if (check.passed !== undefined) check.passed = Math.min(check.passed, check.compared);
  }
}

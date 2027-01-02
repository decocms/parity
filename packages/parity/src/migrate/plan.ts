/**
 * `migration-plan.json` — the single contract between `parity migrate` and the
 * orchestration phases (the Claude Code plugin). Every phase reads THIS instead
 * of re-parsing the full bundle: it carries the source/target decision, the
 * page list, and one row per component reconciling what the CODE has against
 * what the LIVE capture saw.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { alive } from "../hub/dir-lock.ts";
import type { MigratedComponent, MigrationBundle, SectionRendering } from "../types/migrate.ts";
import { type DeclaredPlan, type PageCoverage, type PlanSection, declaredPlan } from "./declared-plan.ts";
import type { DeferralReport } from "./deferred.ts";
import { type ComponentMeasure, measureComponents, planRows } from "./progress.ts";
import type { PlanDiscovery } from "./routes.ts";
import type { SourceComponent, SourceInventory } from "./sources/types.ts";

/**
 * Per-component reconciliation of the two inventories:
 *  - `both`        — in the source code AND seen live (the confident rows).
 *  - `source-only` — defined in code but not observed live (unused/edge route).
 *  - `live-only`   — seen live but no source file (app-provided VTEX block, or
 *                    no source repo at all).
 */
/**
 * Where the row came from. `manual` is the escape hatch for a component the
 * capture missed and a human added, which keeps "somebody typed this" visible
 * rather than letting it pass as an observation.
 */
export type ComponentOrigin = "both" | "source-only" | "live-only" | "manual";

/**
 * Porting status, owned by the orchestrator (not `parity migrate`). Written as
 * `"pending"` for every row at creation time; the plugin flips it in-place via
 * {@link savePlan} as it ports each component.
 *
 * `partial` exists because a target can be half-wired: on FastStore a section
 * needs component + CMS schema + whitelist entry, so a schema with no
 * `index.tsx` registration (or the reverse) is neither pending nor done.
 * Reporting those as `pending` sends a porter to redo finished work.
 */
/**
 * `as-is` and `upgrade` both mean "stop opening work for this", for opposite reasons, and the
 * difference matters: `as-is` accepts a delta against prod, `upgrade` says prod is no longer
 * the reference for this component because the target deliberately moved ahead (a better
 * component brought in from elsewhere). Collapsing them into `skipped` loses the only fact a
 * reader wants — was this abandoned, tolerated, or improved.
 */
/**
 * `vanished` is a third reason to stop, and it is not `skipped`: the component was live on prod at
 * capture time and prod has since dropped it (a campaign banner that ended). It was built from the
 * capture and shipped disabled in the CMS, so editors can turn it back on. Unlike `as-is` and
 * `upgrade` it is not a per-row user decision — it applies a standing rule (issue #466) — but it
 * still carries a mandatory note, because "gone from prod" with no date is a forgotten gap later.
 */
export type ComponentStatus =
  | "pending"
  | "partial"
  | "done"
  | "as-is"
  | "upgrade"
  | "skipped"
  | "vanished";

/**
 * Where a component is validated against, when it is NOT prod. Set for `upgrade` rows whose
 * component came from another site: `parity section --prod <url>` takes any URL, so pointing a
 * component's comparison somewhere else needs no new machinery.
 *
 * `note` is not optional by accident. An `upgrade` with no written reason is indistinguishable
 * from a forgotten gap six months later.
 */
export interface ComponentReference {
  /** A reference SITE to validate against; "" when there is none (a design only). */
  url: string;
  /** Selector on the reference site; falls back to the component's captured selector. */
  selector: string | null;
  note: string;
  /**
   * A design (a Figma link) the upgrade should follow. Kept apart from `url`:
   * `url` is what `parity section --prod` loads, and a design file there makes
   * QA pixel-diff the candidate against Figma's app shell. Optional so plans
   * written before it still load.
   */
  design?: string | null;
  /**
   * A node in an imported `.fig`: the structured counterpart of `design`. `plan audit` renders it
   * and judges the candidate's element against it (`parity design`'s approve), so it is the one
   * design reference that IS diffed. `file` is a path to the `.fig`.
   */
  designNode?: { file: string; nodeId: string };
}

/**
 * One recorded validation. `against` is what makes a pass meaningful.
 *
 * Three verdicts, not two. `inconclusive` is "we could not measure this" and it
 * is a different fact from "we measured it and it is wrong": the first needs an
 * instrument fixed or a selector corrected, the second needs a fixer. Folding
 * it into `fail` sends a fixer after a defect nobody has demonstrated, and —
 * worse in the other direction — makes a row that was never checked look
 * exactly like one that was.
 */
export type VerificationVerdict = "pass" | "fail" | "inconclusive" | "inherited";

export interface ComponentVerification {
  at: string;
  verdict: VerificationVerdict;
  against: "prod" | "reference" | "design";
  note?: string;
  /**
   * What `parity plan audit` measured, so a verdict says WHERE it was read. All optional and
   * additive: a hand-recorded `plan verify` carries none of it.
   */
  page?: string;
  viewport?: string;
  parityVersion?: string;
  /** Largest pixel-diff percentage across the compared viewports. */
  diffPct?: number | null;
  evidence?: string[];
  /**
   * `inherited`: a plain component cannot be located by key, so the section that imports it was
   * measured instead. This is the parent's result, not a measurement of this component.
   */
  inheritedFrom?: { component: string; verdict: "identical" | "differs" | "inconclusive" };
}

/**
 * Page readiness. A migrated storefront page is only live when BOTH the code
 * (route + sections) and the CMS content exist — on FastStore the code can be
 * complete while the page renders empty because content was never published.
 * Tracking that explicitly is what lets the orchestrator answer "which pages
 * are actually done?" instead of guessing from component status.
 */
export type PageStatus = "pending" | "code" | "done" | "skipped";

export interface PlanPage {
  path: string;
  kind: string;
  /** Absent in plans written before page tracking — read as `"pending"`. */
  status?: PageStatus;
  /**
   * Component names the capture saw on this page. This is what turns a flat component list into
   * per-page work: without it there is no answer to "what is left on the PDP?". Absent in plans
   * written before page/component edges — read as "unknown", not "none".
   */
  components?: string[];
  /**
   * Why the page has this kind. A storefront kind (`plp`, `pdp`) is only assigned on evidence
   * that does not also fit a content page; this is where that evidence is written down.
   */
  kindEvidence?: string;
  /** The route template this page stands for, when pages were discovered from links. */
  template?: string;
  /** `site-index` = added from the crawl, standing for a whole template, not read off the page itself. */
  from?: "site-index";
  /** For a `from: "site-index"` page: how many crawled pages share its template. */
  templateInstances?: number;
  /** A few other paths of that template (the representative is `path`). */
  samples?: string[];
  /** For a `from: "site-index"` page: the exact section lists its crawled pages had (optional sections vary), most common first. */
  variants?: { sections: string[]; instances: number; sample: string }[];
  /**
   * Component name to how many live sections of that type THIS page holds, only where more than
   * one (a row of identical blog cards is one component, N times). Absent = once.
   */
  instances?: Record<string, number>;
  /**
   * What resolving the page's deferred (lazy) content did. When `complete` is false, the
   * component list for this page is PARTIAL: the listed selectors are placeholders whose content
   * was never obtained, and whatever they hold is missing from `components`.
   */
  deferral?: DeferralReport;
  /**
   * Task board card for this page, when the board is mirrored to the Studio. Stored so the
   * card↔page link is an id, not a title match: the client can rename a card, and reading their
   * comments back has to keep working when they do.
   */
  boardItemId?: string;
  /** A worker's lease on this page (see {@link claimRow}). Absent = nobody holds it. */
  claim?: PageClaim;
  /**
   * Set by the run loop when it wrote `done` because the page's loop reached its target: the measurement
   * that showed it. Its presence is what makes the `done` automatic, so a later run that measures the page
   * below `target` may reopen it; a `done` without it is a person's, and is only reported. `reopened`: the
   * last time a later measurement did, with the status the row went back to.
   */
  closed?: PageClosed;
  /**
   * Every section the page declares, in page order, with what it is and the row that ports it (`declared-plan.ts`).
   * Absent = the platform declares none, or the plan predates it.
   */
  sections?: PlanSection[];
  /** How much of the page the rows hold (`pageCoverage`); null = nothing to divide; absent = not measured. */
  coverage?: PageCoverage | null;
  /**
   * How links to this route navigate, decided once in the `nav-strategy` phase: a client-side transition or a
   * full reload. Read by whoever writes a link to it. Absent = nobody decided, which is not `reload`.
   */
  navigation?: { mode: "spa" | "reload"; reason: string };
}

export interface PageClosed {
  score: number;
  target: number;
  /** The run (`runs/<id>`) that measured `score`, and when it did. */
  run: string;
  measuredAt: string;
  /** The page loop that stopped at target, and the run loop that wrote `done`. */
  loop: string;
  by: string;
  at: string;
  /** The status before `done`, which a reopen gives back. */
  from: PageStatus;
  /** `run`/`score`/`target`: the later measurement below target; `cards`: or the round's verification filed cards. */
  reopened?: {
    run?: string;
    score?: number;
    target?: number;
    cards?: string[];
    at: string;
    to: PageStatus;
  };
}

/**
 * A heartbeat-fenced lease. `token` is the fence: every write a worker makes under the lease
 * carries it, so a worker that stalled past the TTL and had its row taken over gets
 * `claim-lost` instead of silently overwriting the new holder's work.
 */
export interface PageClaim {
  token: string;
  by: string;
  /** ISO time of the last claim or heartbeat. */
  heartbeatAt: string;
  /**
   * The holder's process, when it said: `host` it runs on, `pid` and `pst` (its start time, `startOf`). On that host
   * the process says whether the claim is held, not the clock: a killed hub's page is free at once, and a laptop that
   * slept for hours still holds its own.
   */
  host?: string;
  pid?: number;
  pst?: string;
}

/**
 * Who last set a row's `status`. Only the automatic sources may be reopened by later evidence:
 * a `done` a person or the orchestrator chose is a decision, and a failed audit does not get to
 * overwrite it silently.
 */
export type StatusSource = "reconcile" | "page-closed" | "verify" | "human" | "orchestrator";
export const AUTOMATIC_SOURCES: readonly StatusSource[] = ["reconcile", "page-closed", "verify"];

export interface PlanComponent {
  name: string;
  role: string;
  scope: "global" | "page" | null;
  origin: ComponentOrigin;
  status: ComponentStatus;
  /** Absent in plans written before this field: a `done` is then automatic only if events.jsonl says `by: reconcile`. */
  statusSource?: StatusSource;
  /** Repo-relative source file, when the code defines it. */
  file: string | null;
  /** Captured CSS selector on the SOURCE side — feeds `parity section --selector`. */
  selector?: string | null;
  /**
   * The selector was pointed out by a person (the cockpit's "pick on prod"),
   * not detected. A re-capture keeps it: the detector is what got it wrong —
   * a whole page for a banner, a 100×10 link for a footer.
   */
  selectorPinned?: boolean;
  /** Non-prod reference for this component. See {@link ComponentReference}. */
  reference?: ComponentReference | null;
  /** Last recorded validation, or null when the component was never checked. */
  verified?: ComponentVerification | null;
  /**
   * Where the shipped component came from: reused from the shared target
   * template/library, or written for this migration.
   *
   * The pricing model for a multi-store rollout promises that store N costs
   * less than store N-1, and the only mechanism that delivers that is reuse.
   * Nothing recorded whether reuse actually happened, so "the next one is
   * cheaper" was an assertion. Optional: absent means nobody said.
   */
  provenance?: "library" | "built" | null;
  /**
   * The section type the live page declares for this element (`data-manifest-key`,
   * `data-section`): the page's own statement of what it is.
   */
  liveType?: string;
  /**
   * Other section keys prod declares for this component (the v7 names a framework upgrade keeps).
   * The site index looks a page up by `liveType` or any of these.
   */
  aliases?: string[];
  /**
   * The DOM-detected name this source row was joined to (a source section `BannerCaroussel`
   * rendering the live `hero-banner`): one component, one row, both names. Absent = no join.
   */
  liveName?: string;
  /** Rows an earlier plan listed separately that a re-capture folded into this one. */
  foldedFrom?: string[];
  /**
   * The section keys (`site/sections/<Name>.tsx`) the content step's decofiles will name this component by, decided
   * before porting from the same code (`migrate/vtex/decofile.ts`, `hub/section-keys.ts`). Empty = no section of the
   * content maps it: it keeps its own name, and is an open item. Absent = not decided (any other target or source).
   */
  sectionKeys?: string[];
  /** Absent = the page stated it. `derived-from-file` = computed from `file`, unconfirmed until found on a page. */
  liveTypeSource?: "derived-from-file";
  /**
   * Where `name`/`role` came from. `manifest` = derived from `liveType`, which the page stated;
   * `heuristic` = guessed from tags, classes and geometry (and possibly relabelled by a model),
   * so treat it as a lead, not a fact.
   */
  nameFrom?: "manifest" | "heuristic";
  /**
   * The content was not in the HTML at load: `rendered` = the page's own loader filled it in
   * (scroll/intersect); `fetched` = the capture requested it directly. Absent = in the first HTML.
   */
  deferred?: "rendered" | "fetched";
  /**
   * Where the section's content comes from on prod, read against the server's raw HTML response (unlike
   * `deferred`, which is about the DOM at load). `mixed` = not the same everywhere it was captured, page by page
   * in `pages`. Absent = never read, which is not `unknown` (read, and it could not be told).
   */
  rendering?: {
    mode: SectionRendering | "mixed";
    pages?: Record<string, SectionRendering | "mixed">;
  };
  /**
   * The pieces of it the store declares (`declared-plan.ts`): a header's minicart and search, a product page's
   * gallery and buy button. Ported with it, never rows of their own.
   */
  parts?: { role: string; id: string; selector?: string }[];
  /** A declared section no element was found for on any page: a row with no selector, never an invented one. */
  unmatched?: true;
  /** Inner structures folded into this component (a list, its slides) — parts of it, not rows of their own. */
  children?: { role: string; selector: string }[];
  /** How many more were folded than `children` lists. */
  childrenOmitted?: number;
  /**
   * On how many captured pages a declared section type appears. The row is the TYPE and `selector`
   * points at its first instance; it is not "N things to port". How many times it occurs on one
   * page is `PlanPage.instances`.
   */
  pages?: number;
  /**
   * What opens from this row, recorded open (`open-states-plan.ts` states the rule): `panel` = this row IS what
   * opens, and its capture at load is the closed shell; `part` = it opens from a trigger inside this row and is
   * ported with it; `row` = a row made for an opening too big to be a part. Absent = none recorded.
   */
  opens?: { id: string; as: "panel" | "part" | "row" }[];
  /** Its element at load has no text, link or image: it only shows after something opens it. */
  closedEmpty?: true;
  /**
   * On how many pages of the whole site the background crawler (`parity site index`) found this
   * component. Measured, not decided: a re-crawl overwrites it. Absent = the crawler has not
   * reported (read as unknown, never as 0). Triage orders component work by it.
   */
  reach?: number;
}

export interface MigrationPlan {
  url: string;
  timestamp: string;
  source: {
    kind: string;
    label: string;
    dir: string | null;
    notes: string[];
    /**
     * What the source hunt looked at, recorded only when no `--source` was
     * given. A plan that claims "no source code" has to be able to show that it
     * looked; absent this, the claim is indistinguishable from nobody checking.
     * Optional so plans written before it exists still load.
     */
    searched?: { roots: string[]; candidates: { dir: string; kind: string; why: string }[] };
    /**
     * Summary of `source-project.json` — the per-component detail read out of
     * the source repo. The detail itself is a separate artifact because the
     * plan is committed and has to stay small; this is what a reader needs to
     * know it exists. Optional so plans written before it still load.
     */
    project?: {
      file: string;
      components: number;
      pages: number;
      tokenFiles: string[];
      withPropsSchema: number;
    };
  };
  target: { name: string | null };
  /** How the page list was found (sitemap | links | explicit), and what the discovery capped. */
  discovery?: PlanDiscovery;
  pages: PlanPage[];
  components: PlanComponent[];
  /**
   * Facts about the RUN rather than the site. Small and additive on purpose —
   * the plan is committed, so this is counters, not a log.
   */
  telemetry?: {
    /**
     * Per page, how many times a person had to point at a defect the tooling
     * did not surface. This is the metric that decides whether the loop is
     * converging: one real page took fourteen. Keyed by page path.
     */
    touches?: Record<string, number>;
  };
}

function dedupe(names: string[]): string[] {
  return [...new Set(names)];
}

/** Normalize a name for cross-inventory matching (case + separators). */
export function key(name: string): string {
  return name.toLowerCase().replace(/[\s_/-]+/g, "");
}

/**
 * A source file or a declared section type reduced to the identity both spell the same:
 * `site/sections/Hero/HeroBannerV2.tsx` and `Hero/HeroBannerV2.tsx` are `hero/herobannerv2`.
 * Framework directories carry no identity (see `aliases.ts`, which does the same for the diff).
 */
const FILE_NOISE = new Set(["site", "src", "app", "components", "sections", "islands", "blocks"]);
function fileId(path: string): string {
  const segs = path
    .replace(/^\.?\//, "")
    .replace(/\.[jt]sx?$/, "")
    .split("/")
    .filter(Boolean);
  return segs
    .filter((s, i) => i === segs.length - 1 || !FILE_NOISE.has(s))
    .join("/")
    .toLowerCase();
}

export function buildMigrationPlan(input: {
  bundle: MigrationBundle;
  source: { kind: string; label: string; dir: string | null };
  inventory: SourceInventory;
  /** Result of the on-disk source hunt, when one ran. See `MigrationPlan.source.searched`. */
  searched?: { roots: string[]; candidates: { dir: string; kind: string; why: string }[] };
  /** Summary of the source-project read, when one ran. See `MigrationPlan.source.project`. */
  project?: MigrationPlan["source"]["project"];
}): MigrationPlan {
  const { bundle, source, inventory } = input;

  type Live = {
    role: string;
    scope: "global" | "page";
    selector: string;
    extra: Pick<
      PlanComponent,
      "liveType" | "nameFrom" | "deferred" | "children" | "childrenOmitted"
    >;
  };
  const liveByKey = new Map<string, Live>();
  for (const c of bundle.components) {
    const k = key(c.role);
    const prev = liveByKey.get(k);
    // A role the page declared names a TYPE, and the same type shows up more
    // than once (two card sections with different props). The plan row is the
    // type: keep the first instance's evidence and count the rest, rather than
    // letting the last silently replace it. A guessed role keeps the old
    // last-wins behaviour, which nothing here is entitled to change.
    if (prev?.extra.nameFrom === "manifest" && c.nameFrom === "manifest") {
      if (c.deferred === "fetched") prev.extra.deferred = "fetched";
      else if (c.deferred && !prev.extra.deferred) prev.extra.deferred = c.deferred;
      continue;
    }
    liveByKey.set(k, {
      role: c.role,
      scope: c.scope,
      selector: c.selector,
      extra: {
        ...(c.liveType ? { liveType: c.liveType } : {}),
        ...(c.nameFrom ? { nameFrom: c.nameFrom } : {}),
        ...(c.deferred ? { deferred: c.deferred } : {}),
        ...(c.children?.length ? { children: c.children } : {}),
        ...(c.childrenOmitted ? { childrenOmitted: c.childrenOmitted } : {}),
      },
    });
  }
  // Declared sections per page: how many live sections of each type a page holds (a structural
  // repeat collapses N identical sections into one capture with `repeated: N`), and on how many
  // distinct pages each type appears. Summing across pages into one number is what made a type
  // that appears once on each of nine pages read as 35 things.
  const perPage = bundle.pages.map((p) => {
    const counts = new Map<string, number>();
    for (const c of p.components ?? []) {
      if (c.nameFrom !== "manifest") continue;
      counts.set(key(c.role), (counts.get(key(c.role)) ?? 0) + (c.repeated ?? 1));
    }
    return counts;
  });
  const agreed = (seen: SectionRendering[]) =>
    seen.every((m) => m === seen[0]) ? (seen[0] as SectionRendering) : ("mixed" as const);
  const renderingOfRole = (k: string): Pick<PlanComponent, "rendering"> => {
    const read = (cs: MigratedComponent[] = []) =>
      cs.flatMap((c) => (key(c.role) === k && c.rendering ? [c.rendering] : []));
    const seen = read(bundle.components);
    if (!seen.length) return {};
    const mode = agreed(seen);
    if (mode !== "mixed") return { rendering: { mode } };
    const pages = bundle.pages.flatMap((p) => {
      const here = read(p.components);
      return here.length ? [[p.path, agreed(here)] as const] : [];
    });
    return { rendering: { mode, pages: Object.fromEntries(pages) } };
  };
  const pagesWith = (k: string) => perPage.filter((m) => m.has(k)).length;
  const srcByKey = new Map<string, SourceComponent>();
  for (const c of inventory.components) srcByKey.set(key(c.name), c);

  // Join by name first, then by what the page declares: a live section whose `liveType` (the
  // `data-manifest-key` / `data-section` path) is the source file of a source row IS that row,
  // however the DOM heuristics named it. Without this the same component is listed twice — once
  // by its file, once by its DOM name — and the board and the triager reason about both.
  // Ambiguous ids (two source files, or two live sections, claiming one) join nothing: a wrong
  // join hides a real component, a missing one only leaves the old double row.
  const idOwners = new Map<string, string[]>();
  for (const [k, c] of srcByKey) {
    if (!c.file) continue;
    const id = fileId(c.file);
    idOwners.set(id, [...(idOwners.get(id) ?? []), k]);
  }
  const liveClaims = new Map<string, string[]>();
  for (const [lk, l] of liveByKey) {
    if (srcByKey.has(lk) || !l.extra.liveType) continue;
    const owners = idOwners.get(fileId(l.extra.liveType));
    if (owners?.length === 1 && !liveByKey.has(owners[0] as string)) {
      liveClaims.set(owners[0] as string, [...(liveClaims.get(owners[0] as string) ?? []), lk]);
    }
  }
  /** source key → the live key joined to it. */
  const joined = new Map<string, string>();
  for (const [sk, lks] of liveClaims) if (lks.length === 1) joined.set(sk, lks[0] as string);
  const joinedLive = new Set(joined.values());
  /** live key → the row name that stands for it, for page membership and instance counts. */
  const rowOfLive = new Map<string, string>();

  const components: PlanComponent[] = [];
  // Source rows first (code is the authoritative name), tagged both/source-only.
  for (const [sk, c] of srcByKey) {
    const k = liveByKey.has(sk) ? sk : (joined.get(sk) ?? sk);
    const lv = liveByKey.get(k);
    if (lv) rowOfLive.set(k, c.name);
    components.push({
      name: c.name,
      role: c.role,
      scope: c.scope,
      origin: lv ? "both" : "source-only",
      status: "pending",
      file: c.file,
      selector: lv?.selector ?? null,
      ...(c.aliases?.length ? { aliases: c.aliases } : {}),
      ...(lv?.extra ?? {}),
      ...(lv ? renderingOfRole(k) : {}),
      ...(k !== sk && lv ? { liveName: lv.role } : {}),
      ...(lv?.extra.nameFrom === "manifest" && pagesWith(k) > 0 ? { pages: pagesWith(k) } : {}),
      reference: null,
      verified: null,
    });
  }
  // Live-only rows: seen in the DOM but with no source file.
  for (const [k, c] of liveByKey) {
    if (srcByKey.has(k) || joinedLive.has(k)) continue;
    components.push({
      name: c.role,
      role: c.role,
      scope: c.scope,
      origin: "live-only",
      status: "pending",
      file: null,
      selector: c.selector,
      ...c.extra,
      ...renderingOfRole(k),
      ...(c.extra.nameFrom === "manifest" && pagesWith(k) > 0 ? { pages: pagesWith(k) } : {}),
      reference: null,
      verified: null,
    });
  }

  const plan: MigrationPlan = {
    url: bundle.url,
    timestamp: bundle.timestamp,
    source: {
      kind: source.kind,
      label: source.label,
      dir: source.dir,
      notes: inventory.notes,
      ...(input.searched ? { searched: input.searched } : {}),
      ...(input.project ? { project: input.project } : {}),
    },
    target: { name: bundle.target ?? null },
    ...(bundle.discovery ? { discovery: bundle.discovery } : {}),
    pages: bundle.pages.map((p, i) => ({
      path: p.path,
      kind: p.kind,
      ...(p.kindEvidence ? { kindEvidence: p.kindEvidence } : {}),
      ...(p.template ? { template: p.template } : {}),
      // Only a page that HAD deferred content says anything: a page with none
      // carries no field, so its row is exactly what it was before.
      ...(p.deferral && p.deferral.found > 0 ? { deferral: p.deferral } : {}),
      // Only types occurring more than once on this page; absent = once.
      ...(() => {
        const many = [...(perPage[i] ?? [])].filter(([, n]) => n > 1);
        if (many.length === 0) return {};
        const names: Record<string, number> = {};
        for (const [k, n] of many) {
          const row = components.find(
            (r) => key(r.name) === (rowOfLive.get(k) ? key(rowOfLive.get(k) as string) : k),
          );
          names[row?.name ?? k] = n;
        }
        return { instances: names };
      })(),
      status: "pending" as const,
      // The capture already knows which components each page holds; carrying it here is what
      // makes per-page work possible. Names are resolved back to plan rows through `key()`.
      components: dedupe(
        (p.components ?? []).map(
          (c) =>
            rowOfLive.get(key(c.role)) ??
            components.find((row) => key(row.name) === key(c.role))?.name ??
            c.role,
        ),
      ),
    })),
    components,
  };
  const declared = bundle.pages.flatMap((p) =>
    p.declared?.length ? [{ path: p.path, kind: p.kind, views: p.declared }] : [],
  );
  return declared.length ? withDeclared(plan, declaredPlan(declared)) : plan;
}

/**
 * The plan with the declared pages' rows in place of the detector's (`declared-plan.ts`). A source row keeps its
 * file and joins the declared row of its name; a detector row stays only while a page with no declared sections
 * still lists it, and the detector's header and footer only while such a page exists.
 */
export function withDeclared(plan: MigrationPlan, dp: DeclaredPlan): MigrationPlan {
  const paths = new Set(dp.pages.map((p) => p.path));
  const others = plan.pages.filter((p) => !paths.has(p.path));
  const used = new Set(others.flatMap((p) => p.components ?? []).map(key));
  const rows = dp.rows.map((r) => {
    const src = plan.components.find((c) => c.file && key(c.name) === key(r.name));
    return src ? { ...r, origin: "both" as const, file: src.file } : r;
  });
  const taken = new Set(rows.map((r) => key(r.name)));
  const kept = plan.components.filter(
    (c) =>
      !taken.has(key(c.name)) &&
      (c.origin !== "live-only" ||
        used.has(key(c.name)) ||
        (c.scope === "global" && others.length > 0)),
  );
  return {
    ...plan,
    pages: plan.pages.map((p) => {
      const d = dp.pages.find((x) => x.path === p.path);
      if (!d) return p;
      const { instances: _, ...rest } = p;
      return {
        ...rest,
        components: d.components ?? [],
        ...(d.instances ? { instances: d.instances } : {}),
        sections: d.sections,
        coverage: d.coverage,
      };
    }),
    components: [...rows, ...kept],
  };
}

/**
 * Carry human decisions from an existing plan onto a freshly built one.
 *
 * `buildMigrationPlan` writes every row `pending`, because it only knows the capture. But the
 * plan also holds things no capture can reproduce: what was ported, what divergence was
 * accepted, which component is deliberately ahead of prod and why, what was verified against
 * what. Re-running `parity migrate` without merging silently reverts all of it — and once the
 * plan is committed (which it should be), that lands as a diff nobody wrote.
 *
 * The fresh capture owns the row SET; the previous plan owns the decisions. Rows that vanished
 * from the capture are reported rather than dropped quietly — a decision disappearing is exactly
 * the kind of thing that should never be silent.
 */
export function mergePlanDecisions(
  fresh: MigrationPlan,
  previous: MigrationPlan | null,
): {
  plan: MigrationPlan;
  carried: string[];
  /** Duplicate rows (source row + DOM-named row) folded into one, as `old → kept`. */
  folded: string[];
  /** Rows kept although the fresh capture no longer sees them. */
  keptUncaptured: string[];
  /** @deprecated Nothing is dropped any more. Kept so callers do not break. */
  droppedWithDecisions: string[];
} {
  if (!previous)
    return { plan: fresh, carried: [], folded: [], keptUncaptured: [], droppedWithDecisions: [] };

  const prevByKey = new Map(previous.components.map((c) => [key(c.name), c]));
  const carried: string[] = [];

  for (const row of fresh.components) {
    const prev = prevByKey.get(key(row.name));
    if (!prev) continue;
    if (prev.status !== "pending") row.status = prev.status;
    if (prev.statusSource) row.statusSource = prev.statusSource;
    if (prev.reference) row.reference = prev.reference;
    if (prev.verified) row.verified = prev.verified;
    if (prev.provenance) row.provenance = prev.provenance;
    // Measured, so the newest reading holds; a capture that did not read it does not erase the last one.
    if (prev.rendering) row.rendering ??= prev.rendering;
    // Recorded openings are placed again from the recording (`placeOpenings`); until then the last placing holds.
    if (prev.opens) row.opens ??= prev.opens;
    if (prev.closedEmpty) row.closedEmpty ??= prev.closedEmpty;
    if (prev.selectorPinned && prev.selector) {
      row.selector = prev.selector;
      row.selectorPinned = true;
    }
    if (prev.status !== "pending" || prev.reference || prev.verified) carried.push(row.name);
  }

  // Plans written before the source/DOM join list one component twice: the source row, and a
  // live-only row under the DOM name. The fresh row now carries both names (`liveName`), so the
  // old duplicate folds into it instead of lingering as a kept-uncaptured row — and any decision
  // on it fills what the fresh row has not decided, never overrides one.
  const folded: string[] = [];
  const freshByLive = new Map(
    fresh.components.filter((c) => c.liveName).map((c) => [key(c.liveName as string), c]),
  );
  const foldedKeys = new Set<string>();
  for (const prev of previous.components) {
    const row = freshByLive.get(key(prev.name));
    if (!row || key(prev.name) === key(row.name)) continue;
    if (row.status === "pending" && prev.status !== "pending") {
      row.status = prev.status;
      if (prev.statusSource) row.statusSource = prev.statusSource;
    }
    row.reference ??= prev.reference;
    row.verified ??= prev.verified;
    row.provenance ??= prev.provenance;
    if (prev.selectorPinned && prev.selector && !row.selectorPinned) {
      row.selector = prev.selector;
      row.selectorPinned = true;
    }
    row.foldedFrom = [...(row.foldedFrom ?? []), prev.name];
    foldedKeys.add(key(prev.name));
    folded.push(`${prev.name} → ${row.name}`);
  }

  // The capture owns the CAPTURED row set — it cannot own rows it is
  // structurally unable to see. Two kinds have to survive it:
  //
  //   `origin: "manual"` — added by hand precisely BECAUSE detection missed the
  //   component. A zero-height overlay header is the real example: created with
  //   `plan set-status --create global`, given an `as-is` decision and a written
  //   reason, and then deleted by the next capture, because a manual row is by
  //   definition never in one. That made `--create` a way to record a decision
  //   with a hidden expiry date.
  //
  //   Anything else carrying a decision — a status past `pending`, a reference,
  //   a verification. Detection is heuristic and its output moves between runs;
  //   dropping the row loses the one thing in this file no rerun can reproduce.
  //   Warning about it was not enough: a warning scrolls past, and what it
  //   warned about was already gone from the file on disk.
  const freshKeys = new Set(fresh.components.map((c) => key(c.name)));
  const keptUncaptured: string[] = [];
  for (const prev of previous.components) {
    if (freshKeys.has(key(prev.name)) || foldedKeys.has(key(prev.name))) continue;
    const hasDecision =
      prev.status !== "pending" || Boolean(prev.reference) || Boolean(prev.verified);
    if (prev.origin !== "manual" && !hasDecision) continue;
    fresh.components.push(prev);
    keptUncaptured.push(prev.name);
  }

  const prevPages = new Map(previous.pages.map((p) => [p.path, p]));
  for (const page of fresh.pages) {
    const prev = prevPages.get(page.path);
    if (prev?.status && prev.status !== "pending") page.status = prev.status;
    // The card outlives the capture. Losing this link would orphan the client's comments and
    // make the next sync create a duplicate board.
    if (prev?.boardItemId) page.boardItemId = prev.boardItemId;
    // A live lease belongs to a worker mid-page; dropping it on a re-capture would let a second
    // worker claim the same row.
    if (prev?.claim) page.claim = prev.claim;
    // What closed (or reopened) the page: without it a carried `done` reads as a person's and is never reopened.
    if (prev?.closed) page.closed = prev.closed;
    if (prev?.navigation) page.navigation = prev.navigation;
  }

  // Same rule for pages: a decided page the capture stopped sampling keeps its
  // decision rather than reverting to unknown.
  const freshPaths = new Set(fresh.pages.map((p) => p.path));
  for (const prev of previous.pages) {
    if (freshPaths.has(prev.path)) continue;
    // A site-index row is the crawl's, not the capture's: it is kept even pending, or its board card
    // is orphaned and the next crawl adds it again.
    // A live lease and a reopen record are the run's, not the capture's: a reopened page is `pending` with its
    // `closed`, and dropping either would let a second worker claim it or lose why it was reopened.
    if (prev.status === "pending" && prev.from !== "site-index" && !prev.claim && !prev.closed)
      continue;
    fresh.pages.push(prev);
    keptUncaptured.push(prev.path);
  }

  if (previous.telemetry) fresh.telemetry = previous.telemetry;
  // A capture that resumed from cached phases did not re-discover: keep what the last one recorded.
  if (!fresh.discovery && previous.discovery) fresh.discovery = previous.discovery;

  return { plan: fresh, carried, folded, keptUncaptured, droppedWithDecisions: [] };
}

const PLAN_FILE = "migration-plan.json";

/** Statuses that mean "no further work", whatever the reason. */
const SETTLED = new Set<ComponentStatus>(["done", "as-is", "upgrade", "skipped", "vanished"]);

/** Read `migration-plan.json` from a run dir, or null when absent. */
export function loadPlan(dir: string): MigrationPlan | null {
  const p = join(dir, PLAN_FILE);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as MigrationPlan;
}

/** Write `migration-plan.json` to a run dir (the orchestrator updates it in-place). */
export function savePlan(dir: string, plan: MigrationPlan): void {
  // Through a rename, as `writeStateAtomic`: a process killed mid-write must leave the old plan, never half of one,
  // which every reader takes for "no plan" and the page loop refuses to go on from.
  const file = join(dir, PLAN_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

/**
 * Flip one component's porting status, matching `name` with the same
 * case/separator-insensitive rule the reconciler uses. Mutates the plan in
 * place; returns the matched row, or null when no component matches. Backs the
 * `parity plan set-status` command the orchestrator calls instead of hand-editing
 * the JSON.
 */
export function setComponentStatus(
  plan: MigrationPlan,
  name: string,
  status: ComponentStatus,
  opts: {
    create?: { scope: "global" | "page"; role?: string };
    note?: string;
    /** Who is setting it; a direct call is a person or the orchestrator, so default `human`. */
    source?: StatusSource;
  } = {},
): PlanComponent | null {
  const k = key(name);
  const component = plan.components.find((c) => key(c.name) === k);
  if (!component && !opts.create) return null;
  // Enforced here rather than in each caller (CLI, cockpit, MCP) so no write path can record a
  // `vanished` row without saying when it was seen and why it is gone. Thrown before any mutation.
  const given = opts.note?.trim() ?? "";
  if (status === "vanished" && !given && !component?.reference?.note?.trim()) {
    throw new Error(
      '`vanished` needs a note — "<capture date>: <why it is gone from prod>". Without it the row reads as a forgotten gap.',
    );
  }
  const withNote = (c: PlanComponent) => {
    if (given) {
      c.reference = {
        url: c.reference?.url ?? "",
        selector: c.reference?.selector ?? null,
        note: given,
        ...(c.reference?.design ? { design: c.reference.design } : {}),
        ...(c.reference?.designNode ? { designNode: c.reference.designNode } : {}),
      };
    }
    return c;
  };
  if (component) {
    component.status = status;
    component.statusSource = opts.source ?? "human";
    return withNote(component);
  }
  if (!opts.create) return null;

  // A capture can miss a component that exists — a zero-height overlay header
  // was dropped by the detector's area filter on a real migration, leaving the
  // plan unable to hold a decision about the one global whose difference was
  // deliberate and permanent. `origin: "manual"` keeps that visible: it did not
  // come from code or from the DOM, somebody added it.
  const created: PlanComponent = {
    name,
    role: opts.create.role ?? name,
    scope: opts.create.scope,
    origin: "manual",
    status,
    statusSource: opts.source ?? "human",
    file: null,
    selector: null,
    reference: null,
    verified: null,
  };
  plan.components.push(created);
  return withNote(created);
}

/**
 * Record where a shipped component came from. Mutates in place; returns the
 * matched row or null.
 */
export function setComponentProvenance(
  plan: MigrationPlan,
  name: string,
  provenance: "library" | "built",
): PlanComponent | null {
  const k = key(name);
  const component = plan.components.find((c) => key(c.name) === k);
  if (!component) return null;
  component.provenance = provenance;
  return component;
}

/**
 * Count one human intervention against a page.
 *
 * Deliberately a counter and not a log: the plan is committed, and the useful
 * signal is the magnitude (one versus fourteen), not the transcript. Returns
 * the new count.
 */
export function recordTouch(plan: MigrationPlan, path: string): number {
  const page = findPage(plan, path);
  // Unknown paths still count. A person pointing at something on a page the
  // capture never sampled is exactly the case worth knowing about, and dropping
  // it would make the metric flatter than reality.
  const kk = page?.path ?? path;
  plan.telemetry ??= {};
  plan.telemetry.touches ??= {};
  const next = (plan.telemetry.touches[kk] ?? 0) + 1;
  plan.telemetry.touches[kk] = next;
  return next;
}

/** Total human interventions across every page, or 0 when none were recorded. */
export function totalTouches(plan: MigrationPlan): number {
  return Object.values(plan.telemetry?.touches ?? {}).reduce((a, b) => a + b, 0);
}

/** How many settled components were reused from the library vs written here. */
export function provenanceCounts(plan: MigrationPlan): {
  library: number;
  built: number;
  unrecorded: number;
} {
  let library = 0;
  let built = 0;
  let unrecorded = 0;
  for (const c of plan.components) {
    if (c.provenance === "library") library++;
    else if (c.provenance === "built") built++;
    else unrecorded++;
  }
  return { library, built, unrecorded };
}

/**
 * Flip one page's readiness. Paths match exactly, then leniently (trailing
 * slash / missing leading slash), so `home`, `/home` and `/home/` all hit the
 * same row. Mutates in place; returns the matched row or null.
 */
export function setPageStatus(
  plan: MigrationPlan,
  path: string,
  status: PageStatus,
): PlanPage | null {
  const page = findPage(plan, path);
  if (!page) return null;
  page.status = status;
  return page;
}

/**
 * Locate a page by path: exact first, then leniently (trailing slash / missing leading slash),
 * so `home`, `/home` and `/home/` all hit the same row. Shared by every page-scoped read.
 */
export function findPage(plan: MigrationPlan, path: string): PlanPage | null {
  const norm = (p: string) => `/${p.trim().replace(/^\/+|\/+$/g, "")}` || "/";
  const target = norm(path);
  return (
    plan.pages.find((p) => p.path === path) ??
    plan.pages.find((p) => norm(p.path) === target) ??
    null
  );
}

/**
 * Add a page the capture missed. MERGE only: a path already in the plan (under the same lenient
 * match every page command uses) is returned untouched, because the existing row carries decisions
 * and component edges no re-add can reproduce. Components stay absent = "unknown", not "none".
 */
export function addPlanPage(
  plan: MigrationPlan,
  input: { path: string; kind?: string; kindEvidence?: string },
): { page: PlanPage; added: boolean } {
  const existing = findPage(plan, input.path);
  if (existing) return { page: existing, added: false };
  const page: PlanPage = {
    path: input.path,
    kind: input.kind ?? "other",
    ...(input.kindEvidence ? { kindEvidence: input.kindEvidence } : {}),
    status: "pending",
  };
  plan.pages.push(page);
  return { page, added: true };
}

/**
 * A component added by hand, on a page. `origin: "manual"`: nobody captured it and no source code
 * defines it, a person (or an agent reading a design) said it exists. An existing row keeps
 * everything it has and only gains the page edge.
 */
export function addPlanComponent(
  plan: MigrationPlan,
  input: { name: string; page: string },
): { component: PlanComponent; added: boolean; page: PlanPage | null } {
  const page = findPage(plan, input.page) ?? null;
  const k = key(input.name);
  let component = plan.components.find((c) => key(c.name) === k);
  const added = !component;
  if (!component) {
    component = { name: input.name, role: "component", scope: "page", origin: "manual", status: "pending", file: null, selector: null };
    if (page) plan.components.push(component);
  }
  if (page && !(page.components ?? []).some((c) => key(c) === k)) page.components = [...(page.components ?? []), component.name];
  return { component, added, page };
}

/**
 * Lease timing. A worker renews every {@link CLAIM_RENEW_MS}; a claim not renewed for
 * {@link CLAIM_TTL_MS} is expired and any worker may take it over. Six missed beats before
 * takeover, so one slow tool call does not hand a live worker's row to another.
 */
export const CLAIM_TTL_MS = 90_000;
export const CLAIM_RENEW_MS = 15_000;

export function isExpired(claim: PageClaim, now: number): boolean {
  if (claim.host && claim.host === hostname() && Number(claim.pid) > 0)
    return !alive(Number(claim.pid), claim.pst || undefined);
  return now - (Date.parse(claim.heartbeatAt) || 0) >= CLAIM_TTL_MS;
}

/**
 * Claim a page. `path` omitted = the first `pending`, then `code`, page nobody holds live (what a
 * worker asks for). Returns the new token, `"held"` when the named page has a live claim, or null
 * when there is no such page / nothing left to claim. Only an EXPIRED claim is taken over: that is
 * the recovery path for a worker that died holding a row.
 */
export function claimRow(
  plan: MigrationPlan,
  path: string | undefined,
  by: string,
  now: number,
  holder?: Pick<PageClaim, "host" | "pid" | "pst">,
): { page: PlanPage; token: string } | "held" | null {
  const free = (p: PlanPage) => !p.claim || isExpired(p.claim, now);
  const page =
    path !== undefined
      ? findPage(plan, path)
      : (plan.pages.find((p) => (p.status ?? "pending") === "pending" && free(p)) ??
        plan.pages.find((p) => p.status === "code" && free(p)) ??
        null);
  if (!page) return null;
  if (!free(page)) return "held";
  const token = randomUUID();
  page.claim = { token, by, heartbeatAt: new Date(now).toISOString(), ...holder };
  return { page, token };
}

/**
 * Renew a lease, or check one before a write. `claim-lost` = the row is no longer held under this
 * token (taken over after expiry, or released): the worker must stop writing to it. An expired
 * claim nobody took over yet is still renewable — the fence is the token, not the clock.
 */
export function heartbeat(
  plan: MigrationPlan,
  path: string,
  token: string,
  now: number,
): "ok" | "claim-lost" | null {
  const page = findPage(plan, path);
  if (!page) return null;
  if (page.claim?.token !== token) return "claim-lost";
  page.claim.heartbeatAt = new Date(now).toISOString();
  return "ok";
}

/** Drop a lease, only under its own token. */
export function releaseRow(
  plan: MigrationPlan,
  path: string,
  token: string,
): "ok" | "claim-lost" | null {
  const page = findPage(plan, path);
  if (!page) return null;
  if (page.claim?.token !== token) return "claim-lost";
  page.claim = undefined;
  return "ok";
}

/** Pages whose lease ran out: a worker died or stalled holding them. */
export function expiredClaims(plan: MigrationPlan, now: number): PlanPage[] {
  return plan.pages.filter((p) => p.claim && isExpired(p.claim, now));
}

/** Remember which card mirrors a page. Returns the page, or null when the path is unknown. */
export function setPageBoardItemId(
  plan: MigrationPlan,
  path: string,
  boardItemId: string,
): PlanPage | null {
  const page = findPage(plan, path);
  if (!page) return null;
  page.boardItemId = boardItemId;
  return page;
}

export interface PlanProgress {
  components: {
    total: number;
    byStatus: Record<ComponentStatus, number>;
    /** Names that need no further work — `done`, `as-is`, `upgrade`, `skipped`, `vanished`. */
    settled: string[];
    /**
     * The two deliberate outcomes, kept apart from `settled` because "we tolerated a
     * difference" and "we did it better" are the two lines a stakeholder actually asks about.
     */
    accepted: { asIs: string[]; upgrade: string[] };
    /**
     * `settled` split by the reason, so a component that was actually ported and validated
     * (`done`) isn't reported the same way as one nobody touched on purpose (`skipped`) —
     * `as-is`/`upgrade` are already split out into `accepted` above.
     */
    settledByStatus: { done: string[]; skipped: string[]; vanished: string[] };
    /** Names still to build — `pending` + `partial` (partial flagged separately). */
    remaining: { name: string; status: ComponentStatus; scope: string; origin: ComponentOrigin }[];
    /**
     * The headline, over the components something located (see `progress.ts`), with ported vs
     * measured told apart. `settled`/`remaining` above stay as the statuses people decided.
     */
    measure: ComponentMeasure;
  };
  pages: {
    total: number;
    byStatus: Record<PageStatus, number>;
    /** Pages with code but no published content — the usual FastStore blocker. */
    awaitingContent: string[];
    remaining: { path: string; kind: string; status: PageStatus }[];
  };
}

/**
 * The migration's real state at a glance: what is settled, what remains, and
 * which pages have code but no content. This is the inventory the orchestrator
 * must read BEFORE triaging anything — without it, "what's missing" is unknown
 * and a survey degenerates into a lint pass over whatever the repo happens to
 * contain. Pure — unit-tested.
 */
export function planProgress(plan: MigrationPlan): PlanProgress {
  const compByStatus: Record<ComponentStatus, number> = {
    pending: 0,
    partial: 0,
    done: 0,
    "as-is": 0,
    upgrade: 0,
    skipped: 0,
    vanished: 0,
  };
  const settled: string[] = [];
  const settledByStatus: PlanProgress["components"]["settledByStatus"] = {
    done: [],
    skipped: [],
    vanished: [],
  };
  const accepted: PlanProgress["components"]["accepted"] = { asIs: [], upgrade: [] };
  const remaining: PlanProgress["components"]["remaining"] = [];
  for (const c of plan.components) {
    compByStatus[c.status] = (compByStatus[c.status] ?? 0) + 1;
    if (c.status === "as-is") accepted.asIs.push(c.name);
    if (c.status === "upgrade") accepted.upgrade.push(c.name);
    if (c.status === "done") settledByStatus.done.push(c.name);
    if (c.status === "skipped") settledByStatus.skipped.push(c.name);
    if (c.status === "vanished") settledByStatus.vanished.push(c.name);
    if (SETTLED.has(c.status)) settled.push(c.name);
    else
      remaining.push({
        name: c.name,
        status: c.status,
        scope: c.scope ?? "page",
        origin: c.origin,
      });
  }

  const pageByStatus: Record<PageStatus, number> = { pending: 0, code: 0, done: 0, skipped: 0 };
  const awaitingContent: string[] = [];
  const pagesRemaining: PlanProgress["pages"]["remaining"] = [];
  for (const p of plan.pages) {
    const status = p.status ?? "pending";
    pageByStatus[status] = (pageByStatus[status] ?? 0) + 1;
    if (status === "code") awaitingContent.push(p.path);
    if (status !== "done" && status !== "skipped") {
      pagesRemaining.push({ path: p.path, kind: p.kind, status });
    }
  }

  return {
    components: {
      total: plan.components.length,
      byStatus: compByStatus,
      settled,
      settledByStatus,
      accepted,
      remaining,
      measure: measureComponents(planRows(plan)),
    },
    pages: {
      total: plan.pages.length,
      byStatus: pageByStatus,
      awaitingContent,
      remaining: pagesRemaining,
    },
  };
}

/**
 * What to do about one component on one page. Derived from the plan, never stored: a second
 * task store drifts from the plan on the first round, and then neither is trustworthy.
 *
 *  - `build`    — not there yet (`pending` / `partial`).
 *  - `validate` — code exists but was never checked against its reference.
 *  - `upgrade`  — deliberately ahead of prod with no reference to check against, so the only
 *                 honest task is human review. With a reference it becomes `validate`.
 *  - `as-is`    — accepted divergence. No task; listed so nobody re-raises it.
 *  - `settled`  — validated, explicitly skipped, or `vanished` (shipped disabled; prod has
 *                 nothing left to compare it against).
 */
export type Disposition = "build" | "validate" | "upgrade" | "as-is" | "settled";

export interface PageTask {
  name: string;
  disposition: Disposition;
  status: ComponentStatus;
  scope: string;
  origin: ComponentOrigin;
  selector: string | null;
  /**
   * The component's implementation on disk, absolute when the plan knows the source repo.
   *
   * THE SPECIFICATION. The `command` below only says where the target differs; this says what
   * the component is — structure, props, state, and every class a screenshot cannot show. Read
   * it before measuring, on a `validate` row as much as a `build` one: a defect reported on an
   * already-ported component is still a porting task.
   *
   * Null for `live-only` components, which no source file defines. Only then are the captures
   * the specification.
   */
  source: string | null;
  /**
   * What the validation compares against — the reference site, prod, or a design node. For
   * `design`, `url` is `<file>#<nodeId>` (relative to the plan's dir) and `command` is `plan audit`,
   * not `parity section`: there is no page to load on the reference side.
   */
  against: { url: string; kind: "prod" | "reference" | "design" } | null;
  /** Runnable `parity section` invocation, or null when no automatic check is possible. */
  command: string | null;
  /** Why this component is `as-is` / `upgrade`, from its reference note. */
  note: string | null;
}

export interface PagePlan {
  path: string;
  kind: string;
  status: PageStatus;
  /** Null when the plan predates page/component edges — unknown, which is not the same as none. */
  tasks: PageTask[] | null;
  counts: Record<Disposition, number>;
  /** True when nothing is left to build or validate on this page. */
  ready: boolean;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`.replace(/\/$/, "") || base;
}

function shellQuote(value: string): string {
  return /^[\w./:=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Absolute path to a component's implementation, or null when nothing defines it.
 *
 * Both halves already live in the plan — `source.dir` and the component's repo-relative
 * `file` — and were simply never joined for the worksheet, so every consumer that wanted the
 * code had to know to look them up itself. In practice that meant nobody did, and rows were
 * worked from the `parity section` command alone.
 */
function sourcePath(plan: MigrationPlan, c: PlanComponent): string | null {
  if (!c.file) return null;
  const dir = plan.source.dir;
  if (!dir) return c.file;
  return `${dir.replace(/\/+$/, "")}/${c.file.replace(/^\/+/, "")}`;
}

export function disposition(c: PlanComponent): Disposition {
  if (c.status === "pending" || c.status === "partial") return "build";
  if (c.status === "skipped" || c.status === "vanished") return "settled";
  if (c.status === "as-is") return "as-is";
  // A recorded verdict settles the row — but `inconclusive` is not a verdict
  // about the component, it is the instrument saying it could not read this
  // one. Settling on it would drop the row off the worksheet having compared
  // nothing, which is exactly the outcome the page loop refuses: "nothing was
  // measured, so the row stays open".
  // `inherited` is the parent's result, not a reading of this row: it must not settle it either.
  if (c.verified && c.verified.verdict !== "inconclusive" && c.verified.verdict !== "inherited")
    return "settled";
  // `upgrade` is only checkable when someone said what to check it against.
  // A design LINK is not something anything can load, so it does not make the
  // row checkable — it tells the porter what to build. A design NODE is: `plan
  // audit` renders it and judges the candidate against it.
  if (c.status === "upgrade")
    return c.reference?.url || c.reference?.designNode ? "validate" : "upgrade";
  return "validate";
}

/**
 * The per-page worksheet: every component the capture saw on `path`, each with what to do about
 * it and — for the checkable ones — a ready-to-run `parity section` command. Pure; the CLI and
 * the orchestrator both read this instead of re-deriving the rules.
 *
 * `candUrl` is a parameter rather than a plan field on purpose: the plan describes the capture,
 * not whichever environment happens to be running.
 */
export function pagePlan(
  plan: MigrationPlan,
  path: string,
  candUrl?: string,
  /** The plan's dir, so a design row's `plan audit` command finds this plan from any cwd. */
  planDir?: string,
): PagePlan | null {
  const page = findPage(plan, path);
  if (!page) return null;

  const counts: Record<Disposition, number> = {
    build: 0,
    validate: 0,
    upgrade: 0,
    "as-is": 0,
    settled: 0,
  };

  let tasks: PageTask[] | null = null;
  if (page.components) {
    tasks = [];
    for (const name of page.components) {
      const c = plan.components.find((row) => key(row.name) === key(name));
      if (!c) continue;

      const d = disposition(c);
      counts[d] += 1;

      const selector = c.reference?.selector ?? c.selector ?? null;
      const dn = c.reference?.designNode;
      // A design node is the reference even when a url is also set: `plan audit` judges such a row
      // against the design only, so the worksheet must not hand out a prod/reference command for it.
      const kind: "prod" | "reference" | "design" = dn
        ? "design"
        : c.reference?.url
          ? "reference"
          : "prod";
      const refUrl = dn ? `${dn.file}#${dn.nodeId}` : c.reference?.url || plan.url;
      // `plan audit` also finds a design row's element by its section type.
      const locatable = Boolean(selector) || (kind === "design" && Boolean(c.liveType));
      const checkable = d === "validate" && locatable && Boolean(candUrl);
      const command =
        !checkable || !candUrl
          ? null
          : kind === "design"
            ? // `--only` splits on commas; a name holding one is escaped (`\,`) so it stays one name.
              `parity plan audit --cand ${shellQuote(candUrl)}${planDir ? ` --dir ${shellQuote(planDir)}` : ""} --only ${shellQuote(c.name.replace(/,/g, "\\,"))}`
            : selector
              ? `parity section --prod ${shellQuote(joinUrl(refUrl, page.path))} --cand ${shellQuote(
                  joinUrl(candUrl, page.path),
                )} --selector ${shellQuote(selector)}`
              : null;

      tasks.push({
        name: c.name,
        disposition: d,
        status: c.status,
        scope: c.scope ?? "page",
        origin: c.origin,
        selector,
        source: sourcePath(plan, c),
        against: d === "validate" ? { url: refUrl, kind } : null,
        command,
        note: c.reference?.note ?? null,
      });
    }
  }

  return {
    path: page.path,
    kind: page.kind,
    status: page.status ?? "pending",
    tasks,
    counts,
    ready: counts.build === 0 && counts.validate === 0,
  };
}

/**
 * Kanban lane for a page. Derived from {@link pagePlan} — never stored — so it cannot drift
 * from the components' real state the way a hand-typed page status does.
 *
 * `triage` means the scope is unknown (the plan predates page edges, or the capture saw no
 * components), which is NOT the same as "nothing to do" — it needs a human to confirm.
 */
export type PageColumn = "triage" | "backlog" | "building" | "review" | "done" | "skipped";

export interface BoardCard {
  path: string;
  kind: string;
  column: PageColumn;
  /**
   * Page-scope components still to build — this page's actual work queue. Globals are excluded
   * on purpose: they block every page, so repeating them per card is noise (see `Board.shell`).
   */
  blockers: string[];
  counts: Record<Disposition, number>;
  ready: boolean;
  /** Existing card for this page, when the board was already mirrored. */
  boardItemId?: string;
  /** Run dir the card came from, on a board merged across scopes. */
  scope?: string;
}

export interface Board {
  url: string;
  columns: Record<PageColumn, BoardCard[]>;
  /** Shared shell (global scope) still to build — blocks every page at once. */
  shell: string[];
  /**
   * Components the code defines that no captured page uses. Common on `deco-fresh`, whose source
   * inventory walks `sections/*.tsx` with no page association. Listed rather than hidden — they
   * are real work with no lane.
   */
  unassigned: string[];
  /** How many pages the capture SAMPLED. Not the site's total URL count. */
  sampled: number;
}

/** Pure lane derivation. See {@link PageColumn}. */
export function pageColumn(page: PagePlan): PageColumn {
  if (page.status === "skipped") return "skipped";
  if (page.status === "done") return "done";
  // No edges (old plan) or the capture saw nothing — scope unconfirmed, not "done".
  if (page.tasks === null || page.tasks.length === 0) return "triage";
  if (page.ready) return "review";
  const started =
    page.counts.settled + page.counts.validate + page.counts["as-is"] + page.counts.upgrade;
  return started > 0 ? "building" : "backlog";
}

/**
 * The whole migration as a per-page board: every sampled page in its lane, with what is blocking
 * it. This is the view that answers "what is done, what is in flight, what is next" — per page,
 * which is how the work is actually done and how a client reads progress.
 */
export function planBoard(plan: MigrationPlan, candUrl?: string): Board {
  const columns: Record<PageColumn, BoardCard[]> = {
    triage: [],
    backlog: [],
    building: [],
    review: [],
    done: [],
    skipped: [],
  };

  for (const p of plan.pages) {
    const page = pagePlan(plan, p.path, candUrl);
    if (!page) continue;
    const column = pageColumn(page);
    columns[column].push({
      path: page.path,
      kind: page.kind,
      column,
      blockers: (page.tasks ?? [])
        .filter((t) => t.disposition === "build" && t.scope !== "global")
        .map((t) => t.name),
      counts: page.counts,
      ready: page.ready,
      boardItemId: p.boardItemId,
    });
  }

  const onAnyPage = new Set(plan.pages.flatMap((p) => (p.components ?? []).map(key)));
  const shell: string[] = [];
  const unassigned: string[] = [];
  for (const c of plan.components) {
    if (c.scope === "global") {
      if (disposition(c) === "build") shell.push(c.name);
    } else if (!onAnyPage.has(key(c.name))) {
      unassigned.push(c.name);
    }
  }

  return { url: plan.url, columns, shell, unassigned, sampled: plan.pages.length };
}

/** One component recorded differently by two or more scopes. */
export interface ScopeConflict {
  component: string;
  rows: { scope: string; status: ComponentStatus; disposition: Disposition }[];
}

/**
 * One board over several scoped plans (`--dir .parity/<scope>` per owner). Each scope's lanes are
 * derived from its own plan, so the merge only concatenates and tags. A component both plans
 * hold (the shared Header) can disagree — one owner ported it, the other's capture still says
 * pending — and picking either would hide the other owner's decision, so a disagreement is
 * returned as a conflict for a human to settle instead.
 */
export function mergeScopedBoards(
  scoped: { scope: string; plan: MigrationPlan }[],
  candUrl?: string,
): Board & { conflicts: ScopeConflict[] } {
  const merged: Board = {
    url: [...new Set(scoped.map((s) => s.plan.url))].join(", "),
    columns: { triage: [], backlog: [], building: [], review: [], done: [], skipped: [] },
    shell: [],
    unassigned: [],
    sampled: 0,
  };
  const rows = new Map<string, ScopeConflict>();
  for (const { scope, plan } of scoped) {
    const board = planBoard(plan, candUrl);
    for (const column of Object.keys(board.columns) as PageColumn[]) {
      merged.columns[column].push(...board.columns[column].map((card) => ({ ...card, scope })));
    }
    merged.shell.push(...board.shell.map((name) => `${scope}: ${name}`));
    merged.unassigned.push(...board.unassigned.map((name) => `${scope}: ${name}`));
    merged.sampled += board.sampled;
    for (const c of plan.components) {
      const entry = rows.get(key(c.name)) ?? { component: c.name, rows: [] };
      entry.rows.push({ scope, status: c.status, disposition: disposition(c) });
      rows.set(key(c.name), entry);
    }
  }
  const conflicts = [...rows.values()].filter(
    (e) => new Set(e.rows.map((r) => `${r.status}/${r.disposition}`)).size > 1,
  );
  return { ...merged, conflicts };
}

/**
 * Record a validation result. A `done` component with no verification is not the same as a
 * checked one, and `against` is what makes a pass mean anything.
 */
export function setComponentVerified(
  plan: MigrationPlan,
  name: string,
  verdict: VerificationVerdict,
  at: string,
  note?: string,
  detail?: Omit<ComponentVerification, "at" | "verdict" | "against" | "note">,
): PlanComponent | null {
  const k = key(name);
  const component = plan.components.find((c) => key(c.name) === k);
  if (!component) return null;
  // What it was checked against follows from the row, so a caller cannot get the pair wrong.
  const against: ComponentVerification["against"] = component.reference?.designNode
    ? "design"
    : component.reference?.url
      ? "reference"
      : "prod";
  component.verified = { at, verdict, against, ...(note ? { note } : {}), ...detail };
  return component;
}

/** Point a component's comparison at a non-prod reference. */
export function setComponentReference(
  plan: MigrationPlan,
  name: string,
  reference: ComponentReference,
): PlanComponent | null {
  const k = key(name);
  const component = plan.components.find((c) => key(c.name) === k);
  if (!component) return null;
  component.reference = reference;
  return component;
}

/**
 * Source-only components as synthetic `MigratedComponent`s — defined in the
 * code but never seen live, so their capture fields are empty. Merged into the
 * bundle so the exporters and MIGRATION_PROMPT.md list them for porting (they'd
 * otherwise be invisible to an agent reading only the live capture).
 */
export function syntheticSourceComponents(plan: MigrationPlan): MigratedComponent[] {
  return plan.components
    .filter((c) => c.origin === "source-only")
    .map((c) => ({
      role: c.name,
      selector: "",
      html: "",
      computedStyles: null,
      screenshotPath: "",
      assets: { images: [], backgroundImages: [], fonts: [] },
      links: [],
      textContent: [],
      tailwind: [],
      interactions: [],
      scope: c.scope ?? "page",
      synthetic: true,
    }));
}

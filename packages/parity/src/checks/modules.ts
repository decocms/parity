import type { PageGroup } from "../migrate/milestones.ts";
import type { Category, FlowName } from "../types/schema.ts";
import { ALL_CHECKS_BY_NAME } from "./index.ts";

/**
 * Module = a named, selectable slice of the check suite (M3 phase A of the
 * parity 1.0.0 roadmap — docs/ROADMAP-1.0.md). Every check registered in
 * `ALL_CHECKS_BY_NAME` belongs to EXACTLY ONE module — enforced by
 * `tests/checks/modules.test.ts`.
 *
 * This is a SELECTION mechanism only (which checks run, which flows get
 * captured). Per-module scoring/weighting is a separate follow-up phase —
 * intentionally not built here.
 */
export type ModuleName =
  | "e2e"
  | "seo"
  | "visual"
  | "vitals"
  | "cache"
  | "console"
  | "html"
  | "network"
  | "scenarios";

export interface ModuleDef {
  name: ModuleName;
  /** One-liner for --help / `parity list modules` / the interactive prompt. */
  description: string;
  /** Must be keys that exist in `ALL_CHECKS_BY_NAME`. */
  checks: string[];
  /** Flows that must be captured for this module's checks to have data. */
  flows: FlowName[];
  /** Drives whether the sitemap crawl (vitals-pages/visual-pages) runs. */
  needsSitemapPages?: boolean;
  /** Whether this module's checks read the visual-diff capture pass (`--visual-pages`). */
  needsVisualPass?: boolean;
}

export const MODULES: Record<ModuleName, ModuleDef> = {
  e2e: {
    name: "e2e",
    description:
      "Functional flows — purchase journey, search, cart interactions, login, PDP gallery/breadcrumbs, PLP sorting, PLP filter and sort controls, SPA navigation, server-fn hover flood",
    checks: [
      "purchase-journey-flow",
      "cart-reveal-mode-divergence",
      "cart-interactions-flow",
      "search-presence",
      "search-autocomplete",
      "search-results",
      "search-no-results",
      "login-flow",
      "pdp-gallery-related",
      "pdp-breadcrumbs",
      "plp-sorting",
      "plp-controls",
      "datalayer-diff",
      "spa-navigation-flow",
      "serverfn-hover-flood",
      "serverfn-error-body",
      // Reads the `parity sweep` flows (account-area/adversarial/checkout) and skips when none
      // ran. Those flows are NOT in `flows` below on purpose: `parity run --only e2e` must never
      // fire break-it probes or a checkout at a production store it is merely comparing.
      "sweep-flows",
      // Compares the `checkout` flow's panels across sides; skips when the flow did not run (it is
      // not in `flows` below for the same reason as sweep-flows).
      "checkout-panels",
    ],
    flows: [
      "purchase-journey",
      "search",
      "cart-interactions",
      "login",
      // Read-only (page loads, reload, logout); runs in login's context, right after it.
      "account-area",
      "plp",
      "pdp",
      "spa-navigation",
    ],
  },
  seo: {
    name: "seo",
    description:
      "SEO parity — meta tags, deep audit, 404 handling, footer links, pagination, HTTP status",
    checks: [
      "meta-seo-parity",
      "seo-deep-audit",
      "not-found-parity",
      "footer-links-health",
      "nav-links-health",
      "link-target-content",
      "link-destination",
      "favicon-parity",
      "plp-pagination",
      "http-status-parity",
      "redirects-parity",
      "url-compat-sweep",
    ],
    flows: ["homepage", "plp", "pdp"],
    needsSitemapPages: true,
  },
  visual: {
    name: "visual",
    description:
      "Visual regression — heatmap pixel + box-tree diff of sampled pages, banner aspect ratio, cookie/CEP modal layout shift, overlays that swallow clicks on cand only, fixed/sticky bars styled differently at load",
    checks: [
      "visual-regression-keyframes",
      "banner-aspect-ratio",
      "cookie-cep-modal-cls",
      "click-blocker-parity",
      "fixed-style-parity",
    ],
    flows: ["homepage", "plp", "pdp"],
    needsVisualPass: true,
  },
  vitals: {
    name: "vitals",
    description: "Web Vitals (mobile) across the flow pages plus extra sitemap-sampled pages",
    checks: ["web-vitals-mobile"],
    flows: ["homepage", "plp", "pdp"],
    needsSitemapPages: true,
  },
  cache: {
    name: "cache",
    description: "Cache-header coverage parity between prod and cand",
    checks: ["cache-coverage"],
    flows: ["homepage", "plp", "pdp"],
  },
  console: {
    name: "console",
    description: "Browser console error baseline parity",
    checks: ["console-errors-baseline"],
    flows: ["homepage", "plp", "pdp"],
  },
  html: {
    name: "html",
    description:
      "HTML structure — structural diff, lazy sections, first-viewport content in the server response, the two servers' HTML, image loading health, missing picture dimensions, editorial content structure, accessibility structure (headings, landmarks, dialogs)",
    checks: [
      "html-structural-diff",
      "lazy-section-presence",
      "image-loading-health",
      "picture-missing-dims",
      "font-parity",
      "ssr-no-js",
      "first-viewport-ssr",
      "server-html-parity",
      "section-order-parity",
      "content-structure",
      "missing-cta",
      "a11y-structure",
    ],
    flows: ["homepage", "plp", "pdp"],
  },
  network: {
    name: "network",
    description: "Network request summary delta (counts, sizes, failures) between prod and cand, tags and the events a page pushes on load and when a visitor acts on it",
    checks: ["network-summary-delta", "third-party-scripts-parity", "analytics-beacon-parity", "datalayer-on-load", "datalayer-on-action"],
    flows: ["homepage", "plp", "pdp"],
  },
  scenarios: {
    name: "scenarios",
    description:
      "Environment scenarios (--scenario) — the page under slow network, low power / reduced motion, in-app browsers (Instagram, Facebook, WhatsApp) and a return visit, prod × cand under the same condition. Skipped unless the run captured a scenario",
    checks: ["scenario-page-health", "inapp-arrival", "slow-network-ux", "reduced-motion-respect", "returning-visit"],
    flows: [],
  },
};

/** `goLive`: cannot be judged on a local candidate, so it is in no page's score; the closing run and the go-live judge it. */
export type CheckGroup = PageGroup | "goLive";

/**
 * The one map from a check to the group of a page's score it is in (`migrate/milestones.ts`), by WHAT IT JUDGES and not
 * by its module: a module is a unit of selection, and `seo` holds the link checks. Beside `MODULES` and not a field of
 * it for that reason. A check that files findings of two kinds goes where its defect is fixed; the whole check goes,
 * so its counts and its findings never disagree about the group.
 */
export const CHECK_GROUP: Record<string, CheckGroup> = {
  // CSS, sections and their order, texts, images, fonts, heights, animation
  "html-structural-diff": "visual",
  "visual-regression-keyframes": "visual",
  "image-loading-health": "visual", // its missing `alt` is filed as seo: still the image's
  "banner-aspect-ratio": "visual",
  "picture-missing-dims": "visual",
  "font-parity": "visual",
  "fixed-style-parity": "visual",
  "section-order-parity": "visual",
  "lazy-section-presence": "visual",
  "content-structure": "visual",
  "pdp-gallery-related": "visual",
  "a11y-structure": "visual", // headings and landmarks: the same skeleton, read by a screen reader
  "reduced-motion-respect": "visual",
  // Is the page's content in what the server sends: the same sections and texts, one step earlier
  "ssr-no-js": "visual",
  "first-viewport-ssr": "visual",
  "server-html-parity": "visual",
  // It works or it does not
  "console-errors-baseline": "behaviour",
  "click-blocker-parity": "behaviour",
  "missing-cta": "behaviour",
  "nav-links-health": "behaviour",
  "footer-links-health": "behaviour",
  "link-destination": "behaviour",
  "link-target-content": "behaviour",
  "plp-pagination": "behaviour",
  "plp-sorting": "behaviour",
  "plp-controls": "behaviour",
  "search-presence": "behaviour",
  "search-autocomplete": "behaviour",
  "search-results": "behaviour",
  "search-no-results": "behaviour",
  "purchase-journey-flow": "behaviour",
  "cart-reveal-mode-divergence": "behaviour",
  "cart-interactions-flow": "behaviour",
  "checkout-panels": "behaviour",
  "login-flow": "behaviour",
  "spa-navigation-flow": "behaviour",
  "serverfn-error-body": "behaviour",
  "sweep-flows": "behaviour",
  "datalayer-on-load": "behaviour", // the site's own pushes: a local candidate makes them with no container
  "datalayer-on-action": "behaviour",
  "scenario-page-health": "behaviour",
  "inapp-arrival": "behaviour",
  "returning-visit": "behaviour",
  // What a crawler reads
  "meta-seo-parity": "seo",
  "seo-deep-audit": "seo",
  "http-status-parity": "seo",
  "not-found-parity": "seo",
  "redirects-parity": "seo",
  "url-compat-sweep": "seo",
  "favicon-parity": "seo",
  "pdp-breadcrumbs": "seo", // BreadcrumbList, or the markup that stands for it
  // Analytics, third parties, web vitals, cache, network volume
  "web-vitals-mobile": "goLive",
  "cookie-cep-modal-cls": "goLive", // it reads the CLS vital
  "slow-network-ux": "goLive", // LCP and CLS on a slow link
  "cache-coverage": "goLive",
  "network-summary-delta": "goLive",
  "serverfn-hover-flood": "goLive", // how many requests, not whether one works
  "third-party-scripts-parity": "goLive",
  "analytics-beacon-parity": "goLive",
  "datalayer-diff": "goLive",
};

const CATEGORY_GROUP: Record<Category, CheckGroup> = {
  visual: "visual",
  a11y: "visual",
  functional: "behaviour",
  console: "behaviour",
  seo: "seo",
  performance: "goLive",
  network: "goLive",
};

/**
 * The group of a finding. One from a check this version does not have (an old report, a check since renamed) goes by
 * its category, and with no known category it counts as behaviour: a finding dropped for its name would raise a score.
 */
export const groupOfFinding = (i: { check?: string; category?: string }): CheckGroup => {
  const at = <T>(m: Record<string, T>, k: string | undefined) =>
    k !== undefined && Object.hasOwn(m, k) ? m[k] : undefined;
  return at(CHECK_GROUP, i.check) ?? at(CATEGORY_GROUP, i.category) ?? "behaviour";
};

/** Reverse lookup: which module a given check name belongs to. */
export function moduleOfCheck(checkName: string): ModuleName | undefined {
  for (const mod of Object.values(MODULES)) {
    if (mod.checks.includes(checkName)) return mod.name;
  }
  return undefined;
}

export interface ResolveSelectionInput {
  /** Comma-separated module names and/or `check:<name>` entries. */
  only?: string;
  /** Comma-separated module names and/or `check:<name>` entries, subtracted from the base set. */
  skip?: string;
}

export interface ResolveSelectionResult {
  /** Resolved module set (after only/skip applied). */
  modules: ModuleName[];
  /**
   * Union of `MODULES[m].checks` for included modules, PLUS any explicit
   * `check:<name>` entries from `--only` (even if their owning module was
   * otherwise excluded).
   */
  checkNames: Set<string>;
  /** Union of `MODULES[m].flows` for included modules. */
  flows: Set<FlowName>;
  /** Unknown module/check names encountered — caller decides fatal vs warn. */
  errors: string[];
}

const ALL_MODULE_NAMES = Object.keys(MODULES) as ModuleName[];

function isModuleName(s: string): s is ModuleName {
  return Object.hasOwn(MODULES, s);
}

/**
 * Parses a comma-separated `--only`/`--skip` value into module names and
 * explicit `check:<name>` entries. Unknown module/check names are
 * collected into `errors` rather than thrown, so the caller can decide
 * whether to hard-fail (CLI) or just warn.
 */
function parseSelectionList(
  raw: string | undefined,
  errors: string[],
): { modules: Set<ModuleName>; explicitChecks: Set<string> } {
  const modules = new Set<ModuleName>();
  const explicitChecks = new Set<string>();
  if (!raw) return { modules, explicitChecks };
  for (const entryRaw of raw.split(",")) {
    const entry = entryRaw.trim();
    if (!entry) continue;
    if (entry.startsWith("check:")) {
      const checkName = entry.slice("check:".length).trim();
      if (!checkName || !Object.hasOwn(ALL_CHECKS_BY_NAME, checkName)) {
        errors.push(`unknown check "${checkName}" (from "${entry}")`);
        continue;
      }
      explicitChecks.add(checkName);
      continue;
    }
    if (!isModuleName(entry)) {
      errors.push(`unknown module "${entry}" (valid: ${ALL_MODULE_NAMES.join(", ")})`);
      continue;
    }
    modules.add(entry);
  }
  return { modules, explicitChecks };
}

/**
 * Resolves `--only`/`--skip` into the concrete set of modules, check names,
 * and flows a run should exercise. `--only` is the base (defaults to ALL
 * modules when absent); `--skip` subtracts from whatever base was chosen —
 * so `--skip` alone still starts from "everything".
 *
 * `resolveSelection({})` (no only/skip at all) returns all 8 modules
 * already assembled — the full back-compat default, not an empty
 * selection — so "default is default" is cheap to test/reason about.
 */
export function resolveSelection(input: ResolveSelectionInput): ResolveSelectionResult {
  const errors: string[] = [];
  const onlyParsed = parseSelectionList(input.only, errors);
  const skipParsed = parseSelectionList(input.skip, errors);

  const baseModules = input.only ? onlyParsed.modules : new Set<ModuleName>(ALL_MODULE_NAMES);
  for (const m of skipParsed.modules) baseModules.delete(m);

  const checkNames = new Set<string>();
  for (const m of baseModules) {
    for (const c of MODULES[m].checks) checkNames.add(c);
  }
  // Explicit `check:<name>` entries from --only are additive, even if their
  // owning module wasn't otherwise selected.
  for (const c of onlyParsed.explicitChecks) checkNames.add(c);
  // Explicit `check:<name>` entries from --skip are subtractive.
  for (const c of skipParsed.explicitChecks) checkNames.delete(c);

  const flows = new Set<FlowName>();
  for (const m of baseModules) {
    for (const f of MODULES[m].flows) flows.add(f);
  }

  return {
    modules: Array.from(baseModules).sort() as ModuleName[],
    checkNames,
    flows,
    errors,
  };
}

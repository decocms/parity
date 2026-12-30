import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";

/**
 * What a migration turns on and off (`<dir>/.parity/capabilities.json`): the ONE registry, and the
 * one map from a capability to the checks and agents it owns.
 *
 * Same contract as `routes.json`: opt-in, one reader (`parity capabilities --json`), one writer
 * (`parity capabilities set|enable|disable`), and an invalid file is an error, never "all on".
 *
 * The file holds DECISIONS only; whatever nobody decided follows the migration's own record
 * (`siteProfile` and the intake) at read time. A full snapshot would freeze the defaults of the
 * moment: one `disable perf` before discovery records `siteProfile: content` would pin `catalog`
 * on, and the content site would get commerce findings for good.
 */
export const CAPABILITIES = {
  "purchase-journey": {
    description: "cart, minicart and checkout",
    checks: ["purchase-journey-flow", "cart-reveal-mode-divergence", "cart-interactions-flow", "checkout-panels"],
    agents: [],
  },
  catalog: {
    description: "product search, listing and product pages, and moving the product catalog",
    checks: [
      "search-autocomplete",
      "search-results",
      "search-no-results",
      "pdp-gallery-related",
      "pdp-breadcrumbs",
      "plp-pagination",
      "plp-sorting",
      "plp-controls",
    ],
    agents: ["catalog-migrator"],
  },
  "cms-content": { description: "writing content to the target CMS", checks: [], agents: ["cms-writer"] },
  login: { description: "sign-in and the account area", checks: ["login-flow"], agents: [] },
  perf: { description: "Web Vitals and performance work", checks: ["web-vitals-mobile"], agents: ["perf-optimizer"] },
  "browser-sweep": { description: "the `parity sweep` probes", checks: ["sweep-flows"], agents: ["sweeper"] },
} as const satisfies Record<string, { description: string; checks: readonly string[]; agents: readonly string[] }>;

export type Capability = keyof typeof CAPABILITIES;
const IDS = Object.keys(CAPABILITIES) as [Capability, ...Capability[]];

/**
 * Always on, whatever the registry says. Listed (not "everything else") so a new check or agent
 * fails `tests/scope/capabilities.test.ts` until someone decides where it belongs.
 */
export const BASELINE: { checks: readonly string[]; agents: readonly string[] } = {
  checks: [
    "http-status-parity",
    "console-errors-baseline",
    "html-structural-diff",
    "meta-seo-parity",
    "visual-regression-keyframes",
    "network-summary-delta",
    "image-loading-health",
    "banner-aspect-ratio",
    "lazy-section-presence",
    "seo-deep-audit",
    // Not `perf`: a wrong cache is a correctness bug on any site.
    "cache-coverage",
    // Only asks whether the search input opens; a blog has one too. The other `search-*` count products.
    "search-presence",
    "not-found-parity",
    "cookie-cep-modal-cls",
    "click-blocker-parity",
    "fixed-style-parity",
    "first-viewport-ssr",
    "footer-links-health",
    "picture-missing-dims",
    // page_view and friends matter on any site; only its e-commerce events belong to `purchase-journey`.
    "datalayer-diff",
    "spa-navigation-flow",
    "serverfn-hover-flood",
    "serverfn-error-body",
    "favicon-parity",
    "font-parity",
    "content-structure",
    "ssr-no-js",
    "nav-links-health",
    "redirects-parity",
    "url-compat-sweep",
    "third-party-scripts-parity",
    "analytics-beacon-parity",
    "section-order-parity",
    "link-target-content",
    "missing-cta",
    "a11y-structure",
    "scenario-page-health",
    "inapp-arrival",
    "slow-network-ux",
    "reduced-motion-respect",
    "returning-visit",
  ],
  agents: [
    "briefer",
    "builder",
    "card-reviewer",
    "deployer",
    "fallbacker",
    "fixer",
    "hunter",
    "parity-specialist",
    "porter",
    "qa",
    "reconciler",
    "reviewer",
    "runner",
    "scout",
    "security",
    "spa-strategist",
    "triager",
  ],
};

const FILE = "capabilities.json";
const FileSchema = z.object({
  // partialRecord with an enum key refuses an unknown capability instead of dropping it.
  enabled: z.partialRecord(z.enum(IDS), z.boolean()),
  reasons: z.partialRecord(z.enum(IDS), z.string()).default({}),
  preset: z.string().optional(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});
type CapabilitiesFile = z.infer<typeof FileSchema>;

interface CapabilityState {
  enabled: boolean;
  /** `file` = someone decided it; `default` = derived from the migration's record. */
  source: "file" | "default";
  /** Why it is off, or why it is on when the file says so. */
  reason?: string;
}

export type CapabilitiesResolution =
  | { state: "none" | "valid"; capabilities: Record<Capability, CapabilityState>; file?: CapabilitiesFile }
  | { state: "invalid"; file: string; reason: string };

class InvalidFile extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(`${file} is invalid: ${reason}`);
  }
}

function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new InvalidFile(file, `not valid JSON: ${(e as Error).message}`);
  }
}

/** A record the defaults come from. Absent is fine; `null`, a list or a string would read as "nothing recorded" = all on. */
// biome-ignore lint/suspicious/noExplicitAny: both files are read raw, so an older intake never throws here
function readRecord(file: string): any {
  const raw = readJson(file);
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw)))
    throw new InvalidFile(file, "not a JSON object");
  return raw;
}

/**
 * Why each capability starts off. Absent = on: only a recorded answer turns something off.
 * `scope.catalog: false` is NOT read: it means "do not move the catalog between platforms", which
 * most stores answer, and it must not silence the listing and product page checks.
 */
function offByDefault(dir: string): Partial<Record<Capability, string>> {
  const stateFile = join(dir, "migration.json");
  const state = readRecord(stateFile);
  const intake = readRecord(join(dir, "intake.json"));
  // null is the seeded value, before discovery decides. Anything else is a typo, not "a store".
  if (![undefined, null, "content", "commerce"].includes(state?.siteProfile))
    throw new InvalidFile(stateFile, `siteProfile is ${JSON.stringify(state.siteProfile)}, expected "content" or "commerce"`);
  const off: Partial<Record<Capability, string>> = {};
  if ((state?.accounts?.loginTest ?? intake?.accounts?.loginTest) === "none") off.login = "intake: accounts.loginTest is none";
  if (intake?.scope?.cmsContent === false) off["cms-content"] = "intake: scope.cmsContent is false";
  if (state?.siteProfile === "content")
    for (const c of ["purchase-journey", "catalog", "login"] as const) off[c] = "siteProfile: content";
  return off;
}

/** The single reader. `none` = no file, so every value is a default. */
export function resolveCapabilities(dir: string): CapabilitiesResolution {
  const path = join(dir, FILE);
  try {
    const raw = readJson(path);
    const parsed = raw === undefined ? undefined : FileSchema.safeParse(raw);
    if (parsed && !parsed.success) {
      const reason = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      return { state: "invalid", file: path, reason: `${reason} (capabilities: ${IDS.join(", ")})` };
    }
    const file = parsed?.data;
    const off = offByDefault(dir);
    const capabilities = Object.fromEntries(
      IDS.map((id): [Capability, CapabilityState] => {
        const decided = file?.enabled[id];
        const reason = decided === undefined ? off[id] : file?.reasons[id];
        return [
          id,
          {
            enabled: decided ?? !(id in off),
            source: decided === undefined ? "default" : "file",
            // A hand-edited file can turn something off without saying why; say that, never nothing.
            ...(reason ? { reason } : decided === false ? { reason: `no reason recorded in ${FILE}` } : {}),
          },
        ];
      }),
    ) as Record<Capability, CapabilityState>;
    return { state: file ? "valid" : "none", capabilities, ...(file ? { file } : {}) };
  } catch (e) {
    if (e instanceof InvalidFile) return { state: "invalid", file: e.file, reason: e.reason };
    throw e;
  }
}

/**
 * The single write path (CLI and hub): validates, writes atomically, logs
 * `capabilities-changed {by, from, to}`. Throws on an unknown capability, on turning one off with
 * no reason, and on an invalid registry (it is fixed or removed by a person, never replaced).
 */
export function writeCapabilities(dir: string, change: Record<string, boolean>, opts: { by: string; reason?: string }): void {
  const unknown = Object.keys(change).filter((c) => !Object.hasOwn(CAPABILITIES, c));
  if (unknown.length) throw new Error(`unknown capability ${unknown.join(", ")} (capabilities: ${IDS.join(", ")})`);
  if (!Object.keys(change).length) throw new Error(`name at least one capability (${IDS.join(", ")})`);
  const before = resolveCapabilities(dir);
  if (before.state === "invalid") throw new InvalidFile(before.file, before.reason);

  const reason = opts.reason?.trim();
  const enabled = { ...before.file?.enabled };
  const reasons = { ...before.file?.reasons };
  for (const id of Object.keys(change) as Capability[]) {
    const was = before.capabilities[id];
    // Restating an "off" keeps the reason it already had.
    const why = reason || (was.enabled === change[id] ? was.reason : undefined);
    if (!change[id] && !why) throw new Error(`turning ${id} off needs a reason: it is what the report shows`);
    enabled[id] = change[id];
    if (why) reasons[id] = why;
    else delete reasons[id];
  }
  const next: CapabilitiesFile = {
    enabled,
    reasons,
    ...(before.file?.preset ? { preset: before.file.preset } : {}),
    updatedBy: opts.by,
    updatedAt: new Date().toISOString(),
  };
  mkdirSync(dir, { recursive: true });
  const path = join(dir, FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, path);
  const flat = (c: Record<Capability, CapabilityState>) => Object.fromEntries(IDS.map((id) => [id, c[id].enabled]));
  const from = flat(before.capabilities);
  emitEvent(dir, "capabilities-changed", { by: opts.by, from, to: { ...from, ...change } });
}

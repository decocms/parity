import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { recordedProfile } from "../learned/platform.ts";
import type { CheckResult, FlowName } from "../types/schema.ts";

/**
 * What a migration turns on and off (`<dir>/.parity/capabilities.json`): the ONE registry, and the
 * one map from a capability to the checks, flows, agents and readiness items it owns. A flow is listed only when no
 * baseline check needs it (`search` is not: `search-presence` reads it).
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
    flows: ["purchase-journey", "cart-interactions", "checkout"],
    agents: [],
    readiness: ["checkout", "purchase-journey"],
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
    flows: ["plp", "pdp"],
    agents: ["catalog-migrator"],
    readiness: [],
  },
  "cms-content": { description: "writing content to the target CMS", checks: [], flows: [], agents: ["cms-writer"], readiness: [] },
  login: { description: "sign-in and the account area", checks: ["login-flow"], flows: ["login", "account-area"], agents: [], readiness: ["login"] },
  perf: { description: "Web Vitals and performance work", checks: ["web-vitals-mobile"], flows: [], agents: ["perf-optimizer"], readiness: ["perf"] },
  "browser-sweep": { description: "the `parity sweep` probes", checks: ["sweep-flows"], flows: ["adversarial"], agents: ["sweeper"], readiness: ["qa-sweep"] },
} as const satisfies Record<
  string,
  { description: string; checks: readonly string[]; flows: readonly FlowName[]; agents: readonly string[]; readiness: readonly string[] }
>;

/** A baseline check that keeps running without the part that belongs to a capability that is off. */
export const PARTIAL_CHECKS = {
  "purchase-journey": { check: "datalayer-diff", part: "e-commerce events" },
} as const;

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
    "server-html-parity",
    "footer-links-health",
    "picture-missing-dims",
    // page_view and friends matter on any site; only its e-commerce events belong to `purchase-journey`.
    "datalayer-diff",
    "datalayer-on-load",
    "datalayer-on-action",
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
    "link-destination",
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
/** Why a capability starts off: the sentence the CLI prints, and a stable `code` the hub words by. */
type Off = Partial<Record<Capability, { reason: string; code: string }>>;

interface CapabilityState {
  enabled: boolean;
  /** `file` = someone decided it; `default` = derived from the migration's record. */
  source: "file" | "default";
  /** Why it is off, or why it is on when the file says so. */
  reason?: string;
  /** A default's reason as a stable code (`login-test-none`, `cms-content-off`, `content-site`); absent for a decision in the file. */
  reasonCode?: string;
}

interface Resolved {
  state: "none" | "valid";
  capabilities: Record<Capability, CapabilityState>;
  file?: CapabilitiesFile;
}
export type CapabilitiesResolution =
  | Resolved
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
function offByDefault(dir: string, content = false): Off {
  const stateFile = join(dir, "migration.json");
  const state = readRecord(stateFile);
  const intake = readRecord(join(dir, "intake.json"));
  // null is the seeded value, before discovery decides. Anything else is a typo, not "a store".
  if (![undefined, null, "content", "commerce"].includes(state?.siteProfile))
    throw new InvalidFile(stateFile, `siteProfile is ${JSON.stringify(state.siteProfile)}, expected "content" or "commerce"`);
  const off: Off = {};
  if ((state?.accounts?.loginTest ?? intake?.accounts?.loginTest) === "none") off.login = { reason: "intake: accounts.loginTest is none", code: "login-test-none" };
  if (intake?.scope?.cmsContent === false) off["cms-content"] = { reason: "intake: scope.cmsContent is false", code: "cms-content-off" };
  if (content || state?.siteProfile === "content")
    for (const c of ["purchase-journey", "catalog", "login"] as const) off[c] = { reason: content ? "site kind: content" : "siteProfile: content", code: "content-site" };
  return off;
}

function resolved(file: CapabilitiesFile | undefined, off: Off): Resolved {
  const capabilities = Object.fromEntries(
    IDS.map((id): [Capability, CapabilityState] => {
      const decided = file?.enabled[id];
      const reason = decided === undefined ? off[id]?.reason : file?.reasons[id];
      const reasonCode = decided === undefined ? off[id]?.code : undefined;
      return [
        id,
        {
          enabled: decided ?? !(id in off),
          source: decided === undefined ? "default" : "file",
          ...(reasonCode ? { reasonCode } : {}),
          // A hand-edited file can turn something off without saying why; say that, never nothing.
          ...(reason ? { reason } : decided === false ? { reason: `no reason recorded in ${FILE}` } : {}),
        },
      ];
    }),
  ) as Record<Capability, CapabilityState>;
  return { state: file ? "valid" : "none", capabilities, ...(file ? { file } : {}) };
}

/** The single reader. `none` = no file, so every value is a default. `content`: the caller knows the site is, whatever is recorded. */
export function resolveCapabilities(dir: string, content = false): CapabilitiesResolution {
  const path = join(dir, FILE);
  try {
    const raw = readJson(path);
    const parsed = raw === undefined ? undefined : FileSchema.safeParse(raw);
    if (parsed && !parsed.success) {
      const reason = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      return { state: "invalid", file: path, reason: `${reason} (capabilities: ${IDS.join(", ")})` };
    }
    return resolved(parsed?.data, offByDefault(dir, content));
  } catch (e) {
    if (e instanceof InvalidFile) return { state: "invalid", file: e.file, reason: e.reason };
    throw e;
  }
}

/**
 * What the registry becomes with `change` applied; nothing is written. The one validation behind the
 * writer and the preview, so a preview can never accept what the save refuses. Throws on an unknown
 * capability, on turning one off with no reason, and on an invalid registry (it is fixed or removed
 * by a person, never replaced).
 */
function applyChange(dir: string, change: Record<string, boolean>, opts: { by: string; reason?: string }) {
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
  return { before, next };
}

/**
 * The single write path (CLI and hub): validates (`applyChange`), writes atomically, logs
 * `capabilities-changed {by, from, to}`.
 */
export function writeCapabilities(dir: string, change: Record<string, boolean>, opts: { by: string; reason?: string }): void {
  const { before, next } = applyChange(dir, change, opts);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, path);
  const flat = (c: Record<Capability, CapabilityState>) => Object.fromEntries(IDS.map((id) => [id, c[id].enabled]));
  const from = flat(before.capabilities);
  emitEvent(dir, "capabilities-changed", { by: opts.by, from, to: { ...from, ...change } });
}

/** Every capability that is off, with the reason each report shows. Empty = nothing is excluded. */
export type CapabilitiesOff = Partial<Record<Capability, { reason: string; source: "file" | "default" }>>;

/**
 * What a run in `dir` must leave out. Empty when the registry is not in force: no capabilities.json
 * and no recorded `siteProfile`, i.e. outside a migration or before discovery decided. Throws on an
 * invalid registry.
 */
export function capabilitiesOff(dir: string, content = false): CapabilitiesOff {
  const r = resolveCapabilities(dir, content);
  if (r.state === "invalid") throw new InvalidFile(r.file, r.reason);
  return inForce(dir, r) ? offIn(r) : {};
}

const inForce = (dir: string, r: Resolved): boolean => r.state === "valid" || recordedProfile(dir) !== null;

const offIn = (r: Resolved): CapabilitiesOff =>
  Object.fromEntries(
    IDS.filter((id) => !r.capabilities[id].enabled).map((id) => {
      const { reason = "no reason recorded", source } = r.capabilities[id];
      return [id, { reason, source }];
    }),
  );

/**
 * What the hub shows (`GET /api/capabilities`, MCP `CAPABILITIES`). `inForce: false` = a run ignores
 * the states below and does everything. The invalid file is named, not located: this leaves the machine.
 */
export function capabilitiesView(dir: string) {
  const r = resolveCapabilities(dir);
  if (r.state === "invalid") return { state: r.state, file: basename(r.file), reason: r.reason };
  return {
    state: r.state,
    inForce: inForce(dir, r),
    siteProfile: recordedProfile(dir),
    updatedBy: r.file?.updatedBy,
    updatedAt: r.file?.updatedAt,
    capabilities: IDS.map((id) => ({ id, ...r.capabilities[id], ...CAPABILITIES[id] })),
  };
}

interface Affected {
  kind: "check" | "flow" | "agent" | "readiness";
  name: string;
  capability: Capability;
  reason: string;
  /** The check still runs; only this part of it stops. */
  part?: string;
}

const affectedBy = (off: CapabilitiesOff): Affected[] =>
  IDS.flatMap((capability) => {
    const o = off[capability];
    if (!o) return [];
    const c = CAPABILITIES[capability];
    const of = (kind: Affected["kind"], names: readonly string[]) => names.map((name) => ({ kind, name, capability, reason: o.reason }));
    const partial = capability === "purchase-journey" ? PARTIAL_CHECKS[capability] : undefined;
    return [
      ...of("check", c.checks),
      ...(partial ? of("check", [partial.check]).map((a) => ({ ...a, part: partial.part })) : []),
      ...of("flow", c.flows),
      ...of("agent", c.agents),
      ...of("readiness", c.readiness),
    ];
  });

/**
 * What saving `change` would stop and bring back, against what a run in `dir` does TODAY. Not just
 * the changed capabilities: the first save puts the registry in force, so defaults a run was
 * ignoring (an intake with no recorded `siteProfile`) start to count too. Writes nothing; throws
 * exactly when `writeCapabilities` would.
 */
export function previewCapabilities(dir: string, change: Record<string, boolean>, reason?: string): { stops: Affected[]; starts: Affected[] } {
  const { next } = applyChange(dir, change, { by: "preview", reason });
  const was = capabilitiesOff(dir);
  const will = offIn(resolved(next, offByDefault(dir)));
  return {
    stops: affectedBy(will).filter((a) => !was[a.capability]),
    starts: affectedBy(was).filter((a) => !will[a.capability]),
  };
}

/** The migration a single-site command belongs to: where its `--routes` points, else the cwd's `.parity`. */
export const capabilitiesDir = (routes?: string): string =>
  !routes ? ".parity" : routes.endsWith(".json") ? dirname(routes) : routes;

/** For CLI entry points: what is off, or exit 2 with the reason when the registry is invalid. */
export function capabilitiesOffOrExit(dir: string): CapabilitiesOff {
  try {
    return capabilitiesOff(dir);
  } catch (e) {
    if (!(e instanceof InvalidFile)) throw e;
    console.error(`\n  ✖ ${e.message}. Nothing ran: an invalid registry is never read as "all on" (see parity capabilities)\n`);
    process.exit(2);
  }
}

/** The capability that turned this check, flow, agent or readiness item off, or undefined when it applies. */
export function offOwner(off: CapabilitiesOff | undefined, kind: "checks" | "flows" | "agents" | "readiness", name: string) {
  for (const id of IDS) {
    const state = off?.[id];
    if (state && (CAPABILITIES[id][kind] as readonly string[]).includes(name)) return { capability: id, ...state };
  }
  return undefined;
}

/**
 * The checks and flows someone turned ON in the file, whatever the site is. A default "on" is not a decision.
 * `browser-sweep` says that the sweep runs, not that the site sells: its one check carries every sweep finding,
 * so counting it here filed all the store findings of a content site.
 */
export function turnedOn(dir: string): { checks: ReadonlySet<string>; flows: ReadonlySet<string> } {
  const r = resolveCapabilities(dir);
  const on = r.state === "valid" ? IDS.filter((id) => id !== "browser-sweep" && r.file?.enabled[id]) : [];
  return {
    checks: new Set(on.flatMap((id) => [...CAPABILITIES[id].checks])),
    flows: new Set(on.flatMap((id) => [...CAPABILITIES[id].flows])),
  };
}

/** How to undo it: the answer to every request for something that is off. Flags only narrow a run. */
export const offMessage = (what: string, o: { capability: string; reason: string }) =>
  `${what}: capability ${o.capability} is off (${o.reason}). A flag never turns it back on; use \`parity capabilities enable ${o.capability}\``;

/** `--profile commerce` typed where a store capability is off: refused by `run`, `e2e` and `sweep` alike. */
export const profileRefusals = (off: CapabilitiesOff, profile: string | undefined): string[] =>
  profile !== "commerce"
    ? []
    : (["purchase-journey", "catalog"] as const).flatMap((capability) => {
        const o = off[capability];
        return o ? [offMessage("--profile commerce", { capability, ...o })] : [];
      });

/** The whole check was left out. `part` means it ran and only that part was. */
export const isExcluded = (c: Pick<CheckResult, "excluded">): boolean => Boolean(c.excluded && !c.excluded.part);

/** One line per capability: what it left out of these results and why. */
export function excludedLines(checks: Pick<CheckResult, "name" | "excluded">[]): string[] {
  const by = new Map<string, string[]>();
  for (const { name, excluded: e } of checks) {
    if (!e) continue;
    const key = `${e.capability} off (${e.reason})`;
    by.set(key, [...(by.get(key) ?? []), e.part ? `${name} (${e.part})` : name]);
  }
  return [...by].map(([key, names]) => `${key}: ${names.join(", ")}`);
}

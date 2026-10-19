import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserContext, Page } from "playwright";

/**
 * `--browser-policy <file>` — a trusted LOCAL ES module that controls how the
 * browser behind `heatmap` / `section` is launched and what it is allowed to do
 * before a capture.
 *
 * It exists because some comparisons cannot be run with the defaults at all:
 * a page that fires a write on load (newsletter, cart, analytics beacon) has to
 * have that request intercepted BEFORE the first navigation, a run that must
 * preserve the caller's consent state cannot have parity click "accept" for it,
 * and a sandbox with a system Chromium cannot let parity download another one.
 *
 * What it is NOT: a way to change the result. The hooks run on both sides, they
 * are recorded with a content hash in the report so a capture is auditable, and
 * a hook that throws turns the side into an error — which the gate already
 * reads as `inconclusive`, never as `identical`. A policy that hides, restyles
 * or removes app content to make two pages match defeats the comparison; that
 * is a misuse, not a feature, and the hash is there so a reviewer can find it.
 *
 * Deliberately narrow: one file, one default export, four optional fields. No
 * remote URLs, no eval strings, no plugin registry.
 */

/** `auto-accept` is the historic behaviour; `preserve` never clicks a consent button. */
export type ConsentMode = "auto-accept" | "preserve";

export type PolicySide = "prod" | "cand";

export interface PolicyHookInfo {
  side: PolicySide;
  url: string;
}

export interface BrowserPolicy {
  launch?: { executablePath?: string };
  consent?: ConsentMode;
  /** Runs after the context exists and BEFORE any page is created or navigated. */
  configureContext?: (ctx: BrowserContext, info: PolicyHookInfo) => void | Promise<void>;
  /** Runs after the page settled and before anything is measured. */
  preparePage?: (page: Page, info: PolicyHookInfo) => void | Promise<void>;
}

/** What the report carries about the policy — enough to tell two runs' policies apart. */
export interface BrowserPolicyMeta {
  path: string;
  sha256: string;
  bytes: number;
  consent: ConsentMode;
  executablePath: string | null;
  hooks: Array<"configureContext" | "preparePage">;
}

export interface LoadedBrowserPolicy {
  policy: BrowserPolicy;
  meta: BrowserPolicyMeta;
}

const ALLOWED_KEYS = new Set(["launch", "consent", "configureContext", "preparePage"]);

/**
 * Load and validate a policy file. Throws with a readable message on anything
 * unexpected — the caller turns that into `inconclusive`, because running the
 * comparison WITHOUT the policy the user asked for is exactly the silent
 * fallback this file exists to rule out.
 */
export async function loadBrowserPolicy(file: string): Promise<LoadedBrowserPolicy> {
  // A scheme ("https:", "data:", "file:") means the caller is pointing at
  // something other than a plain local path. `file:` would work, but accepting
  // one scheme invites the next; a path is all this needs.
  if (/^[a-z][a-z0-9+.-]*:/i.test(file) && !/^[a-z]:[\\/]/i.test(file)) {
    throw new Error(`browser policy must be a local file path, got "${file}"`);
  }
  const abs = isAbsolute(file) ? file : resolvePath(process.cwd(), file);
  let source: Buffer;
  try {
    if (!statSync(abs).isFile()) throw new Error("not a regular file");
    source = readFileSync(abs);
  } catch (err) {
    throw new Error(`browser policy not readable at ${abs}: ${(err as Error).message}`);
  }
  const sha256 = createHash("sha256").update(source).digest("hex");

  // The hash goes into the import URL so the module that runs is the one that
  // was hashed even if the file is rewritten mid-process (ESM caches by URL).
  const mod = (await import(`${pathToFileURL(abs).href}?sha256=${sha256}`)) as {
    default?: unknown;
  };
  const policy = validatePolicy(mod.default);

  const executablePath = policy.launch?.executablePath ?? null;
  if (executablePath !== null) assertExecutable(executablePath);

  const hooks: BrowserPolicyMeta["hooks"] = [];
  if (policy.configureContext) hooks.push("configureContext");
  if (policy.preparePage) hooks.push("preparePage");

  return {
    policy,
    meta: {
      path: abs,
      sha256,
      bytes: source.length,
      consent: policy.consent ?? "auto-accept",
      executablePath,
      hooks,
    },
  };
}

export function validatePolicy(raw: unknown): BrowserPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("browser policy must `export default` an object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    // An unknown key is most likely a typo ("configureContex"), and a typo
    // here means an interception the author believes is installed is not.
    if (!ALLOWED_KEYS.has(key)) throw new Error(`browser policy: unknown field "${key}"`);
  }
  if (obj.consent !== undefined && obj.consent !== "auto-accept" && obj.consent !== "preserve") {
    throw new Error(`browser policy: consent must be "auto-accept" or "preserve"`);
  }
  for (const hook of ["configureContext", "preparePage"] as const) {
    if (obj[hook] !== undefined && typeof obj[hook] !== "function") {
      throw new Error(`browser policy: ${hook} must be a function`);
    }
  }
  if (obj.launch !== undefined) {
    const launch = obj.launch as Record<string, unknown> | null;
    if (!launch || typeof launch !== "object" || Array.isArray(launch)) {
      throw new Error("browser policy: launch must be an object");
    }
    for (const key of Object.keys(launch)) {
      if (key !== "executablePath")
        throw new Error(`browser policy: unknown launch field "${key}"`);
    }
    if (launch.executablePath !== undefined && typeof launch.executablePath !== "string") {
      throw new Error("browser policy: launch.executablePath must be a string");
    }
  }
  return obj as BrowserPolicy;
}

/** An explicit browser that is missing is an error — never a cue to download one. */
export function assertExecutable(path: string): void {
  try {
    if (!statSync(path).isFile()) throw new Error("not a regular file");
    accessSync(path, constants.X_OK);
  } catch (err) {
    throw new Error(`browser executable not usable at ${path}: ${(err as Error).message}`);
  }
}

/** Whether `settlePage` may click a consent button under this policy. */
export function shouldDismissCookies(policy: BrowserPolicy | undefined): boolean {
  return (policy?.consent ?? "auto-accept") === "auto-accept";
}

/**
 * Run one hook, labelling its failure. The label matters: the error lands in a
 * side's `error`, and "configureContext failed" points at the policy, where a
 * bare "net::ERR_FAILED" would send the reader to the page.
 */
export async function runPolicyHook<T>(
  name: "configureContext" | "preparePage",
  hook: ((target: T, info: PolicyHookInfo) => void | Promise<void>) | undefined,
  target: T,
  info: PolicyHookInfo,
): Promise<void> {
  if (!hook) return;
  try {
    await hook(target, info);
  } catch (err) {
    throw new Error(`browser policy ${name} failed: ${(err as Error)?.message ?? String(err)}`);
  }
}

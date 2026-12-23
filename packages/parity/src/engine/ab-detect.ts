import { createHash } from "node:crypto";
import type { Browser } from "playwright";
import type { Viewport } from "../types/schema.ts";
import { type BoxNode, readBoxTree } from "./box-tree.ts";
import { newContext } from "./browser.ts";
import { stabilizeCarousels } from "./carousel-stabilizer.ts";

/**
 * A/B detection (#487): is prod rendering the same thing to every visitor?
 *
 * A QA capture lands in one bucket and the user's browser in another, and the
 * two then argue about which behaviour "is prod". Opening N fresh contexts and
 * hashing what the selector rendered answers it with evidence; the experiment
 * cookies/keys seen alongside each variant say what to pin with `--prod-cookie`.
 */

/**
 * Names that smell like an experiment. Matched against a camelCase-split name
 * so `vtexAbTest` and `_abtest` hit, while the bare `ab` stays token-bounded —
 * unbounded it matches `tab`, `label`, `cabinet`, which every storefront has.
 */
const EXPERIMENT_NAME =
  /(?:^|[^a-z])ab(?:[^a-z]|test|$)|split|optimi[sz]|experiment|variant|vwo|kameleoon/i;

/** Known A/B SDK globals — present means an experiment runtime loaded, not that this component is in one. */
const AB_SDK_GLOBALS = [
  "optimizely",
  "VWO",
  "_vwo_code",
  "_vis_opt_queue",
  "google_optimize",
  "ABTasty",
  "Kameleoon",
];

export function isExperimentName(name: string): boolean {
  return EXPERIMENT_NAME.test(name.replace(/([a-z])([A-Z])/g, "$1_$2"));
}

/** What one fresh session saw, before filtering. */
export interface RawSession {
  cookies: Array<{ name: string; value: string }>;
  /** localStorage + sessionStorage; the value is what a pin via --prod-storage-state has to reproduce. */
  storage: Array<{ name: string; value: string }>;
  headers: Record<string, string>;
  /** `data-variant=B`, `class~=card--variant-b`, `ab-test=1` — already filtered in the page. */
  attrs: string[];
  globals: string[];
}

/** Experiment signals of one session, as stable sortable strings. */
export function extractSignals(raw: RawSession): string[] {
  const out = new Set<string>();
  for (const c of raw.cookies) if (isExperimentName(c.name)) out.add(`cookie:${c.name}=${c.value}`);
  for (const k of raw.storage)
    if (isExperimentName(k.name)) out.add(`storage:${k.name}=${k.value.slice(0, 40)}`);
  for (const [h, v] of Object.entries(raw.headers))
    if (isExperimentName(h)) out.add(`header:${h}=${v}`);
  for (const a of raw.attrs) out.add(`attr:${a}`);
  for (const g of raw.globals) out.add(`global:${g}`);
  return [...out].sort();
}

/**
 * Structural fingerprint of a box tree: path, tag and layout styles, but no
 * text, no rect and no transform/opacity. Text and product data legitimately
 * differ per request (recommendations, prices, countdowns); rects shift with
 * late-loading images; transform/opacity are wherever an autoplay carousel or
 * fade happened to be. None of those is a variant, and any of them would turn
 * every dynamic page into a false "A/B detected".
 */
export function boxTreeSignature(nodes: BoxNode[]): string {
  const h = createHash("sha256");
  for (const n of nodes) {
    const { transform: _t, opacity: _o, ...styles } = n.styles;
    h.update(`${n.key}|${n.tag}|${JSON.stringify(styles)}\n`);
  }
  return h.digest("hex").slice(0, 12);
}

export interface SessionRead {
  index: number;
  /** null when this session did not load or the selector matched nothing. */
  signature: string | null;
  signals: string[];
  error?: string;
}

interface AbVariant {
  id: string;
  signature: string;
  sessions: number[];
  /** Signals every session of this variant had and not every loaded session had — the pin candidates. */
  signals: string[];
}

export interface AbReport {
  verdict: "ab-detected" | "possible" | "none" | "inconclusive";
  url: string;
  selector: string | null;
  loaded: number;
  sessions: SessionRead[];
  variants: AbVariant[];
  /** Union of every signal seen, distinguishing or not. */
  signals: string[];
  message: string;
}

export function groupVariants(
  url: string,
  selector: string | null,
  sessions: SessionRead[],
): AbReport {
  const loaded = sessions.filter((s) => s.signature !== null);
  const signals = [...new Set(loaded.flatMap((s) => s.signals))].sort();
  const target = selector ?? "the page";
  const base = { url, selector, loaded: loaded.length, sessions, signals };
  if (loaded.length < 2) {
    return {
      ...base,
      verdict: "inconclusive",
      variants: [],
      message: `inconclusive: only ${loaded.length} of ${sessions.length} sessions rendered ${target} — nothing to compare`,
    };
  }
  const inAll = (sig: string) => loaded.every((s) => s.signals.includes(sig));
  const bySig = new Map<string, SessionRead[]>();
  for (const s of loaded)
    bySig.set(s.signature as string, [...(bySig.get(s.signature as string) ?? []), s]);
  const variants: AbVariant[] = [...bySig.entries()].map(([signature, group], i) => ({
    id: String.fromCharCode(65 + i),
    signature,
    sessions: group.map((s) => s.index),
    signals: (group[0]?.signals ?? []).filter(
      (sig) => !inAll(sig) && group.every((s) => s.signals.includes(sig)),
    ),
  }));
  const signalNote = signals.length ? ` (signals: ${signals.join(", ")})` : "";
  if (variants.length === 1) {
    // Same structure, different buckets: the split-test case (#487) — a slide vs
    // a fade over identical markup. Reporting "none" here would send QA back
    // into the A-vs-B argument this command exists to end.
    const differing = signals.filter((sig) => !inAll(sig));
    if (differing.length) {
      return {
        ...base,
        verdict: "possible",
        variants,
        message: `possible A/B on ${target}: structure matches across ${loaded.length} sessions but signals differ: ${differing.join(", ")} — the variants may differ only in behaviour (hover, transition); pin one with --prod-cookie and compare`,
      };
    }
    return {
      ...base,
      verdict: "none",
      variants,
      message: `no A/B detected on ${target}: ${loaded.length} sessions rendered the same structure${signals.length ? ` with the same experiment signals${signalNote}` : ""}`,
    };
  }
  const seen = variants
    .map(
      (v) =>
        `${v.id} (sessions ${v.sessions.join(",")}${v.signals.length ? `; ${v.signals.join(", ")}` : ""})`,
    )
    .join(", ");
  return {
    ...base,
    verdict: "ab-detected",
    variants,
    message: `prod is A/B-testing ${target}: variants seen = [${seen}]${signalNote}`,
  };
}

/**
 * `--prod-cookie name=value` → a Playwright cookie on the prod host. Domain +
 * path `/`, not `url`: Playwright derives the path from the URL's directory,
 * so a cookie pinned from `/masculino/camisetas` would never reach `/`.
 */
export function parseCookieFlags(
  values: string[] | undefined,
  pageUrl: string,
): Array<{ name: string; value: string; domain: string; path: string }> {
  if (!values?.length) return [];
  const domain = new URL(pageUrl).hostname;
  return values.map((v) => {
    const eq = v.indexOf("=");
    // Never echo `v`: a pin cookie is often a bypass token, and this lands in logs.
    if (eq <= 0) throw new Error("cookie pin expects name=value");
    return { name: v.slice(0, eq).trim(), value: v.slice(eq + 1), domain, path: "/" };
  });
}

/** One fresh context, one load, one read. Never throws — a failed session is `signature: null`. */
export async function readAbSession(
  browser: Browser,
  index: number,
  opts: { url: string; selector: string | null; viewport: Viewport; waitMs: number },
): Promise<SessionRead> {
  const ctx = await newContext(browser, { viewport: opts.viewport, hideScrollbars: true });
  try {
    const page = await ctx.newPage();
    const resp = await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await page.waitForTimeout(opts.waitMs);
    await stabilizeCarousels(page);
    const tree = await readBoxTree(page, opts.selector ?? "body");
    const inPage = await page.evaluate(
      ({ sel, globals, pattern }) => {
        const re = new RegExp(pattern, "i");
        const named = (n: string) => re.test(n.replace(/([a-z])([A-Z])/g, "$1_$2"));
        const storage: Array<{ name: string; value: string }> = [];
        for (const s of [localStorage, sessionStorage])
          for (let i = 0; i < s.length; i++) {
            const name = s.key(i) ?? "";
            storage.push({ name, value: s.getItem(name) ?? "" });
          }
        const attrs = new Set<string>();
        const root = (sel ? document.querySelector(sel) : null) ?? document.body;
        for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
          if (attrs.size >= 20) break;
          for (const a of Array.from(el.attributes)) {
            if (a.name === "class") {
              for (const t of a.value.split(/\s+/)) if (t && named(t)) attrs.add(`class~=${t}`);
            } else if (named(a.name.replace(/^data-/, "")))
              attrs.add(`${a.name}=${a.value.slice(0, 40)}`);
          }
        }
        const w = window as unknown as Record<string, unknown>;
        return {
          storage,
          attrs: [...attrs],
          globals: globals.filter((g) => w[g] !== undefined),
        };
      },
      { sel: opts.selector, globals: AB_SDK_GLOBALS, pattern: EXPERIMENT_NAME.source },
    );
    const raw: RawSession = {
      cookies: await ctx.cookies(),
      headers: resp?.headers() ?? {},
      ...inPage,
    };
    return {
      index,
      signature: tree.found ? boxTreeSignature(tree.nodes) : null,
      signals: extractSignals(raw),
      ...(tree.found ? {} : { error: tree.error }),
    };
  } catch (err) {
    return { index, signature: null, signals: [], error: (err as Error).message };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

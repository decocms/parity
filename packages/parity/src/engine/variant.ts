import type { PageCapture, ServingStack, VariantFingerprint } from "../types/schema.ts";
import { isExperimentName } from "./ab-detect.ts";

/**
 * Which build served this page. A store mid-migration often A/B-tests the
 * legacy Fresh build against the new TanStack one on the production domain
 * (oficina: `_deco_bucket=worker:50`), so two captures of prod in the same run
 * can come from different codebases. Compared against a TanStack candidate,
 * the Fresh pages report "+3 scripts", a vitals swing and a different checkout
 * — framework differences that read as migration regressions.
 *
 * Markers, strongest first:
 *  - Fresh:    `__FRSH_STATE` (serialized island props), `/_frsh/js/` runtime,
 *              `island-<name>.js` bundles (survive a CDN path rewrite)
 *  - TanStack: `$_TSR` (router dehydration — present on every SSR'd page)
 * `/assets/*.js` is recorded but never decides: every Vite build ships it.
 * A page carrying both families (a TanStack shell proxying a Fresh fragment)
 * stays `unknown` — guessing a side there is how a mixed-variant guard fires
 * on a run that was not mixed.
 */
const FRESH_MARKERS: Array<[string, RegExp]> = [
  ["__FRSH_STATE", /__FRSH_STATE/],
  ["/_frsh/js", /\/_frsh\/js\//],
  ["island-*.js", /\bisland-[a-z0-9_.-]+\.js\b/i],
];
const TANSTACK_MARKERS: Array<[string, RegExp]> = [["$_TSR", /\$_TSR/]];
const ASSETS_BUNDLE = /<script[^>]+src="[^"]*\/assets\/[^"]+\.js"/i;

/** Response headers that name the serving stack. Values are public — the server sent them to everyone. */
const STACK_HEADERS = ["x-powered-by", "x-deco-platform"];

/**
 * `_deco_bucket` is deco's A/B routing cookie. It does not match the generic
 * experiment-name pattern (no "ab"/"variant" token), and it is the one that
 * decides Fresh vs TanStack, so it is named here explicitly.
 */
export function isAbCookie(name: string): boolean {
  return /bucket/i.test(name) || isExperimentName(name);
}

export function fingerprintVariant(
  html: string,
  headers: Record<string, string>,
  cookieNames: string[],
): VariantFingerprint {
  const signals: string[] = [];
  let fresh = false;
  let tanstack = false;
  for (const h of STACK_HEADERS) {
    const v = headers[h];
    if (!v) continue;
    signals.push(`${h}=${v.slice(0, 60)}`);
    if (/fresh/i.test(v)) fresh = true;
    if (/tanstack/i.test(v)) tanstack = true;
  }
  for (const [label, re] of FRESH_MARKERS)
    if (re.test(html)) {
      signals.push(`fresh:${label}`);
      fresh = true;
    }
  for (const [label, re] of TANSTACK_MARKERS)
    if (re.test(html)) {
      signals.push(`tanstack:${label}`);
      tanstack = true;
    }
  if (ASSETS_BUNDLE.test(html)) signals.push("bundle:/assets/*.js");
  // Names only: a pinned `--prod-cookie` lands in this jar too, and its value
  // must not reach report.json.
  for (const n of [...new Set(cookieNames)].filter(isAbCookie).sort()) signals.push(`cookie:${n}`);
  const stack: ServingStack = fresh === tanstack ? "unknown" : fresh ? "fresh" : "tanstack";
  return { stack, signals };
}

const LABEL: Record<Exclude<ServingStack, "unknown">, string> = {
  fresh: "Fresh",
  tanstack: "TanStack",
};

/**
 * Per-stack page counts of one side, unknowns dropped. Counted per capture
 * key (path × viewport), so a page captured by a flow and again by the visual
 * pass counts once — unless the two captures drew different variants, which is
 * itself the evidence this exists to surface.
 */
export function stackCounts(pages: PageCapture[], keyOf: (p: PageCapture) => string) {
  const seen = new Map<ServingStack, Set<string>>();
  for (const p of pages) {
    const s = p.variant?.stack;
    if (!s || s === "unknown") continue;
    seen.set(s, (seen.get(s) ?? new Set()).add(keyOf(p)));
  }
  return new Map([...seen].map(([s, keys]) => [s, keys.size]));
}

/** "4 pages Fresh, 2 TanStack" — null unless the side saw more than one stack. */
export function describeMix(counts: Map<ServingStack, number>): string | null {
  if (counts.size < 2) return null;
  return [...counts]
    .map(
      ([s, n], i) =>
        `${n}${i === 0 ? (n === 1 ? " page" : " pages") : ""} ${LABEL[s as keyof typeof LABEL]}`,
    )
    .join(", ");
}

import type { CheckResult, Issue, PageCapture } from "../../types/schema.ts";
import { filterInScope, inScope } from "../../scope/routes.ts";
import type { Check, CheckContext } from "../index.ts";
import { captureKey } from "./pairing.ts";

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return url;
  }
};

/** The prod path a capture pairs on (a pinned pair keeps its prod path as `pairKey`). */
const keyPath = (p: PageCapture): string => captureKey(p).split("::")[0] ?? "/";

/**
 * Wrap a check so it only ever judges captures inside `routes.json`.
 *
 * Two different reasons a capture is withheld, with different weight:
 *  - its (pair) path is outside the list: not a unit of this migration, dropped silently on both
 *    sides — it must never become a finding or a card;
 *  - it was requested INSIDE the list but ended up outside (a redirect to another area): the
 *    page was not measured as requested, so it is withheld as inconclusive, never judged and
 *    never a pass. A flow that clicks into the storefront is bounded by exactly this guard.
 *
 * If the scope removed every capture the check had been given, the check is not run: it reports
 * `skipped` saying why, because "no pages" would otherwise read as "no differences".
 */
export function withRouteScope(check: Check): Check {
  const guarded = async (ctx: CheckContext): Promise<CheckResult> => {
    const scope = ctx.scope;
    if (!scope) return check(ctx);

    const redirectedOut = new Map<string, PageCapture>();
    const keep = (pages: PageCapture[]) =>
      pages.filter((p) => {
        if (!inScope(keyPath(p), scope)) return false;
        if (p.finalUrl && inScope(pathOf(p.url), scope) && !inScope(pathOf(p.finalUrl), scope)) {
          redirectedOut.set(captureKey(p), p);
          return false;
        }
        return true;
      });
    const withheldKeys = () => new Set(redirectedOut.keys());
    const prodPages = keep(ctx.prodPages);
    const candPages = keep(ctx.candPages);
    // A key withheld on one side is withheld on both: a one-sided verdict is a guess.
    const bad = withheldKeys();
    const both = (pages: PageCapture[]) => pages.filter((p) => !bad.has(captureKey(p)));

    const offered = ctx.prodPages.length + ctx.candPages.length;
    const left = both(prodPages).length + both(candPages).length;
    if (offered > 0 && left === 0 && bad.size === 0) {
      return {
        name: check.name,
        status: "skipped",
        severity: "low",
        durationMs: 0,
        summary: `nothing compared: all ${offered} capture(s) are outside routes.json`,
        issues: [],
        compared: 0,
        unit: "page",
      };
    }
    const result = await check({ ...ctx, prodPages: both(prodPages), candPages: both(candPages) });
    if (bad.size === 0) return result;
    const issues: Issue[] = [...redirectedOut].map(([key, page]) => ({
      id: `${result.name}:left-scope:${key}`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: key,
      check: result.name,
      summary: `${key}: requested inside routes.json but ended at ${pathOf(page.finalUrl)}, outside it — not measured as requested`,
      details: "The scope bounds what is judged: a page that redirected out of the allow-list is not compared and not a finding.",
    }));
    return {
      ...result,
      status: result.status === "pass" ? "warn" : result.status,
      issues: [...result.issues, ...issues],
      inconclusive: (result.inconclusive ?? 0) + bad.size,
    };
  };
  Object.defineProperty(guarded, "name", { value: check.name });
  return guarded;
}

/**
 * Links a check is about to fetch, narrowed to the allow-list. An in-scope page may link out
 * (a nav full of storefront routes): those are not probed or judged. `dropped` is what the check
 * must say out loud, and an empty `kept` from a non-empty input is "nothing to compare".
 */
export function scopeHrefs<T>(items: T[], ctx: Pick<CheckContext, "scope">, hrefOf: (t: T) => string, base: string) {
  const abs = (t: T): string => {
    try {
      return new URL(hrefOf(t), base).pathname;
    } catch {
      return hrefOf(t);
    }
  };
  return filterInScope(items, ctx.scope, abs);
}

/** `skipped` result for a link check whose every link the scope removed. */
export function allLinksOutOfScope(name: string, dropped: number, start: number): CheckResult {
  return {
    name,
    status: "skipped",
    severity: "low",
    durationMs: Date.now() - start,
    summary: `nothing compared: all ${dropped} link(s) point outside routes.json`,
    issues: [],
    compared: 0,
    unit: "link",
  };
}

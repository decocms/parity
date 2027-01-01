import { diffConsole, parseSectionCrash } from "../diff/console.ts";
import type {
  CheckResult,
  ConsoleEntry,
  EvidenceRef,
  Issue,
  PageCapture,
  Severity,
} from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { STAGING_NOTE, isCandOnStagingHost, registrableDomain } from "./lib/staging.ts";

/**
 * Browser messages that are never a site defect. "Transition was skipped" is the View Transitions
 * API aborting a transition because a navigation landed mid-animation — the harness navigates fast
 * and freezes animations for screenshots, so it fires on whichever side happens to animate. On
 * store-d it was one of the two "live highs", and a manual replay of the same steps on both hosts
 * logged nothing.
 */
const BENIGN = [/\bTransition was (?:skipped|aborted)\b/i];

/** Classes that come from the page's own render, not from timing: no two-flow confirmation, critical. */
const DETERMINISTIC: ReadonlySet<string> = new Set(["hydration", "section-crash"]);

type Verdict = "confirmed" | "unconfirmed" | "shared" | "benign" | "staging";

/**
 * Console-error baseline check. Prod is the baseline: only an error cand shows and prod does not
 * is a candidate defect.
 *
 * Dedup across pages: one issue per normalized error key, with the affected-pages list inline —
 * one domain-key mismatch leaking across home, /s, /search used to be 4-5 identical top issues.
 *
 * A cand-only error is `high` only when it is CONFIRMED: seen on cand in at least two independent
 * flows (separate browser sessions running different steps) and never on prod. Console errors are
 * timing-sensitive, and on store-d the only two highs fired on every page of cand's purchase
 * journey, on no page of the plp/pdp flows that load the very same URLs, and not at all in a manual
 * replay — a harness artefact. Viewports of the same flow do not count as independent: they replay
 * the same steps at the same speed. Hydration errors skip the bar: they come from the SSR output,
 * not from timing. ponytail: a cand-only error on a page only one flow reaches (checkout) can never
 * confirm here — a reload re-check in the browser would lift that ceiling.
 */
export function consoleErrorsBaseline(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const opts = { ignorePatterns: ctx.ignore.ignoreConsolePatterns, errorsOnly: true };
  const keysOf = (p: PageCapture) => diffConsole(p.console, [], opts).prodErrors.map((e) => e.key);

  // The baseline is the whole prod run, not the paired page: an error prod shows anywhere is
  // pre-existing, whichever page cand happened to log it on.
  const prodKeys = new Set(ctx.prodPages.flatMap(keysOf));
  const flowOf = new Map<PageCapture, string>();
  for (const fc of ctx.candFlows) for (const p of fc.pages) flowOf.set(p, fc.flow);
  /** key → independent cand loads (flow name; a page outside any flow is its own load). */
  const candLoads = new Map<string, Set<string>>();
  for (const p of ctx.candPages) {
    const load = flowOf.get(p) ?? `${p.url}@${p.viewport}`;
    for (const k of keysOf(p)) candLoads.set(k, (candLoads.get(k) ?? new Set()).add(load));
  }

  // key → aggregated metadata across all pages where this error appeared
  const byKey = new Map<
    string,
    {
      cls: string;
      sampleText: string;
      pages: string[];
      // First cand screenshot we saw for this error — used as the
      // evidence pointer (good enough; agent reviewers can find others
      // via the page list).
      sampleEvidence: EvidenceRef[];
      /** Every occurrence was a failed request to a third party while cand sits on a staging host. */
      stagingThirdParty: boolean;
      /** Recovered URLs of failed requests — Chrome's "Failed to load resource" line names none. */
      failedUrls: string[];
    }
  >();
  let totalNew = 0;
  const staging = isCandOnStagingHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);

  for (const pair of pairs) {
    const diff = diffConsole(pair.prod.console, pair.cand.console, opts);
    totalNew += diff.newInCand.filter((e) => !prodKeys.has(e.key)).length;
    // Every cand error, shared ones included: an error on both sides is not a cand defect, but it
    // is still noise in prod's logs worth cleaning, so it is reported — low, never failing.
    for (const e of diff.candErrors) {
      const candUrl = pair.cand.finalUrl || pair.cand.url;
      const failed = staging ? failedRequestUrl(e.entry, pair.cand.console, candUrl) : undefined;
      // `null` = a network failure whose URL nothing recovers: on a staging host it cannot be
      // attributed to the site or to a vendor that only resolves on the production domain.
      const stagingThirdParty =
        failed === null || (failed !== undefined && isThirdParty(failed, candUrl));
      const existing = byKey.get(e.key);
      if (!existing) {
        byKey.set(e.key, {
          cls: e.cls,
          sampleText: e.entry.text,
          pages: [pair.key],
          sampleEvidence: [{ kind: "screenshot", path: pair.cand.screenshotPath, label: "cand" }],
          stagingThirdParty,
          failedUrls: failed ? [failed] : [],
        });
      } else {
        if (failed && existing.failedUrls.length < 5) existing.failedUrls.push(failed);
        existing.stagingThirdParty &&= stagingThirdParty;
        if (!existing.pages.includes(pair.key)) existing.pages.push(pair.key);
      }
    }
  }

  const issues: Issue[] = [];
  for (const [key, agg] of byKey) {
    const pageList =
      agg.pages.length <= 5
        ? agg.pages.join(" · ")
        : `${agg.pages.slice(0, 5).join(" · ")} +${agg.pages.length - 5} more`;
    const pageSuffix =
      agg.pages.length === 1
        ? `em ${agg.pages[0]}`
        : `em ${agg.pages.length} páginas (${pageList})`;
    const loads = [...(candLoads.get(key) ?? [])];
    // A vendor host that fails only on cand's staging host (anti-fraud, pixels licensed per domain,
    // or a host that does not resolve off-production) cannot be judged before the domain switch.
    const verdict: Verdict = prodKeys.has(key)
      ? "shared"
      : agg.stagingThirdParty
        ? "staging"
        : BENIGN.some((re) => re.test(agg.sampleText))
          ? "benign"
          : !DETERMINISTIC.has(agg.cls) && loads.length < 2
            ? "unconfirmed"
            : "confirmed";
    // Severity drops with inconclusive: the verdict counts severities of inconclusive issues too.
    const severity: Severity =
      verdict !== "confirmed" ? "low" : DETERMINISTIC.has(agg.cls) ? "critical" : "high";
    // A caught crash is named by what it says: the section and the thrown error, not the first 160
    // characters of a stack.
    const crash = agg.cls === "section-crash" ? parseSectionCrash(agg.sampleText) : undefined;
    const text = crash?.section
      ? `Section "${crash.section}" crashed${crash.error ? `: ${truncate(crash.error, 160)}` : ""}`
      : truncate(agg.sampleText, 160);
    const summary = {
      confirmed: `[${agg.cls}] novo erro de console ${pageSuffix}: ${text}`,
      staging: `[${agg.cls}] novo erro de console ${pageSuffix}: ${text}`,
      shared: `[${agg.cls}] erro pré-existente em prod (também em cand) ${pageSuffix} — vale limpar o log: ${text}`,
      benign: `[${agg.cls}] mensagem benigna do browser ${pageSuffix}: ${text}`,
      unconfirmed: `[${agg.cls}] erro visto em cand numa só flow (${loads.join(", ")}), não reproduzido ${pageSuffix}: ${text}`,
    }[verdict];
    const note = {
      confirmed: "",
      staging: STAGING_NOTE,
      shared: "Prod logs this too: not a cand regression, but noise worth cleaning from the logs.",
      benign:
        "Known-benign browser message (View Transitions API aborting a transition when a navigation lands mid-animation).",
      unconfirmed:
        "Seen on cand in one flow only — the other flows did not show it and prod never did. Not reproduced; re-check by hand before treating it as a regression.",
    }[verdict];
    // Stack positions are the candidate's build at capture time, not the working tree.
    const staleLines = /\.(?:tsx?|jsx?|mjs):\d+/.test(agg.sampleText)
      ? "Line numbers in this stack come from the candidate's build at capture time and may be stale against the working tree; find the code by the section and the thrown error, not by the line."
      : "";
    issues.push({
      id: `console:${hash(key)}`,
      severity,
      // Only a confirmed error is a difference. One prod logs too, or the browser's own message, is
      // reported and costs nothing: no fix on cand closes it, and it would hold the page under 100.
      ...(verdict === "confirmed" ? {} : { inconclusive: true }),
      category: "console",
      page: agg.pages[0],
      check: "console-errors-baseline",
      summary,
      details: `${agg.sampleText}\n\nObserved on: ${agg.pages.join(", ")}${agg.failedUrls.length > 0 ? `\n\nFailed URLs: ${agg.failedUrls.join(", ")}` : ""}${note ? `\n\n${note}` : ""}${staleLines ? `\n\n${staleLines}` : ""}`,
      evidence: agg.sampleEvidence,
    });
  }

  return {
    name: "console-errors-baseline",
    status: issues.some((i) => i.severity === "high" || i.severity === "critical")
      ? "fail"
      : issues.length > 0
        ? "warn"
        : "pass",
    severity: "critical",
    durationMs: Date.now() - start,
    summary:
      issues.length > 0
        ? `${issues.length} erro(s) único(s) em cand (${totalNew} ocorrência(s) nova(s) somando todas as páginas)`
        : `${totalNew} novo(s) erro(s) de console em cand não presentes em prod`,
    issues,
  };
}

/**
 * The URL of a failed request, or `undefined` when the entry is not a network failure.
 *
 * Two shapes reach here. Our own `[request-failed] <url> — net::X` names it. Chrome's
 * "Failed to load resource: net::ERR_NAME_NOT_RESOLVED" does not — the URL lives only in the
 * console message's location. When that is missing, the same failure is usually also among the
 * page's `[request-failed]` lines under the same net:: code (unless the collector dropped it as a
 * tracking pixel). A first-party candidate wins there: if the site's own host failed with that
 * code, that is the failure worth reporting. `null` = a network failure with no recoverable URL.
 */
function failedRequestUrl(
  entry: ConsoleEntry,
  pageConsole: ConsoleEntry[],
  candPageUrl: string,
): string | null | undefined {
  const own = entry.text.match(/^\[request-failed\] (\S+)/)?.[1];
  if (own) return own;
  const code = entry.text.match(/^Failed to load resource: (net::[A-Z_]+)/)?.[1];
  if (!code) return undefined;
  if (entry.location && /^https?:/.test(entry.location)) return entry.location;
  const candidates = pageConsole
    .map((c) => c.text.match(/^\[request-failed\] (\S+) — (\S+)/))
    .filter((m) => m?.[2] === code)
    .map((m) => m![1]!);
  return candidates.find((u) => !isThirdParty(u, candPageUrl)) ?? candidates[0] ?? null;
}

function isThirdParty(url: string, candPageUrl: string): boolean {
  try {
    return (
      registrableDomain(new URL(url).hostname) !== registrableDomain(new URL(candPageUrl).hostname)
    );
  } catch {
    return false;
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

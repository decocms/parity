/**
 * Shared vocabulary for the `parity sweep` flows (adversarial, account-area, checkout).
 *
 * The existing flows record steps and let a dedicated check decide what a failure means. The
 * sweep flows are different in kind: each probe already knows what it was testing, what it
 * expected and how to reproduce it, and that is exactly what a board card needs. So a probe
 * writes its verdict INTO the step (`detail`) and one generic check (`checks/sweep-flows.ts`)
 * turns every `bug` into an Issue — no per-probe check to keep in sync with the probe.
 *
 * Three verdicts, on purpose:
 *   - `ok`            the site behaved;
 *   - `bug`           the site misbehaved, with severity + reproduction;
 *   - `inconclusive`  the probe could not run (selector not found, page never settled). This is
 *                     NOT a site bug and must never be filed as one — on a sweep, "we could not
 *                     verify X" is a coverage gap the summary card lists, not a defect. The user
 *                     was explicit that selector discovery misses on real stores; a miss has to
 *                     read as a miss.
 */

import type { Page } from "playwright";
import type { Issue, StepCapture } from "../../types/schema.ts";
import type { PanelPair } from "./checkout-panels.ts";
import type { FlowContext } from "./shared.ts";
import { screenshotPath, screenshotStable } from "./shared.ts";

type ProbeVerdict = "ok" | "bug" | "inconclusive";

export interface ProbeOutcome {
  verdict: ProbeVerdict;
  /** Required when `verdict === "bug"`. */
  severity?: Issue["severity"];
  summary: string;
  expected?: string;
  actual?: string;
  /** Ordered, human steps. Becomes the card's "how to reproduce". */
  reproduction?: string[];
  url?: string;
  /** Short hint for the fixer — what to look at first. */
  suggestedFix?: string;
  /** Checkout steps: the visible label→value panels (`checkout-panels`). */
  panels?: PanelPair[];
}

/** The `StepCapture.detail` shape the sweep check reads. */
export interface ProbeDetail {
  verdict: ProbeVerdict;
  severity?: Issue["severity"];
  expected?: string;
  actual?: string;
  reproduction?: string[];
  suggestedFix?: string;
  consoleErrors?: string[];
  pageErrors?: string[];
  panels?: PanelPair[];
}

export function isProbeDetail(d: unknown): d is ProbeDetail {
  return (
    !!d &&
    typeof d === "object" &&
    "verdict" in d &&
    ["ok", "bug", "inconclusive"].includes(String((d as { verdict: unknown }).verdict))
  );
}

/**
 * Runtime errors the page threw while a probe ran — the strongest evidence a probe can carry,
 * IF they are new. Real stores throw on every page (`readCookieClient is not defined` and React
 * #418 on each load of the first store this ran against); `audit-console` already reports those.
 * A probe only gets to claim an error it CAUSED, so the collector keeps a baseline of what the
 * site throws anyway (`markBaseline()` after a benign visit) and `novel()` is what probes read.
 */
export interface PageErrorCollector {
  pageErrors: string[];
  dialogs: string[];
  /** Errors seen during benign navigation; anything matching is background noise, not a finding. */
  baseline: Set<string>;
  /** Fold the errors seen so far into the baseline and clear. Call after a known-good page load. */
  markBaseline(): void;
  /** Errors since the last reset that are NOT in the baseline. */
  novel(): string[];
  reset(): void;
}

/** Same error, different page/stack/ids → same key. */
export function errorKey(msg: string): string {
  return msg
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\d+/g, "<n>")
    .slice(0, 120);
}

export function attachPageErrorCollector(page: Page): PageErrorCollector {
  const state: PageErrorCollector = {
    pageErrors: [],
    dialogs: [],
    baseline: new Set(),
    markBaseline() {
      for (const e of state.pageErrors) state.baseline.add(errorKey(e));
      state.reset();
    },
    novel() {
      return state.pageErrors.filter((e) => !state.baseline.has(errorKey(e)));
    },
    reset() {
      state.pageErrors.length = 0;
      state.dialogs.length = 0;
    },
  };
  page.on("pageerror", (err) => {
    state.pageErrors.push(String(err?.message ?? err).slice(0, 300));
  });
  // A dialog left open blocks every later Playwright action, so dismiss it — but remember it:
  // an alert() firing from a search term IS the XSS finding.
  page.on("dialog", (d) => {
    state.dialogs.push(`${d.type()}: ${d.message().slice(0, 200)}`);
    d.dismiss().catch(() => undefined);
  });
  return state;
}

export interface ProbeStepArgs {
  ctx: FlowContext;
  page: Page;
  index: number;
  total: number;
  name: string;
  outcome: ProbeOutcome;
  startedAt: number;
  errors?: PageErrorCollector;
  /** Skip the screenshot (probe already navigated away, or verdict is ok). */
  screenshot?: boolean;
}

/**
 * Build the StepCapture for a probe. `ok` and `inconclusive` map onto `ok`/`skipped` so every
 * existing reader of steps (report, learned-selector promotion) keeps working; the verdict that
 * matters lives in `detail`.
 */
export async function probeStep(args: ProbeStepArgs): Promise<StepCapture> {
  const { ctx, page, index, total, name, outcome, startedAt, errors } = args;
  const status: StepCapture["status"] =
    outcome.verdict === "bug" ? "failed" : outcome.verdict === "ok" ? "ok" : "skipped";
  const shot = screenshotPath(ctx, `sweep-${name}`);
  const wantShot = args.screenshot ?? outcome.verdict !== "ok";
  if (wantShot) await screenshotStable(page, { path: shot }).catch(() => undefined);
  const detail: ProbeDetail = {
    verdict: outcome.verdict,
    severity: outcome.severity,
    expected: outcome.expected,
    actual: outcome.actual,
    reproduction: outcome.reproduction,
    suggestedFix: outcome.suggestedFix,
    pageErrors: errors?.novel().slice(0, 5),
    ...(outcome.panels ? { panels: outcome.panels } : {}),
  };
  ctx.onStep?.({
    phase: "end",
    name,
    index,
    total,
    status,
    durationMs: Date.now() - startedAt,
    note: outcome.summary,
  });
  return {
    step: index,
    name,
    side: ctx.side,
    viewport: ctx.viewport,
    status,
    durationMs: Date.now() - startedAt,
    url: outcome.url ?? page.url(),
    screenshotPath: wantShot ? shot : "",
    note: outcome.summary,
    actionDescription: outcome.summary,
    detail: detail as unknown as Record<string, unknown>,
  };
}

/** `goto` that never throws and reports what the server said. */
export async function safeGoto(
  page: Page,
  url: string,
  timeoutMs = 20_000,
): Promise<{ status: number; finalUrl: string; error?: string }> {
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    return { status: res?.status() ?? 0, finalUrl: page.url() };
  } catch (err) {
    return { status: 0, finalUrl: page.url(), error: (err as Error).message.slice(0, 200) };
  }
}

/** Visible text length — the cheapest "did anything render" signal that survives SPA shells. */
export async function visibleTextLength(page: Page): Promise<number> {
  return await page
    .evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().length)
    .catch(() => 0);
}

/** True when the rendered page says "something went wrong" in the usual ways. */
/**
 * A bare `500` was in this list and matched "frete grátis acima de R$ 500" — every URL probe,
 * account page and checkout step on such a store came back a high "tela de erro". The number only
 * counts next to an error word. Pure, exported for the test.
 */
export function isErrorPageText(text: string): boolean {
  return /internal server error|application error|something went wrong|algo deu errado|erro interno|unhandled|\b(error|erro|http)\s*500\b|\b500\s*[-–:|]?\s*(error|erro|internal)/i.test(
    text,
  );
}

export async function looksLikeErrorPage(page: Page): Promise<boolean> {
  const text = await page
    .evaluate(() => (document.body?.innerText ?? "").slice(0, 4000).toLowerCase())
    .catch(() => "");
  return isErrorPageText(text);
}

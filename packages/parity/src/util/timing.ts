/**
 * Per-phase timing instrumentation for `parity run`. Persists how long
 * each phase takes so the user can see where the wall-clock went and
 * optimize from data, not guesses.
 *
 * Phases currently stamped by `runCommand`:
 *   - `collect`        — browser launch + warmup + all flow captures
 *   - `vitals-pages`   — extra sitemap-discovered page captures
 *   - `visual-diff`    — visual-diff page captures
 *   - `checks`         — sequential check pipeline
 *   - `report`         — JSON + HTML report writes (patched into the
 *                         JSON post-render; the HTML bar excludes it)
 *
 * NOTE: there's no separate `launch` phase — `collect` includes browser
 * launch, warmup, and the flow loop. Separating them was deemed not
 * worth the cross-cutting churn for what's typically <2s overhead.
 *
 * Builds on PR-3 (issue #56): `currentPhase` already labels phases for
 * the shutdown banner; this PR records their durations.
 */

import type { CaptureTimings, Side, Viewport } from "../types/schema.ts";

export interface PhaseTiming {
  /** Phase label, e.g. "vitals-pages". */
  phase: string;
  /** Milliseconds elapsed end-to-end for this phase. */
  durationMs: number;
}

export interface RunTimings {
  /** Total wall-clock from runCommand entry to report write. */
  totalMs: number;
  /** Ordered list of phases in execution order. */
  phases: PhaseTiming[];
  /** Per-capture breakdown (see `Run.timings.captures`). */
  captures?: Array<{
    pass: string;
    side: Side;
    viewport: Viewport;
    path: string;
    durationMs: number;
    timings?: CaptureTimings;
  }>;
}

/**
 * Run an async function and return both its result and how long it took.
 * Always pairs `start`/`end` in the same expression so callers can't
 * accidentally forget the `end()` call.
 */
export async function withTiming<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; durationMs: number }> {
  const start = performance.now();
  const result = await fn();
  const durationMs = performance.now() - start;
  return { result, durationMs };
}

/**
 * Simple ordered accumulator. Designed for runCommand's linear phase
 * sequence — we don't need nested timings or parallel phase tracking
 * (each is gated by `await` already).
 */
export class TimingRegistry {
  private readonly start: number;
  private readonly phases: PhaseTiming[] = [];

  constructor() {
    this.start = performance.now();
  }

  /** Run `fn` and record `phase` + its duration. Returns the fn result. */
  async record<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    const { result, durationMs } = await withTiming(fn);
    this.phases.push({ phase, durationMs });
    return result;
  }

  /** Append a phase that was timed externally (e.g. nested inside a try). */
  push(phase: string, durationMs: number): void {
    this.phases.push({ phase, durationMs });
  }

  /** Finalize and return a snapshot of all timings. */
  finalize(): RunTimings {
    return {
      totalMs: performance.now() - this.start,
      phases: [...this.phases],
    };
  }
}

/**
 * Per-flow timing surfaced to the bottom-of-run summary. Sides ran in
 * parallel within a viewport, so `maxMs` (longest side's duration) is
 * the real wall-clock contribution that flow added to the run. The
 * sides list is for transparency.
 */
export interface FlowTimingBreakdown {
  /** Flow name, e.g. "purchase-journey". */
  flow: string;
  /** Wall-clock = longest of `sides`. */
  maxMs: number;
  /** Per-(viewport,side) durations, in completion order. */
  sides: Array<{ viewport: string; side: string; durationMs: number }>;
}

/**
 * Format a `RunTimings` snapshot for stdout. Uses simple ASCII bars so
 * it works in any terminal. Caller pipes to chalk if it wants color.
 * When `flowBreakdown` is provided, an extra block lists each flow's
 * `max` time (the parallel-wall-clock contribution) plus the per-side
 * detail so the user can see where prod or cand was the long pole.
 */
export function formatTimingsSummary(
  timings: RunTimings,
  flowBreakdown?: FlowTimingBreakdown[],
): string {
  if (timings.phases.length === 0) {
    return `⏱  Run completed in ${formatMs(timings.totalMs)}`;
  }
  const max = Math.max(...timings.phases.map((p) => p.durationMs));
  const maxLabel = Math.max(...timings.phases.map((p) => p.phase.length));
  const lines: string[] = [`⏱  Run completed in ${formatMs(timings.totalMs)}`];
  for (const p of timings.phases) {
    const pct = max > 0 ? Math.round((p.durationMs / max) * 16) : 0;
    const bar = "█".repeat(pct) + "░".repeat(16 - pct);
    const pctOfTotal = timings.totalMs > 0 ? Math.round((p.durationMs / timings.totalMs) * 100) : 0;
    lines.push(
      `    ${p.phase.padEnd(maxLabel)}  ${formatMs(p.durationMs).padStart(7)}  ${bar} ${pctOfTotal}%`,
    );
  }
  if (flowBreakdown && flowBreakdown.length > 0) {
    const maxFlowLabel = Math.max(...flowBreakdown.map((f) => f.flow.length));
    lines.push("");
    lines.push("    flows breakdown (sides run in parallel within viewport)");
    for (const f of flowBreakdown) {
      const sideDetail = f.sides
        .map((s) => `${s.viewport}/${s.side} ${formatMs(s.durationMs)}`)
        .join(" · ");
      lines.push(
        `    ${f.flow.padEnd(maxFlowLabel)}  max ${formatMs(f.maxMs).padStart(6)} · ${sideDetail}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Build a per-flow breakdown from raw `FlowCapture`-shaped entries.
 * Groups by flow name and reports max + the underlying sides.
 */
export function buildFlowBreakdown(
  captures: Array<{ flow: string; viewport: string; side: string; totalDurationMs: number }>,
): FlowTimingBreakdown[] {
  const byFlow = new Map<string, FlowTimingBreakdown>();
  for (const c of captures) {
    const existing = byFlow.get(c.flow);
    const entry = {
      viewport: c.viewport,
      side: c.side,
      durationMs: c.totalDurationMs,
    };
    if (!existing) {
      byFlow.set(c.flow, {
        flow: c.flow,
        maxMs: c.totalDurationMs,
        sides: [entry],
      });
    } else {
      existing.sides.push(entry);
      if (c.totalDurationMs > existing.maxMs) existing.maxMs = c.totalDurationMs;
    }
  }
  // Preserve declaration order from input.
  return Array.from(byFlow.values());
}

/** The slice of a `PageCapture` the profile reads (kept structural so tests need no full capture). */
export interface ProfiledCapture {
  url: string;
  side: string;
  viewport: string;
  pass?: string;
  durationMs: number;
  timings?: {
    stages: Record<string, number>;
    scroll?: { steps: number; skeletonWaitMs: number; skeletonCapHits: number };
    concurrentAtStart?: number;
  };
}

/**
 * `parity run --timings`: where the capture time went, per capture and summed per stage. Stage sums
 * are CPU-seconds of waiting across captures that overlap (sides, viewports, pool workers), so they
 * add up to more than the pass's wall-clock; the per-capture rows are the real durations. A capture
 * without `timings` (recordings from before they existed) shows its duration and nothing else.
 */
export function formatCaptureProfile(
  captures: ProfiledCapture[],
  checks: Array<{ name: string; durationMs?: number | null; syncMs?: number }> = [],
  flows: Array<{
    flow: string;
    side: string;
    viewport: string;
    steps?: Array<{ name: string; status: string; durationMs: number }>;
  }> = [],
): string {
  if (captures.length === 0) return "    (no captures to profile)";
  const lines: string[] = ["    capture profile (per capture; sides/viewports overlap)"];
  const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const stageTotals = new Map<string, number>();
  let peak = 0;
  for (const c of captures) {
    const path = (() => {
      try {
        const u = new URL(c.url);
        return u.pathname + u.search;
      } catch {
        return c.url;
      }
    })();
    const t = c.timings;
    const stages = t
      ? Object.entries(t.stages)
          .filter(([, ms]) => ms >= 100)
          .sort((a, b) => b[1] - a[1])
          .map(([k, ms]) => `${k} ${sec(ms)}`)
          .join(" · ")
      : "";
    for (const [k, ms] of Object.entries(t?.stages ?? {}))
      stageTotals.set(k, (stageTotals.get(k) ?? 0) + ms);
    peak = Math.max(peak, t?.concurrentAtStart ?? 0);
    const sk = t?.scroll
      ? ` | scroll ${t.scroll.steps} steps, skeleton wait ${sec(t.scroll.skeletonWaitMs)} (${t.scroll.skeletonCapHits} at cap)`
      : "";
    lines.push(
      `    ${(c.pass ?? "flow").padEnd(6)} ${c.viewport.padEnd(7)} ${c.side.padEnd(4)} ${sec(c.durationMs).padStart(6)}  ${path.slice(0, 48)}${stages ? `  [${stages}]` : ""}${sk}`,
    );
  }
  if (stageTotals.size > 0) {
    const total = [...stageTotals.values()].reduce((a, b) => a + b, 0);
    lines.push("", "    stage totals (summed across captures)");
    for (const [k, ms] of [...stageTotals].sort((a, b) => b[1] - a[1])) {
      lines.push(`    ${k.padEnd(14)} ${sec(ms).padStart(7)}  ${Math.round((ms / total) * 100)}%`);
    }
  }
  if (peak > 0) lines.push("", `    peak captures in flight at a capture's start: ${peak}`);
  const steps = flows
    .flatMap((f) =>
      (f.steps ?? []).map((st) => ({ ...st, where: `${f.flow} ${f.viewport}/${f.side}` })),
    )
    .filter((st) => st.durationMs >= 2_000)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 10);
  if (steps.length > 0) {
    lines.push("", "    slowest flow steps (2s and over)");
    for (const st of steps) {
      lines.push(
        `    ${st.where.padEnd(34)} ${st.name.padEnd(24)} ${st.status.padEnd(7)} ${sec(st.durationMs)}`,
      );
    }
  }
  // The check's own synchronous time when known: `durationMs` of a check that does not await
  // is measured from a tick it shares with every other check, so it includes their work.
  const own = (c: { durationMs?: number | null; syncMs?: number }) => c.syncMs ?? c.durationMs ?? 0;
  const slow = checks
    .filter((c) => own(c) > 0)
    .sort((a, b) => own(b) - own(a))
    .slice(0, 5);
  if (slow.length > 0) {
    lines.push("", "    slowest checks (own synchronous time, then wall-clock)");
    for (const c of slow) {
      lines.push(
        `    ${c.name.padEnd(34)} ${sec(own(c)).padStart(6)}  wall ${sec(c.durationMs ?? 0)}`,
      );
    }
  }
  return lines.join("\n");
}

function formatMs(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m${sec.toString().padStart(2, "0")}s`;
}

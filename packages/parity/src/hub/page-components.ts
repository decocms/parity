/**
 * The components of a page, measured after the page is: `parity plan audit --page`, on the preview the page was just
 * measured on. Without it they were compared only by the verification of a whole round, and a run many rounds in
 * showed nearly every ported component as "sem medição".
 *
 * It leaves facts and decides nothing: the verdicts in the plan, and one `page-components` event that says how it
 * ended. No router reads either, so a component that differs by a pixel opens no round and holds no page. It runs
 * beside the page's next step, bounded in time, and its failure is that event, never the page's.
 */
import { setInterval } from "node:timers";
import { type CapacityReport, capacityExitCode } from "../commands/capacity.ts";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type PlanComponent, key, loadPlan } from "../migrate/plan.ts";
import { isMeasured } from "../migrate/progress.ts";
import { deriveLiveType } from "../migrate/site-index.ts";
import { candidateCommit } from "./measure-now.ts";
import { goldenDir } from "./page-loop-steps.ts";
import type { PageLoopDeps } from "./page-loop.ts";
import { type RouterState, WRITERS, belongs } from "./router.ts";

/** No component is started after this, and the process is stopped `GRACE_MS` later with what it recorded kept. */
export const MAX_MINUTES = 3;
const GRACE_MS = 2 * 60_000;
/** How often the preview's commit is looked at while components are measured on it. */
const WATCH_MS = 1_000;

/** Can `plan audit` look for it at all? A plain component with no key and no selector takes its section's reading. */
const placed = (c: PlanComponent) =>
  Boolean(
    c.liveType ||
      c.selector ||
      c.reference?.selector ||
      c.reference?.designNode ||
      deriveLiveType(c.file),
  );

/**
 * The ported components of `page` that have no measurement, or an older one than their last change: a card or a writer
 * that names them (`touched`), or any PR of the page. One that could not be judged is asked again only once it
 * changed: the same code would give the same answer. A decided one (`as-is`, `skipped`...) owes none.
 */
export function componentsToMeasure(
  state: Pick<RouterState, "plan" | "cards" | "runs">,
  page: string,
): { names: string[]; touched: string[] } {
  const row = state.plan.pages.find((p) => normPath(p.path) === normPath(page));
  const listed = new Set((row?.components ?? []).map(key));
  const names: string[] = [];
  const touched: string[] = [];
  for (const c of state.plan.components) {
    const here = listed.has(key(c.name));
    if (!row || !(here || c.scope === "global") || !/^(done|partial)$/.test(c.status) || !placed(c))
      continue;
    const named = (n?: string) =>
      n !== undefined && (key(n) === key(c.name) || (!!c.liveName && key(n) === key(c.liveName)));
    const read = c.verified?.verdict !== "inherited" && isMeasured(c.verified);
    const at = (read && Date.parse(c.verified?.at ?? "")) || 0;
    const own =
      state.cards.some((k) => named(k.component) && (k.mergedAtMs ?? 0) > at) ||
      state.runs.some((r) => WRITERS.has(r.step) && named(r.component) && (r.stopMs ?? 0) > at);
    if (own) touched.push(c.name);
    if (!at || own || (here && state.cards.some((k) => belongs(k, row) && (k.mergedAtMs ?? 0) > at)))
      names.push(c.name);
  }
  return { names, touched };
}

/** Room for this beside the agent that may start next, whatever the run's own ceiling. Unread is no room. */
const roomFor = ({ terms: t }: CapacityReport) =>
  Math.min(t.memSlots, t.cpuSlots, t.diskSlots, t.swapCap ?? Number.POSITIVE_INFINITY) >= 2;
/** An agent waits and the machine is full: what these components use is its room. */
export const machineFull = (c: CapacityReport) => capacityExitCode(c) !== 0;

/** Measures them, and says how it went in one event. */
export async function measurePageComponents(
  dir: string,
  o: {
    page: string;
    /** What the page's measurement compared. */
    prod: string;
    cand: string;
    /** The commit the page was measured at, when the hub serves the preview; undefined = a deploy nobody can name. */
    commit?: string;
    asked: ReturnType<typeof componentsToMeasure>;
    capacity: CapacityReport;
    signal: AbortSignal;
  },
  parity: PageLoopDeps["parity"],
): Promise<void> {
  const { names, touched } = o.asked;
  if (!names.length) return;
  const started = Date.now();
  const end = (outcome: "measured" | "skipped" | "stopped" | "failed", more: object = {}) =>
    emitEvent(dir, "page-components", {
      ...{ page: o.page, commit: o.commit, outcome, asked: names.length },
      ...{ seconds: Math.round((Date.now() - started) / 1000), ...more },
    });
  const gone = () =>
    o.commit !== undefined && candidateCommit(dir, o.cand) !== o.commit
      ? `the preview no longer serves ${o.commit.slice(0, 8)}, which the page was measured at`
      : null;
  const why = (s: AbortSignal) => String((s.reason as Error)?.message ?? s.reason);
  if (o.signal.aborted) return void end("skipped", { reason: why(o.signal) });
  const moved = gone();
  if (moved) return void end("skipped", { reason: moved });
  if (!roomFor(o.capacity))
    return void end("skipped", { reason: `no room beside the agents: ${o.capacity.advice}` });

  const watch = new AbortController();
  const signal = AbortSignal.any([o.signal, watch.signal]);
  const timer = setInterval(() => {
    const now = gone();
    if (now) watch.abort(new Error(now));
  }, WATCH_MS);
  const golden = goldenDir(dir, [o.page]);
  const list = (xs: string[]) => xs.map((n) => n.replace(/,/g, "\\,")).join(",");
  const r = await parity(
    [
      ...["plan", "audit", "--prod", o.prod, "--cand", o.cand, "--dir", dir, "--page", o.page],
      ...["--only", list(names), "--limit", String(names.length)],
      ...(touched.length ? ["--touched", ...touched] : []),
      ...["--max-minutes", String(MAX_MINUTES), "--order", "never-verified,touched,rotation"],
      ...(golden ? ["--golden", golden] : []),
      "--json",
    ],
    signal,
    { timeoutMs: MAX_MINUTES * 60_000 + GRACE_MS },
  )
    .catch((e: Error) => ({ exit: null, out: "", err: e.message }))
    .finally(() => clearInterval(timer));
  // From the plan, where each verdict is written as it is read: a process stopped midway left what it measured.
  const read = (loadPlan(dir)?.components ?? []).flatMap((c) =>
    names.includes(c.name) && c.verified && Date.parse(c.verified.at) >= started
      ? [c.verified.verdict]
      : [],
  );
  const n = (v: string) => read.filter((x) => x === v).length;
  const counts = {
    ...{ identical: n("pass"), differs: n("fail"), inconclusive: n("inconclusive") },
    left: names.length - read.length,
  };
  if (signal.aborted) return void end("stopped", { ...counts, reason: why(signal) });
  const said = `${r.err ?? ""}`.trim().slice(-300) || `exit ${r.exit}`;
  end(read.length ? "measured" : "failed", {
    ...counts,
    ...(counts.left ? { reason: said } : {}),
  });
}

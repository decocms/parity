/**
 * `parity agents`: one row per agent type — how many runs, how long, how many tokens and at what
 * cost, which models, and how often its work came back. Rework is read off two events the plugin
 * writes (hooks/emit-agent-lifecycle.mjs), not inferred from a dispatch that repeated:
 *  - `agent-start.attempt` on porter / fixer / perf-optimizer: the Nth producer dispatch on the
 *    same card (page, without one);
 *  - `review-verdict {card|page, verdict, by, attempt}` from a gate (reviewer, security, qa): the
 *    attempt of the producer dispatch it judged, so (card|page, attempt) names that dispatch.
 * Tokens come from the usage ledger (`kind: "agent"` lines, llm/agent-usage.ts), joined by dispatch.
 *
 * Nothing is rounded into a pass. An agent with no verdict on any first attempt has approval `null`,
 * not 100%; one whose dispatches carry no `attempt` (a gate, an old log) has rework `null`, not 0%;
 * a run with no ledger line is counted as unmeasured, not as zero tokens.
 */
import { join } from "node:path";
import { judgedNothing } from "../agent-runtime/parity-result.mjs";
import { readEvents, readJsonl } from "../hub/data.ts";
import { type UsageLine, priceLines, uniqueAgents } from "../llm/usage.ts";
import { type Prices, pairRuns } from "./compute.ts";

export interface AgentRow {
  agent: string;
  runs: number;
  finished: number;
  /** Mean wall minutes of the finished runs that have a duration; null when none does. */
  avgMinutes: number | null;
  tokens: {
    /** Runs that have a ledger line; the averages are over these only. */
    measured: number;
    avgOutput: number | null;
    avgInputCacheWrite: number | null;
    avgCacheRead: number | null;
  };
  /** Sum over the measured runs that could be priced; null when none could (no price table, or no price for the model). */
  costUsd: number | null;
  /** Some measured run is unpriced or only partly priced: `costUsd` is a floor (shown `≥$x`). */
  costPartial: boolean;
  unpricedRuns: number;
  /** Model id -> dispatches that used it. */
  models: Record<string, number>;
  /** Producer attempts #1 that a gate judged, and how many were approved. `rate` null = none was judged. */
  firstAttemptApproval: { judged: number; approved: number; rate: number | null };
  /** Dispatches with attempt > 1 of those that carry an attempt; `pct` null = none carries one. */
  rework: {
    runs: number;
    of: number;
    pct: number | null;
    tokens: number | null;
    tokensPct: number | null;
  };
  /** What this agent decided, when it is a gate. */
  verdicts: { approve: number; changes: number; inconclusive?: number };
  /** Dispatches refused before any work (`agent-stop` with `signal: "denied"`, the hook's or the hub's): in `runs`, never in minutes. */
  denied: number;
}

export interface AgentsReport {
  filters: { round?: number; phase?: string };
  agents: AgentRow[];
  /** Verdicts naming no producer dispatch: no attempt on them (older log) or no such dispatch in the filter. Never guessed onto one. */
  unattributedVerdicts: number;
  unpriced: string[];
  notes: string[];
}

const bare = (a: string) => a.replace(/^parity:/, "");
/** Same key as the lifecycle hook: card, else component@page, else page (two components of a page are two targets). */
const targetKey = (e: object) => {
  const { card, component, page } = e as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  if (s(card)) return s(card);
  const comp = s(component);
  const pg = s(page);
  return comp ? (pg ? `${comp}@${pg}` : comp) : pg;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);
const sumTokens = (l: Partial<UsageLine>) =>
  (l.input ?? 0) + (l.output ?? 0) + (l.cacheRead ?? 0) + (l.cacheWrite ?? 0);

export function agentsReport(
  dir: string,
  opts: { round?: number; phase?: string; prices?: Prices } = {},
): AgentsReport {
  const events = readEvents(dir);
  const all = pairRuns(events).runs;
  const runs = all.filter(
    (r) =>
      (opts.round === undefined || r.round === opts.round) &&
      (opts.phase === undefined || r.phase === opts.phase),
  );
  const attemptOf = new Map<string, number>();
  for (const e of events)
    if (e.type === "agent-start" && typeof e.id === "string" && typeof e.attempt === "number")
      attemptOf.set(e.id, e.attempt);

  const ledger = readJsonl<Partial<UsageLine>>(join(dir, "llm-usage.jsonl")).filter(
    (l) => l.kind === "agent",
  );
  const priced = priceLines(uniqueAgents(ledger), opts.prices);
  const lineOf = new Map(priced.lines.map((l) => [l.dispatchId, l]));

  // (card|page, attempt) names the producer dispatch a verdict judged.
  const producer = new Map<string, string>();
  for (const r of runs) {
    const a = r.id ? attemptOf.get(r.id) : undefined;
    const key = targetKey(r);
    if (a !== undefined && key) producer.set(`${key}#${a}`, r.key);
  }
  const keys = new Set(runs.map((r) => r.id).filter(Boolean));
  const judged = new Map<string, boolean>(); // producer run key -> approved (false if any gate asked for changes)
  const gateVerdicts = new Map<string, AgentRow["verdicts"]>();
  const seen = new Set<string>();
  let unattributed = 0;
  for (const e of events) {
    if (e.type !== "review-verdict") continue;
    // PostToolUse and SubagentStop can both have written one for a run: count it once.
    const id = typeof e.id === "string" ? e.id : undefined;
    const dedupe = id ?? (typeof e.agentId === "string" ? e.agentId : undefined);
    if (dedupe) {
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
    }
    const filtered = opts.round !== undefined || opts.phase !== undefined;
    if (filtered && !(id && keys.has(id))) continue;
    const approve = e.verdict === "approve";
    const by = bare(String(e.by ?? "unknown"));
    const g = gateVerdicts.get(by) ?? { approve: 0, changes: 0 };
    gateVerdicts.set(by, g);
    // It judged nothing: no first attempt is approved or refused by it.
    if (judgedNothing(e)) {
      g.inconclusive = (g.inconclusive ?? 0) + 1;
      continue;
    }
    g[approve ? "approve" : "changes"]++;
    const key = targetKey(e);
    const run =
      key && typeof e.attempt === "number" ? producer.get(`${key}#${e.attempt}`) : undefined;
    if (!run) {
      unattributed++;
      continue;
    }
    judged.set(run, (judged.get(run) ?? true) && approve);
  }

  const groups = new Map<string, typeof runs>();
  for (const r of runs) groups.set(bare(r.agent), [...(groups.get(bare(r.agent)) ?? []), r]);
  for (const g of gateVerdicts.keys()) if (!groups.has(g)) groups.set(g, []);

  const rows: AgentRow[] = [...groups].map(([agent, rs]) => {
    const finished = rs.filter((r) => r.stopMs !== undefined);
    const isDenied = (r: (typeof rs)[number]) => r.ok === false && r.signal === "denied";
    const lines = rs
      .map((r) => lineOf.get(r.key))
      .filter((l): l is Partial<UsageLine> => Boolean(l));
    const models: Record<string, number> = {};
    for (const l of lines)
      for (const m of l.models
        ? Object.entries(l.models)
            .filter(([, t]) => t.input + t.output + t.cacheRead + t.cacheWrite > 0)
            .map(([k]) => k)
        : l.model
          ? [l.model]
          : [])
        models[m] = (models[m] ?? 0) + 1;
    const priceable = lines.filter((l) => l.costUsd != null);
    // A dispatch that died did no work to redo, and the hook does not count it either.
    const withAttempt = rs.filter(
      (r) => r.ok !== false && (r.id ? attemptOf.get(r.id) : undefined) !== undefined,
    );
    const redo = withAttempt.filter((r) => (attemptOf.get(r.id as string) as number) > 1);
    const redoTokens = redo
      .map((r) => lineOf.get(r.key))
      .filter((l): l is Partial<UsageLine> => Boolean(l));
    const allTokens = withAttempt
      .map((r) => lineOf.get(r.key))
      .filter((l): l is Partial<UsageLine> => Boolean(l));
    const first = withAttempt.filter(
      (r) => attemptOf.get(r.id as string) === 1 && judged.has(r.key),
    );
    const meanOf = (f: (l: Partial<UsageLine>) => number) => round1(mean(lines.map(f)));
    // A refusal lasted a few milliseconds of nothing: averaged in, it would make the agent look fast.
    const wall = finished
      .filter((r) => !isDenied(r))
      .map((r) => r.durationMs)
      .filter((d): d is number => typeof d === "number" && d > 0);
    return {
      agent,
      runs: rs.length,
      finished: finished.length,
      avgMinutes: round1(wall.length ? (mean(wall) as number) / 60000 : null),
      tokens: {
        measured: lines.length,
        avgOutput: meanOf((l) => l.output ?? 0),
        avgInputCacheWrite: meanOf((l) => (l.input ?? 0) + (l.cacheWrite ?? 0)),
        avgCacheRead: meanOf((l) => l.cacheRead ?? 0),
      },
      costUsd: priceable.length ? priceable.reduce((a, l) => a + (l.costUsd as number), 0) : null,
      // A floor when any run of the agent is not in the sum: unpriced, partly priced, or with no ledger
      // line at all (still running, transcript not collected yet). A refused one never has a line, and cost nothing.
      costPartial:
        priceable.length > 0 &&
        (rs.some((r) => !isDenied(r) && !lineOf.has(r.key)) ||
          lines.length > priceable.length ||
          lines.some((l) => l.costPartial)),
      unpricedRuns: lines.length - priceable.length,
      models,
      firstAttemptApproval: {
        judged: first.length,
        approved: first.filter((r) => judged.get(r.key)).length,
        rate: first.length ? first.filter((r) => judged.get(r.key)).length / first.length : null,
      },
      rework: {
        runs: redo.length,
        of: withAttempt.length,
        pct: withAttempt.length ? redo.length / withAttempt.length : null,
        tokens: redoTokens.length ? redoTokens.reduce((a, l) => a + sumTokens(l), 0) : null,
        tokensPct:
          redoTokens.length && allTokens.length
            ? redoTokens.reduce((a, l) => a + sumTokens(l), 0) /
              allTokens.reduce((a, l) => a + sumTokens(l), 0)
            : null,
      },
      verdicts: gateVerdicts.get(agent) ?? { approve: 0, changes: 0 },
      denied: rs.filter(isDenied).length,
    };
  });
  rows.sort((a, b) => b.runs - a.runs || a.agent.localeCompare(b.agent));

  const notes: string[] = [];
  if (!all.length) notes.push("no agent dispatch in events.jsonl");
  else if (!runs.length) notes.push("no agent dispatch matches the filter");
  const unmeasured = runs.filter((r) => !lineOf.has(r.key)).length;
  if (runs.length && unmeasured)
    notes.push(
      `tokens not measured for ${unmeasured} of ${runs.length} run(s): no ledger line yet (transcript missing, unreadable or still being written)`,
    );
  if (unattributed)
    notes.push(
      `${unattributed} verdict(s) name no producer dispatch (no attempt on the verdict, older log) and are in no agent's approval rate`,
    );
  return {
    filters: { round: opts.round, phase: opts.phase },
    agents: rows,
    unattributedVerdicts: unattributed,
    unpriced: priced.unpriced,
    notes,
  };
}

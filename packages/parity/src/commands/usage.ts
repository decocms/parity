import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJsonl } from "../hub/data.ts";
import { collectAgentUsage } from "../llm/agent-usage.ts";
import { type RoleRow, type UsageLine, readPrices, usageByAgentKey, usageByRole } from "../llm/usage.ts";
import { parseSince } from "../timeline/compute.ts";

/**
 * `parity usage [--dir .parity] [--json] [--since]` — the CLI's own LLM calls from
 * `<dir>/llm-usage.jsonl`, by call site and by model. Exit 0 report printed, 2 nothing recorded:
 * an empty ledger is "not measured", and a table of zeros would read as "costs nothing".
 */
export interface UsageOptions {
  dir: string;
  json?: boolean;
  since?: string;
  /** Group the agent dispatches instead of the CLI's own calls. */
  by?: string;
  /** JSON `{ "<model id>": { input, output, cacheRead, cacheCreation } }`, USD per million tokens; or PARITY_PRICES. */
  prices?: string;
  /** Collect agent usage from the transcripts and print nothing (the agent-stop hook). */
  collectOnly?: boolean;
  noCollect?: boolean;
}

export const n = (x: number | null) =>
  x === null
    ? "-"
    : x >= 1e6
      ? `${(x / 1e6).toFixed(2)}M`
      : x >= 1e3
        ? `${(x / 1e3).toFixed(1)}k`
        : String(Math.round(x));
const pct = (num: number, den: number) => `${Math.round((num / den) * 100)}%`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function table(title: string, rows: RoleRow[]): string[] {
  const L = [
    "",
    title,
    `  ${"".padEnd(24)} calls  empty  error    p50    p90     input    output  cache-rd  cache-wr  hit    cost`,
  ];
  for (const r of rows)
    L.push(
      `  ${r.key.padEnd(24)} ${String(r.calls).padStart(5)} ${pct(r.empty, r.calls).padStart(6)} ${pct(r.errors, r.calls).padStart(6)} ${secs(r.p50Ms).padStart(6)} ${secs(r.p90Ms).padStart(6)} ${n(r.input).padStart(9)} ${n(r.output).padStart(9)} ${n(r.cacheRead).padStart(9)} ${n(r.cacheWrite).padStart(9)}  ${(r.cacheHitRatio === null ? "-" : pct(r.cacheHitRatio, 1)).padStart(4)} ${(r.costUsd === null ? "-" : `${r.costPartial ? "≥" : ""}$${r.costUsd.toFixed(2)}`).padStart(7)}${r.unmeasured ? `  (${r.unmeasured} not measured)` : ""}`,
    );
  return L;
}

export function renderUsage(r: ReturnType<typeof usageByRole>, file: string, uncollected = 0, unmeasured = 0): string {
  const t = r.total as RoleRow;
  return [
    `parity usage — ${t.calls} LLM call(s) in ${file}`,
    "  '-' = not reported by the provider (not measured, never 0); hit = cache-rd / all input-side tokens",
    ...table("By feature (call site)", r.byFeature),
    ...table("By model", r.byModel),
    ...note(uncollected, unmeasured),
  ].join("\n");
}

const note = (pending: number, never: number) => [
  ...(pending
    ? ["", `  ${pending} dispatch(es) not measured yet (no readable transcript, or still being written): not in these totals`]
    : []),
  ...(never
    ? ["", `  ${never} dispatch(es) can never be measured (an older log without their agent id): not in these totals`]
    : []),
];

export function renderByAgent(r: ReturnType<typeof usageByAgentKey>, file: string, uncollected = 0, unmeasured = 0): string {
  const t = r.total as RoleRow;
  return [
    `parity usage --by ${r.by} — ${t.calls} agent dispatch(es) in ${file}`,
    "  '-' = not measured (no transcript, or no price for the model); cost from the default table in src/llm/prices.ts, or --prices / PARITY_PRICES; ≥ = a floor",
    ...table(`By ${r.by}`, r.rows),
    ...(r.unpriced.length ? ["", `  no price for: ${r.unpriced.join(", ")} (their cost is left out, not guessed)`] : []),
    ...note(uncollected, unmeasured),
  ].join("\n");
}

export function usageCommand(opts: UsageOptions, now = Date.now()): number {
  const file = join(resolve(opts.dir), "llm-usage.jsonl");
  const err = (m: string) => {
    console.error(`parity usage: ${m}`);
    return 2;
  };
  const dir = resolve(opts.dir);
  // Dispatches whose tokens are not in the ledger yet (no transcript, unreadable, still being
  // written): said next to the numbers, so a total is never read as complete when it is not.
  let uncollected = 0;
  let unmeasured = 0;
  if (!opts.noCollect && existsSync(join(dir, "events.jsonl"))) {
    try {
      let c = collectAgentUsage(dir);
      if (opts.collectOnly && c.unsettled) {
        // The hook starts this detached right at an agent's stop, when its transcript is still warm.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
        c = collectAgentUsage(dir);
      }
      uncollected = c.unreadable + c.unsettled;
      unmeasured = c.unmeasurable;
    } catch {
      /* a transcript that cannot be read must not stop the report of what was recorded */
    }
  }
  if (opts.collectOnly) return 0;
  const by = opts.by;
  if (by !== undefined && by !== "agent" && by !== "phase" && by !== "round")
    return err(`--by "${by}" is not agent, phase or round`);
  const prices = readPrices(opts.prices);
  if (prices === null) return err(`prices ${opts.prices ?? process.env.PARITY_PRICES} is not readable JSON`);
  if (!existsSync(file)) return err(`nothing recorded: ${file} does not exist`);
  const since = opts.since === undefined ? undefined : parseSince(opts.since, now);
  if (since === null)
    return err(`--since "${opts.since}" is neither an ISO time nor a duration like 90m, 6h, 2d`);
  const all = readJsonl<Partial<UsageLine>>(file);
  const picked =
    since === undefined ? all : all.filter((l) => Date.parse(String(l.ts)) >= since);
  if (by) {
    const r = usageByAgentKey(picked, by, prices);
    if (!r.total) return err(`no agent dispatch recorded${all.length ? " in that range" : ""} in ${file}`);
    console.log(
      opts.json ? JSON.stringify({ ...r, unmeasured, uncollected }) : renderByAgent(r, file, uncollected, unmeasured),
    );
    return 0;
  }
  const report = usageByRole(picked);
  if (!report.total)
    return err(`nothing recorded${all.length ? " in that range" : ""} in ${file}`);
  console.log(
    opts.json ? JSON.stringify({ ...report, unmeasured, uncollected }) : renderUsage(report, file, uncollected, unmeasured),
  );
  return 0;
}

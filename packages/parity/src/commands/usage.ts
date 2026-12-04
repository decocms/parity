import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJsonl } from "../hub/data.ts";
import { type RoleRow, type UsageLine, usageByRole } from "../llm/usage.ts";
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
}

const n = (x: number | null) =>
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
      `  ${r.key.padEnd(24)} ${String(r.calls).padStart(5)} ${pct(r.empty, r.calls).padStart(6)} ${pct(r.errors, r.calls).padStart(6)} ${secs(r.p50Ms).padStart(6)} ${secs(r.p90Ms).padStart(6)} ${n(r.input).padStart(9)} ${n(r.output).padStart(9)} ${n(r.cacheRead).padStart(9)} ${n(r.cacheWrite).padStart(9)}  ${(r.cacheHitRatio === null ? "-" : pct(r.cacheHitRatio, 1)).padStart(4)} ${(r.costUsd === null ? "-" : `$${r.costUsd.toFixed(2)}`).padStart(7)}${r.unmeasured ? `  (${r.unmeasured} not measured)` : ""}`,
    );
  return L;
}

export function renderUsage(r: ReturnType<typeof usageByRole>, file: string): string {
  const t = r.total as RoleRow;
  return [
    `parity usage — ${t.calls} LLM call(s) in ${file}`,
    "  '-' = not reported by the provider (not measured, never 0); hit = cache-rd / all input-side tokens",
    ...table("By feature (call site)", r.byFeature),
    ...table("By model", r.byModel),
  ].join("\n");
}

export function usageCommand(opts: UsageOptions, now = Date.now()): number {
  const file = join(resolve(opts.dir), "llm-usage.jsonl");
  const err = (m: string) => {
    console.error(`parity usage: ${m}`);
    return 2;
  };
  if (!existsSync(file)) return err(`nothing recorded: ${file} does not exist`);
  const since = opts.since === undefined ? undefined : parseSince(opts.since, now);
  if (since === null)
    return err(`--since "${opts.since}" is neither an ISO time nor a duration like 90m, 6h, 2d`);
  const all = readJsonl<Partial<UsageLine>>(file);
  const picked =
    since === undefined ? all : all.filter((l) => Date.parse(String(l.ts)) >= since);
  const report = usageByRole(picked);
  if (!report.total)
    return err(`nothing recorded${all.length ? " in that range" : ""} in ${file}`);
  console.log(opts.json ? JSON.stringify(report) : renderUsage(report, file));
  return 0;
}

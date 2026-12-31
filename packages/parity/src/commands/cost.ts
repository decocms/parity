import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJsonl } from "../hub/data.ts";
import { collectAgentUsage } from "../llm/agent-usage.ts";
import { type UsageLine, readPrices } from "../llm/usage.ts";
import { parseEvents } from "../timeline/compute.ts";
import {
  COST_BY,
  type CostBy,
  type CostPart,
  type CostReport,
  costOf,
  parseMachinePrices,
} from "../timeline/cost.ts";

/**
 * `parity cost [--dir .parity] [--by page|card|phase|role|worker|step] [--json]` — what the migration cost: model
 * plus machine, measured and estimated apart, an unknown said as unknown. Exit 0 report, 2 no data or bad input.
 */
export interface CostOptions {
  dir: string;
  by?: string;
  json?: boolean;
  /** JSON, per kind of worker; else `PARITY_MACHINE_PRICES`. */
  machinePrices?: string;
  /** The model price table (`--prices`, else `PARITY_PRICES`), as `parity usage` reads it. */
  prices?: string;
}

/** The same JSON the command prints: shared with the hub route and the MCP tool. */
export function costReport(
  dir: string,
  o: { by?: string; machinePrices?: string; prices?: string } = {},
): CostReport | { noData: true; reason: string } | { error: string } {
  if (o.by !== undefined && !(COST_BY as readonly string[]).includes(o.by))
    return { error: `--by "${o.by}" is not one of ${COST_BY.join(", ")}` };
  const machine = parseMachinePrices(o.machinePrices ?? process.env.PARITY_MACHINE_PRICES);
  if ("error" in machine) return machine;
  const prices = readPrices(o.prices);
  if (prices === null)
    return { error: `prices ${o.prices ?? process.env.PARITY_PRICES} is not readable JSON` };
  const d = resolve(dir);
  const evFile = join(d, "events.jsonl");
  const events = existsSync(evFile) ? parseEvents(readFileSync(evFile, "utf8")).events : [];
  const usage = existsSync(join(d, "llm-usage.jsonl"))
    ? readJsonl<Partial<UsageLine>>(join(d, "llm-usage.jsonl"))
    : [];
  return costOf(events, usage, {
    by: o.by as CostBy | undefined,
    machinePrices: machine.prices,
    modelPrices: prices ?? undefined,
  });
}

const usd = (v: number | null) => (v === null ? "unknown" : `$${v.toFixed(2)}`);
const dur = (s: number) => {
  const m = Math.round(s / 60);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};

function line(label: string, p: CostPart): string {
  const m = p.model;
  const model = [
    m.measuredUsd !== null ? `${usd(m.measuredUsd)} reported` : "",
    m.estimatedUsd !== null ? `${usd(m.estimatedUsd)}${m.floor ? "+" : ""} estimated` : "",
    m.unpriced ? `${m.unpriced} unpriced` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const mach = p.machine;
  const machine =
    mach.price === "not recorded"
      ? "not recorded"
      : `${dur(mach.seconds)}${mach.open ? ` (+${mach.open} not closed)` : ""} ${mach.price === "set" || mach.price === "no machine time" ? usd(mach.usd) : mach.price === "partial" ? `${usd(mach.usd)}+ (price partly not set)` : "price not set"}`;
  // Waiting for a joined worker is said apart from the machine's work: no machine ran, and no price is on it.
  const wait =
    p.workerWait === undefined
      ? ""
      : ` | waiting for a worker ${p.workerWait === null ? "not recorded" : `${p.workerWait.seconds < 60 ? `${p.workerWait.seconds.toFixed(1)}s` : dur(p.workerWait.seconds)} (${p.workerWait.tasks} task(s))`}`;
  return `  ${label.padEnd(28)} model ${model || "none"} | machine ${machine}${wait} | total ${p.totalUsd === null ? `unknown (≥ ${usd(p.knownUsd)})` : usd(p.totalUsd)}`;
}

export function renderCost(r: CostReport): string {
  const L = [`parity cost — model + machine${r.by ? ` by ${r.by}` : ""}`, line("total", r.total)];
  if (r.by) {
    L.push("");
    for (const row of r.rows) L.push(line(row.key, row));
  }
  if (r.workers.length) {
    L.push("", "Workers (measured seconds; price per kind)");
    for (const w of r.workers) {
      const size = [
        w.memoryGB !== undefined ? `${w.memoryGB} GB` : "",
        w.cpus !== undefined ? `${w.cpus} CPU` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const price = !w.price
        ? "not set"
        : "usdPerHour" in w.price
          ? `$${w.price.usdPerHour}/h`
          : `${w.price.watts} W × $${w.price.usdPerKwh}/kWh`;
      L.push(
        `  ${w.kind.padEnd(12)} ${dur(w.seconds).padStart(8)}  ${size || "size unknown"}  price ${price}`,
      );
    }
  }
  for (const n of r.notes) L.push(`  note: ${n}`);
  return L.join("\n");
}

export function costCommand(opts: CostOptions): number {
  // As `parity usage` does: the agents' tokens are read from their transcripts into the ledger first.
  if (existsSync(join(resolve(opts.dir), "events.jsonl")))
    try {
      collectAgentUsage(resolve(opts.dir));
    } catch {
      /* a transcript that cannot be read must not stop the report of what was recorded */
    }
  const r = costReport(opts.dir, opts);
  if ("error" in r) {
    console.error(`parity cost: ${r.error}`);
    return 2;
  }
  if (r.noData) {
    console.error(`parity cost: no data — ${r.reason}`);
    return 2;
  }
  console.log(opts.json ? JSON.stringify(r) : renderCost(r));
  return 0;
}

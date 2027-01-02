import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectAgentUsage } from "../llm/agent-usage.ts";
import { readPrices } from "../llm/usage.ts";
import { type AgentsReport, agentsReport } from "../timeline/agents.ts";
import { n as tok } from "./usage.ts";

/**
 * `parity agents [--dir .parity] [--round N] [--phase P] [--json] [--prices f]` — one row per agent
 * type: runs, minutes and tokens per run, cost, models, first-attempt approval and rework (see
 * timeline/agents.ts). Reads the agents' transcripts into the usage ledger first, like
 * `parity usage`. Exit 0 report printed, 2 nothing to report (no events, or a bad flag).
 */
export interface AgentsOptions {
  dir: string;
  round?: string;
  phase?: string;
  json?: boolean;
  prices?: string;
  noCollect?: boolean;
}

const pct = (x: number | null) => (x === null ? "-" : `${Math.round(x * 100)}%`);

export function renderAgents(r: AgentsReport): string {
  const L = [
    `parity agents — ${r.agents.reduce((a, x) => a + x.runs, 0)} run(s)${r.filters.round !== undefined ? `, round ${r.filters.round}` : ""}${r.filters.phase ? `, phase ${r.filters.phase}` : ""}`,
    "  '-' = not measured / not judged (never 0% or 100%); tokens are per run, over the runs with a transcript",
    "",
    `  ${"agent".padEnd(15)} runs    min  out/run  in+cw/run  cache-rd/run    cost  1st-try ok  rework  models`,
  ];
  for (const a of r.agents) {
    const fa = a.firstAttemptApproval;
    const models =
      Object.entries(a.models)
        .map(([m, c]) => `${m}×${c}`)
        .join(", ") || "-";
    const verdicts =
      a.verdicts.approve + a.verdicts.changes + (a.verdicts.inconclusive ?? 0)
        ? `  [verdicts: ${a.verdicts.approve} approve, ${a.verdicts.changes} changes${a.verdicts.inconclusive ? `, ${a.verdicts.inconclusive} inconclusive` : ""}]`
        : "";
    const denied = a.denied ? `  [denied: ${a.denied}]` : "";
    L.push(
      `  ${a.agent.padEnd(15)} ${String(a.runs).padStart(4)} ${(a.avgMinutes === null ? "-" : String(a.avgMinutes)).padStart(6)} ${tok(a.tokens.avgOutput).padStart(8)} ${tok(a.tokens.avgInputCacheWrite).padStart(10)} ${tok(a.tokens.avgCacheRead).padStart(13)} ${(a.costUsd === null ? "-" : `${a.costPartial ? "≥" : ""}$${a.costUsd.toFixed(2)}`).padStart(7)}  ${(fa.rate === null ? "-" : `${pct(fa.rate)} (${fa.approved}/${fa.judged})`).padStart(10)} ${pct(a.rework.pct).padStart(7)}  ${models}${verdicts}${denied}`,
    );
  }
  if (r.unpriced.length)
    L.push("", `  no price for: ${r.unpriced.join(", ")} (their cost is left out, not guessed)`);
  for (const note of r.notes) L.push(`  note: ${note}`);
  return L.join("\n");
}

export function agentsCommand(opts: AgentsOptions): number {
  const err = (m: string) => {
    console.error(`parity agents: ${m}`);
    return 2;
  };
  const dir = resolve(opts.dir);
  const round = opts.round === undefined ? undefined : Number(opts.round);
  if (round !== undefined && !Number.isInteger(round))
    return err(`--round "${opts.round}" is not an integer`);
  if (!existsSync(join(dir, "events.jsonl")))
    return err(`nothing recorded: ${join(dir, "events.jsonl")} does not exist`);
  const prices = readPrices(opts.prices);
  if (prices === null)
    return err(`prices ${opts.prices ?? process.env.PARITY_PRICES} is not readable JSON`);
  if (!opts.noCollect) {
    try {
      collectAgentUsage(dir);
    } catch {
      /* what is recorded is still reported */
    }
  }
  const r = agentsReport(dir, { round, phase: opts.phase, prices });
  if (!r.agents.length) return err(r.notes[0] ?? "no agent dispatch");
  console.log(opts.json ? JSON.stringify(r) : renderAgents(r));
  return 0;
}

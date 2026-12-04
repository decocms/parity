import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { type UsageLine, summarizeUsage } from "../llm/usage.ts";
import { computeTimeline, parseEvents } from "../timeline/compute.ts";
import { loadUsage } from "./timeline.ts";

/**
 * `parity budget` — the run's token budget (`state.budget.tokens`) against what the run spent.
 *
 * `budget.fixRounds` caps how many rounds a run gets, but not what one round costs: a single
 * round of an autonomous run was measured at ~51M tokens, so a run can spend everything inside
 * its first rounds with the round counter nowhere near its limit. Spend is read from the same
 * places `parity timeline` reads (the orchestrator and agent transcripts the event log points
 * at) plus parity's own LLM ledger (`llm-usage.jsonl`), so the number here is the one the
 * timeline explains. It records a `budget-usage` event; the autonomy Stop hook stops the loop on
 * the latest one when it is at or over `budget.tokens` (hooks/lib/loop.mjs).
 *
 * Exit 0 under 80% (`ok`) or at 80–100% (`warn`), 1 spent, 2 cannot judge: no budget set, or
 * nothing measured — "not measured" is never "under budget".
 */
export interface BudgetOptions {
  dir: string;
  json?: boolean;
  transcripts?: string;
}

export const WARN_AT = 0.8;

export type BudgetVerdict = "ok" | "warn" | "spent" | "unset" | "unmeasured";

/** Pure. `used` null = nothing measured. */
export function budgetVerdict(limit: number | null, used: number | null): BudgetVerdict {
  if (limit === null || !(limit > 0)) return "unset";
  if (used === null) return "unmeasured";
  return used >= limit ? "spent" : used >= WARN_AT * limit ? "warn" : "ok";
}

export function budgetCommand(opts: BudgetOptions): number {
  const dir = resolve(opts.dir);
  const state = (() => {
    try {
      return JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  const raw = state?.budget?.tokens;
  const limit = typeof raw === "number" && Number.isFinite(raw) ? raw : null;

  const evFile = join(dir, "events.jsonl");
  const { events } = existsSync(evFile)
    ? parseEvents(readFileSync(evFile, "utf8"))
    : { events: [] };
  let transcripts: number | null = null;
  let coverage = { runsMeasured: 0, runsTotal: 0, orchestratorMeasured: false };
  if (events.length) {
    const window: [number, number] = [
      Date.parse(events[0]?.ts ?? ""),
      Date.parse(events.at(-1)?.ts ?? ""),
    ];
    const usage = loadUsage(events, window, opts.transcripts ? [resolve(opts.transcripts)] : []);
    const t = computeTimeline(events, {}, usage);
    if (t.tokens) {
      transcripts = t.tokens.total.total;
      coverage = t.tokens.coverage;
    }
  }
  const ledgerFile = join(dir, "llm-usage.jsonl");
  const ledger = existsSync(ledgerFile)
    ? summarizeUsage(
        readFileSync(ledgerFile, "utf8")
          .split("\n")
          .flatMap((l) => {
            try {
              return l.trim() ? [JSON.parse(l) as Partial<UsageLine>] : [];
            } catch {
              return [];
            }
          }),
      ).tokens
    : null;
  const used = transcripts === null && ledger === null ? null : (transcripts ?? 0) + (ledger ?? 0);
  const verdict = budgetVerdict(limit, used);
  const pct = limit && used !== null ? Math.round((used / limit) * 100) : null;
  // A floor, not a total, when some transcripts could not be read: said, not hidden.
  const partial = coverage.runsMeasured < coverage.runsTotal || !coverage.orchestratorMeasured;
  const out = { verdict, limit, used, pct, transcripts, ledger, partial, ...coverage };

  if (verdict === "ok" || verdict === "warn" || verdict === "spent")
    emitEvent(dir, "budget-usage", {
      round: state?.round ?? undefined,
      verdict,
      limit,
      used,
      pct,
      partial,
    });

  if (opts.json) console.log(JSON.stringify(out));
  else
    console.log(
      verdict === "unset"
        ? "parity budget: no token budget set (budget.tokens in migration.json): cannot judge"
        : verdict === "unmeasured"
          ? "parity budget: no token spend could be measured (no transcript, no ledger): cannot judge"
          : `parity budget: ${verdict} — ${used} of ${limit} tokens (${pct}%)${partial ? `, a floor: ${coverage.runsMeasured}/${coverage.runsTotal} agent runs measured${coverage.orchestratorMeasured ? "" : ", orchestrator not measured"}` : ""}`,
    );
  return verdict === "spent" ? 1 : verdict === "unset" || verdict === "unmeasured" ? 2 : 0;
}

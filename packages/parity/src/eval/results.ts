import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

/**
 * One line per scored commit in `results.jsonl`. Additive only: whatever runs the agents later
 * appends to the same file, so a new field is optional and none is renamed.
 */

/** What only the agent's runner knows (`--metrics <file>`). Absent = not measured, never zero. */
export const RunMetrics = z
  .object({
    costUsd: z.number().nonnegative().optional(),
    wallSeconds: z.number().nonnegative().optional(),
    /** Share of reviews approved at the first attempt, 0 to 1. */
    firstPassApproval: z.number().min(0).max(1).optional(),
    dispatches: z.number().int().nonnegative().optional(),
    /** `parity eval run`: a person had to answer (headless, each one was refused and counted). */
    interventions: z.number().int().nonnegative().optional(),
    /** Tokens by model, as the session reported them. */
    tokens: z
      .record(
        z.string(),
        z.object({
          input: z.number(),
          output: z.number(),
          cacheRead: z.number(),
          cacheWrite: z.number(),
          cacheWrite1h: z.number().optional(),
        }),
      )
      .optional(),
    /** What the tokens cost at least, when the exact cost is unknown (a cut session, an unpriced model). `costUsd` is then absent. */
    costFloorUsd: z.number().nonnegative().optional(),
    /** How the agent's session ended (`completed`, `max-turns`, `budget`, `time`, `error`, `lost`, `usage-limit`). */
    exit: z.string().optional(),
  })
  .strict();
export type RunMetrics = z.infer<typeof RunMetrics>;

const Outcome = z.enum(["pass", "fail", "inconclusive"]);
export type Outcome = z.infer<typeof Outcome>;

const EvalResult = z.object({
  ts: z.string(),
  task: z.string(),
  /** Who produced the commit: `plugin`, `hub`, `reference`… */
  side: z.string(),
  /** What exactly ran on that side, such as the plugin's commit. */
  sideVersion: z.string().optional(),
  commit: z.string(),
  outcome: Outcome,
  /** Why it is not a pass, most important first. */
  reasons: z.array(z.string()),
  /** Null when nothing was scored. Never 0 for "no score". */
  score: z.number().nullable(),
  targetScore: z.number().optional(),
  /** Pages the task asked for, held-out ones included. */
  pages: z.number(),
  authenticity: z
    .object({ status: Outcome, evidence: z.array(z.string()), notes: z.array(z.string()) })
    .optional(),
  acceptance: Outcome.optional(),
  /** 5xx answers of the candidate's server in the counted attempt. Absent = not known, not "none". */
  serverErrors: z.array(z.string()).optional(),
  /** The server answered 5xx, so the same build was scored again; `score` is the second attempt's. */
  retry: z
    .object({
      reason: z.string(),
      first: z.object({ score: z.number().nullable(), serverErrors: z.array(z.string()) }),
    })
    .optional(),
  metrics: RunMetrics.strip().default({}),
  /** The three things two results must share to be comparable. */
  parityVersion: z.string(),
  taskSha256: z.string(),
  goldenSha256: z.string().optional(),
  /** Where the evidence of the score is (report.json, screenshots, logs). */
  dir: z.string().optional(),
});
export type EvalResult = z.infer<typeof EvalResult>;

export function appendResult(file: string, r: EvalResult): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(EvalResult.parse(r))}\n`);
}

/** `unreadable` is returned, not swallowed: a lost line is a lost failure. */
export function readResults(file: string): { results: EvalResult[]; unreadable: number } {
  const out = { results: [] as EvalResult[], unreadable: 0 };
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.results.push(EvalResult.parse(JSON.parse(line)));
    } catch {
      out.unreadable++;
    }
  }
  return out;
}

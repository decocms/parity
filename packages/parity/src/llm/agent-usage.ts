/**
 * Tokens per agent dispatch, into the same ledger as the CLI's own LLM calls
 * (`.parity/llm-usage.jsonl`, `kind: "agent"`): one file, one reader (`parity usage`).
 *
 * The source is the agents' own transcripts, the only place a run's real totals exist (the hook's
 * PostToolUse `totalTokens` covers the last request only: see hooks/emit-agent-lifecycle.mjs).
 * The hook cannot read them itself — whether a subagent transcript is flushed when SubagentStop
 * fires is not documented — so collection is a separate, idempotent step: it runs at an agent's
 * stop and again whenever `parity usage` is read, and a dispatch whose transcript is missing, still
 * being written or unreadable is left for the next pass. A dispatch is written once, keyed by its
 * tool_use id; nothing is ever written as zero for a transcript that could not be read.
 */
import { appendFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { runTranscriptFiles } from "../commands/timeline.ts";
import { readEvents, readJsonl } from "../hub/data.ts";
import { readTranscript } from "../timeline/transcript.ts";
import type { UsageLine } from "./usage.ts";

export interface CollectResult {
  added: number;
  /** Dispatches without an agent-stop yet. */
  running: number;
  /** No transcript found, or it held no usage: tried again next pass. */
  unreadable: number;
  /** Stopped, but its events name no agent id (an older log): no transcript can ever be found for it,
   *  so it is not "pending" and must not keep a warning up forever. */
  unmeasurable: number;
  /** Transcript touched within `settleMs`: probably still being written. */
  unsettled: number;
}

export function collectAgentUsage(
  dir: string,
  opts: { now?: number; settleMs?: number } = {},
): CollectResult {
  const now = opts.now ?? Date.now();
  const settleMs = opts.settleMs ?? 3000;
  const ledger = join(dir, "llm-usage.jsonl");
  const res: CollectResult = { added: 0, running: 0, unreadable: 0, unmeasurable: 0, unsettled: 0 };
  const events = readEvents(dir);
  if (!events.length) return res;
  const have = new Set(
    (existsSync(ledger) ? readJsonl<Partial<UsageLine>>(ledger) : [])
      .filter((l) => l.kind === "agent")
      .map((l) => l.dispatchId),
  );
  const { runs, files } = runTranscriptFiles(events, []);
  const attemptOf = new Map<string, number>();
  for (const e of events)
    if (e.type === "agent-start" && typeof e.id === "string" && typeof e.attempt === "number")
      attemptOf.set(e.id, e.attempt);
  const lines: UsageLine[] = [];
  for (const r of runs) {
    if (have.has(r.key)) continue;
    if (r.stopMs === undefined) {
      res.running++;
      continue;
    }
    if (!r.agentId) {
      res.unmeasurable++;
      continue;
    }
    const file = files.get(r.key);
    if (!file) {
      res.unreadable++;
      continue;
    }
    let touched: number;
    try {
      touched = statSync(file).mtimeMs;
    } catch {
      res.unreadable++; // listed a moment ago, gone now: tried again next pass
      continue;
    }
    if (now - touched < settleMs) {
      res.unsettled++;
      continue;
    }
    const u = readTranscript(file);
    if (!u) {
      res.unreadable++;
      continue;
    }
    // A model that spent no tokens served nothing (Claude Code's `<synthetic>` placeholder for an API error).
    const models = Object.fromEntries(
      Object.entries(u.byModel)
        .filter(([, t]) => t.total > 0)
        .map(([m, t]) => [
        m,
        {
          input: t.input,
          output: t.output,
          cacheRead: t.cacheRead,
          cacheWrite: t.cacheCreation,
          // Only when every cache write of the model came with its split: a partial split would price
          // the unsplit part as 5-minute and call the result exact.
          ...(t.cacheSplit === t.cacheCreation && t.cacheSplit !== undefined
            ? { cacheWrite1h: t.cacheCreation1h ?? 0 }
            : {}),
        },
      ]),
    );
    // The model that wrote the most is the dispatch's model; `models` keeps the split for pricing.
    const model =
      Object.entries(u.byModel).sort((a, b) => b[1].output - a[1].output)[0]?.[0] ??
      u.model ??
      "unknown";
    lines.push({
      ts: new Date(r.stopMs).toISOString(),
      kind: "agent",
      feature: `agent:${r.agent}`,
      provider: "claude-code",
      model,
      input: u.tokens.input,
      output: u.tokens.output,
      cacheRead: u.tokens.cacheRead,
      cacheWrite: u.tokens.cacheCreation,
      // The transcript carries tokens, not dollars: cost is applied at read time from a price table.
      costUsd: null,
      ms: r.durationMs ?? r.stopMs - r.startMs,
      outcome: r.ok === false ? "error" : "ok",
      ...(r.ok === false && r.signal ? { error: r.signal } : {}),
      agent: r.agent,
      phase: r.phase,
      round: r.round,
      page: r.page,
      card: r.card ?? r.component,
      dispatchId: r.key,
      attempt: attemptOf.get(r.key),
      turns: u.turns,
      models,
    });
  }
  if (lines.length) {
    appendFileSync(ledger, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    res.added = lines.length;
  }
  return res;
}

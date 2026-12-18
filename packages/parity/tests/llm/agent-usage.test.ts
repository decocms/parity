import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageCommand } from "../../src/commands/usage.ts";
import { readiness } from "../../src/hub/readiness.ts";
import { collectAgentUsage } from "../../src/llm/agent-usage.ts";
import type { UsageLine } from "../../src/llm/usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const T0 = Date.parse("2026-01-01T10:00:00Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const jl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

/** One assistant message as Claude Code writes it: once per content block, same id and usage each time. */
const msg = (
  id: string,
  at: number,
  u: [number, number, number, number],
  model = "claude-model-a",
) =>
  ["text", "tool_use"].map((t) => ({
    type: "assistant",
    timestamp: iso(at),
    message: {
      id,
      model,
      content: [{ type: t, text: "x" }],
      usage: {
        input_tokens: u[0],
        output_tokens: u[1],
        cache_read_input_tokens: u[2],
        cache_creation_input_tokens: u[3],
      },
    },
  }));

describe("collecting agent dispatches into the usage ledger", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const ledger = () => join(dir, "llm-usage.jsonl");
  const lines = (): UsageLine[] =>
    readFileSync(ledger(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  /** A dispatch: start, optional stop pointing at a transcript file. */
  const dispatch = (
    id: string,
    agent: string,
    round: number,
    o: { transcript?: string; stop?: boolean } = {},
  ) => {
    const rows: unknown[] = [
      {
        type: "agent-start",
        ts: iso(0),
        id,
        agent,
        task: "t",
        round,
        phase: "porting",
        page: "/p",
      },
    ];
    if (o.stop !== false)
      rows.push({
        type: "agent-stop",
        ts: iso(60_000),
        id,
        agentId: `ag-${id}`,
        agentTranscript: o.transcript,
        ok: true,
      });
    appendFileSync(join(dir, "events.jsonl"), jl(rows));
  };
  const transcript = (name: string, rows: unknown[]) => {
    const p = join(tmp.path, name);
    writeFileSync(p, jl(rows));
    utimesSync(p, new Date(T0), new Date(T0)); // settled long ago
    return p;
  };
  const NOW = T0 + 3_600_000;

  beforeEach(() => {
    tmp = makeTmpDir("agent-usage-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir);
  });
  afterEach(() => tmp.cleanup());

  it("writes one line per finished dispatch with the transcript's real totals, once", () => {
    // m1 is written as two blocks: counted once. m2 on another model.
    const t1 = transcript("a.jsonl", [
      ...msg("m1", 1000, [10, 5, 100, 20]),
      ...msg("m2", 2000, [2, 7, 200, 0], "claude-model-b"),
    ]);
    dispatch("d1", "porter", 1, { transcript: t1 });
    expect(collectAgentUsage(dir, { now: NOW })).toMatchObject({ added: 1 });
    const [l] = lines();
    expect(l).toMatchObject({
      kind: "agent",
      feature: "agent:porter",
      agent: "porter",
      phase: "porting",
      round: 1,
      page: "/p",
      dispatchId: "d1",
      outcome: "ok",
      input: 12,
      output: 12,
      cacheRead: 300,
      cacheWrite: 20,
      costUsd: null,
      turns: 2,
      ms: 60_000,
    });
    expect(l?.models).toEqual({
      "claude-model-a": { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 },
      "claude-model-b": { input: 2, output: 7, cacheRead: 200, cacheWrite: 0 },
    });
    expect(collectAgentUsage(dir, { now: NOW }).added).toBe(0);
    expect(lines()).toHaveLength(1);
  });

  it("a model that spent no tokens (Claude Code's <synthetic> placeholder) is not one the dispatch used", () => {
    const t = transcript("syn.jsonl", [
      ...msg("m1", 1000, [10, 5, 100, 20]),
      ...msg("m2", 2000, [0, 0, 0, 0], "<synthetic>"),
    ]);
    dispatch("d1", "porter", 1, { transcript: t });
    collectAgentUsage(dir, { now: NOW });
    expect(Object.keys(lines()[0]?.models ?? {})).toEqual(["claude-model-a"]);
  });

  it("never writes a zero for what it could not read: running, no transcript, still being written", () => {
    dispatch("run", "fixer", 1, { stop: false });
    dispatch("gone", "fixer", 1, { transcript: join(tmp.path, "missing.jsonl") });
    const fresh = join(tmp.path, "fresh.jsonl");
    writeFileSync(fresh, jl(msg("m1", 1, [1, 1, 0, 0])));
    dispatch("busy", "fixer", 1, { transcript: fresh });
    const r = collectAgentUsage(dir, { now: Date.now(), settleMs: 60_000 });
    expect(r).toEqual({ added: 0, running: 1, unreadable: 1, unmeasurable: 0, unsettled: 1 });
    expect(() => readFileSync(ledger())).toThrow();
    // Next pass, once it settled, picks the busy one up.
    expect(collectAgentUsage(dir, { now: Date.now() + 120_000, settleMs: 60_000 }).added).toBe(1);
  });

  it("`parity usage --by` reads the ledger it just filled; --prices adds cost, an unknown model stays unpriced", () => {
    dispatch("d1", "porter", 1, {
      transcript: transcript("a.jsonl", msg("m1", 1, [1_000_000, 0, 0, 0])),
    });
    dispatch("d2", "fixer", 2, {
      transcript: transcript("b.jsonl", msg("m1", 1, [0, 1_000_000, 0, 0], "claude-model-z")),
    });
    const prices = join(tmp.path, "prices.json");
    writeFileSync(
      prices,
      JSON.stringify({
        "claude-model-a": { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 },
      }),
    );
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    try {
      expect(usageCommand({ dir, by: "agent", json: true, prices })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const r = JSON.parse(out[0] as string);
    const row = (k: string) => r.rows.find((x: { key: string }) => x.key === k);
    expect(row("porter")).toMatchObject({ calls: 1, input: 1_000_000, costUsd: 3 });
    expect(row("fixer")).toMatchObject({ calls: 1, output: 1_000_000, costUsd: null });
    expect(r.unpriced).toEqual(["claude-model-z"]);
    expect(usageCommand({ dir, by: "nope" })).toBe(2);
  });

  it("`parity usage` says how many dispatches are not in its totals, in JSON and in the table", () => {
    dispatch("d1", "porter", 1, { transcript: transcript("a.jsonl", msg("m1", 1, [5, 5, 0, 0])) });
    dispatch("gone", "fixer", 1, { transcript: join(tmp.path, "missing.jsonl") });
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    try {
      expect(usageCommand({ dir, by: "agent", json: true })).toBe(0);
      expect(usageCommand({ dir, by: "agent" })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(out[0] as string)).toMatchObject({ uncollected: 1, unmeasured: 0 });
    expect(out[1]).toContain("1 dispatch(es) not measured yet");
  });

  it("a stopped dispatch whose log never named its agent id is `unmeasurable`, not pending forever", () => {
    appendFileSync(
      join(dir, "events.jsonl"),
      jl([
        {
          type: "agent-start",
          ts: iso(0),
          id: "old",
          agent: "parity:porter",
          round: 1,
          phase: "porting",
        },
        { type: "agent-stop", ts: iso(60_000), id: "old", ok: true },
      ]),
    );
    expect(collectAgentUsage(dir, { now: NOW })).toEqual({
      added: 0,
      running: 0,
      unreadable: 0,
      unmeasurable: 1,
      unsettled: 0,
    });
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    try {
      dispatch("d1", "porter", 1, {
        transcript: transcript("a.jsonl", msg("m1", 1, [5, 5, 0, 0])),
      });
      expect(usageCommand({ dir, by: "agent", json: true })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(out[0] as string)).toMatchObject({ uncollected: 0, unmeasured: 1 });
  });

  it("the transcript's 5m/1h cache-write split reaches the ledger only when every write carried it", () => {
    const row = (id: string, creation: Record<string, number> | undefined, total: number) => ({
      type: "assistant",
      timestamp: iso(1),
      message: {
        id,
        model: "claude-model-a",
        content: [{ type: "text", text: "x" }],
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: total,
          ...(creation ? { cache_creation: creation } : {}),
        },
      },
    });
    dispatch("s1", "porter", 1, {
      transcript: transcript("s1.jsonl", [
        row("m1", { ephemeral_5m_input_tokens: 70, ephemeral_1h_input_tokens: 30 }, 100),
      ]),
    });
    dispatch("s2", "porter", 1, {
      transcript: transcript("s2.jsonl", [
        row("m1", { ephemeral_5m_input_tokens: 70, ephemeral_1h_input_tokens: 30 }, 100),
        row("m2", undefined, 50),
      ]),
    });
    collectAgentUsage(dir, { now: NOW });
    const by = Object.fromEntries(lines().map((l) => [l.dispatchId, l.models?.["claude-model-a"]]));
    expect(by.s1).toMatchObject({ cacheWrite: 100, cacheWrite1h: 30 });
    // One write had no split: the 1h share is unknown for the model, so it is left out, never guessed.
    expect(by.s2?.cacheWrite).toBe(150);
    expect(by.s2).not.toHaveProperty("cacheWrite1h");
  });

  it("readiness: a feature that went quiet fails the go-live item; a healthy ledger passes; no ledger, no item", () => {
    expect(
      readiness(dir, { now: new Date(NOW) }).items.find((i) => i.id === "llm-features"),
    ).toBeUndefined();
    const l = (feature: string, outcome: string, s: number) => ({
      ts: iso(s * 1000),
      kind: "tool",
      feature,
      outcome,
      provider: "claude-agent-sdk",
      model: "sonnet",
    });
    writeFileSync(
      ledger(),
      jl([
        l("component-detection", "empty", 1),
        l("component-detection", "empty", 2),
        l("selector-discovery", "ok", 3),
      ]),
    );
    expect(
      readiness(dir, { now: new Date(NOW) }).items.find((i) => i.id === "llm-features")?.status,
    ).toBe("pass");
    appendFileSync(ledger(), jl([l("component-detection", "empty", 4)]));
    const item = readiness(dir, { now: new Date(NOW) }).items.find((i) => i.id === "llm-features");
    expect(item?.status).toBe("fail");
    expect(item?.detail).toContain("component-detection (3 seguidas");
  });
});

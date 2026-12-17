import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  noteFailure,
  type UsageLine,
  noteModel,
  noteUsage,
  recordUsage,
  summarizeUsage,
  usageLogPath,
} from "../../src/llm/usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const meta = { kind: "tool" as const, feature: "triage", provider: "anthropic", model: "m" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("llm usage ledger", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let file: string;
  const lines = (): UsageLine[] =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  beforeEach(() => {
    tmp = makeTmpDir();
    file = join(tmp.path, "llm-usage.jsonl");
    process.env.PARITY_USAGE_LOG = file;
  });
  afterEach(() => {
    delete process.env.PARITY_USAGE_LOG;
    tmp.cleanup();
  });

  it("keeps each concurrent call's tokens on its own line", async () => {
    await Promise.all([
      recordUsage({ ...meta, feature: "a" }, async () => {
        await sleep(5);
        noteUsage({ input: 10, output: 1 });
        return "x";
      }),
      recordUsage({ ...meta, feature: "b" }, async () => {
        noteUsage({ input: 20, output: 2 });
        await sleep(1);
        noteUsage({ input: 5 }); // a retry adds up
        return "y";
      }),
    ]);
    const out = lines();
    expect(out).toHaveLength(2);
    expect(out.find((l) => l.feature === "a")).toMatchObject({
      input: 10,
      output: 1,
      outcome: "ok",
    });
    expect(out.find((l) => l.feature === "b")).toMatchObject({
      input: 25,
      output: 2,
      outcome: "ok",
    });
  });

  it("keeps `model` as asked, with no requestedModel, when the served model is the same or unknown", async () => {
    await recordUsage(meta, async () => "x");
    await recordUsage(meta, async () => {
      noteModel("m");
      return "x";
    });
    const out = lines();
    expect(out).toHaveLength(2);
    for (const l of out) {
      expect(l.model).toBe("m");
      expect(l).not.toHaveProperty("requestedModel");
    }
  });

  it("records failures, and tokens nobody reported as null, not 0", async () => {
    await recordUsage(meta, async () => null);
    await expect(recordUsage(meta, async () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    const out = lines();
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ outcome: "empty", input: null, output: null, costUsd: null });
    expect(out[1]).toMatchObject({ outcome: "error", error: "boom" });
  });

  it("a provider that gave up with a reason is an error with that reason, not an empty answer", async () => {
    // The sandbox case: every call answered "Not logged in" and the ledger said `empty` 72 times.
    await recordUsage(meta, async () => {
      noteFailure("Not logged in · Please run /login");
      return null;
    });
    await recordUsage(meta, async () => null);
    const out = lines();
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ outcome: "error", error: "Not logged in · Please run /login" });
    expect(out[0]).not.toHaveProperty("failure");
    expect(out[1]).toMatchObject({ outcome: "empty" });
  });

  it("never stores prompt or response content", async () => {
    await recordUsage(meta, async () => "the model's secret answer");
    expect(readFileSync(file, "utf8")).not.toContain("secret");
  });

  it("writes nowhere outside a migration (no PARITY_USAGE_LOG, no ./.parity)", () => {
    delete process.env.PARITY_USAGE_LOG;
    const cwd = process.cwd();
    process.chdir(tmp.path);
    try {
      expect(usageLogPath()).toBeNull();
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("summarizeUsage", () => {
  it("an empty ledger is not measured: zero calls, every total null", () => {
    const s = summarizeUsage([]);
    expect(s.calls).toBe(0);
    expect(s.tokens).toBeNull();
    expect(s.costUsd).toBeNull();
    expect(s.days).toEqual([]);
  });

  it("says how many calls answered, came back empty or failed, and the newest error", () => {
    const l = (outcome: string, error?: string) => ({ ts: "2026-12-17T00:00:00Z", feature: "f", outcome, input: 0, output: 0, ...(error ? { error } : {}) }) as never;
    const s = summarizeUsage([l("empty"), l("empty"), l("error", "old"), l("error", "Not logged in"), l("ok")]);
    expect(s.calls).toBe(5);
    expect([s.ok, s.empty, s.errors]).toEqual([1, 2, 2]);
    expect(s.lastError).toBe("Not logged in");
  });

  it("calls that reported no tokens are counted, not folded in as 0", () => {
    const s = summarizeUsage([
      {
        ts: "2026-12-01T10:00:00Z",
        feature: "triage",
        input: null,
        output: null,
        costUsd: null,
        outcome: "error",
      },
    ]);
    expect(s.calls).toBe(1);
    expect(s.unmeasured).toBe(1);
    expect(s.errors).toBe(1);
    expect(s.tokens).toBeNull();
  });

  it("sums by UTC day and by feature, biggest spender first", () => {
    const s = summarizeUsage([
      {
        ts: "2026-12-01T10:00:00Z",
        feature: "triage",
        input: 100,
        output: 10,
        cacheRead: 5,
        costUsd: 0.5,
      },
      { ts: "2026-12-02T23:59:00Z", feature: "card", input: 1000, output: 50 },
      { ts: "2026-12-02T01:00:00Z", feature: "triage", input: 1, output: 1, costUsd: null },
    ]);
    expect(s.days.length).toBeGreaterThan(0); // floor
    expect(s.days.map((d) => [d.day, d.tokens, d.calls])).toEqual([
      ["2026-12-01", 115, 1],
      ["2026-12-02", 1052, 2],
    ]);
    expect(s.byFeature.map((f) => f.feature)).toEqual(["card", "triage"]);
    expect(s.tokens).toBe(1167);
    expect(s.costUsd).toBe(0.5);
    expect(s.unmeasured).toBe(0);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type UsageLine, noteUsage, recordUsage, usageLogPath } from "../../src/llm/usage.ts";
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

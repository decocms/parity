import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { FOUR, PROD_HTML, pairCtx, record } from "./helpers.ts";

// Separate file: this mocks runAllChecks for the whole module graph.
vi.mock("../../src/checks/index.ts", async (orig) => {
  const real = await orig<typeof import("../../src/checks/index.ts")>();
  return {
    ...real,
    runAllChecks: vi.fn(async (...a: Parameters<typeof real.runAllChecks>) => {
      if (process.env.REPLAY_TEST_THROW) throw new Error("boom");
      return real.runAllChecks(...a);
    }),
  };
});

const t = makeTmpDir("replay-throw-");
afterEach(() => {
  process.env.REPLAY_TEST_THROW = undefined;
});

describe("replayRecording when the checks blow up", () => {
  it("restores globalThis.fetch", async () => {
    const dir = join(t.path, "rec");
    await record(dir, pairCtx(join(t.path, "src"), PROD_HTML, PROD_HTML), FOUR);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { replayRecording } = await import("../../src/replay/replay.ts");
    const orig = globalThis.fetch;
    process.env.REPLAY_TEST_THROW = "1";
    await expect(replayRecording(dir)).rejects.toThrow("boom");
    expect(globalThis.fetch).toBe(orig);
    t.cleanup();
  });
});

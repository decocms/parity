import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import { replayRecording } from "../../src/replay/replay.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { CAND_HTML_DIFFERENT, FOUR, PROD_HTML, pairCtx, record } from "./helpers.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("scoreChecks: the module counts of a run and of its replay", () => {
  it("are the same, and not empty", async () => {
    const t = makeTmpDir("score-counts-");
    cleanups.push(t.cleanup);
    const ctx = pairCtx(join(t.path, "src"), PROD_HTML, CAND_HTML_DIFFERENT);
    const direct = scoreChecks(await runAllChecks(ctx, undefined, new Set(FOUR)), {}, ctx);

    const dir = join(t.path, "rec");
    await record(dir, ctx, FOUR);
    const replayed = await replayRecording(dir);
    const again = scoreChecks(replayed.checks, {}, ctx);

    // Floor: an empty `counts` on both sides would compare equal and prove nothing.
    expect(direct.moduleVerdicts.flatMap((m) => m.counts ?? []).length).toBeGreaterThan(0);
    expect(again.moduleVerdicts.map((m) => [m.module, m.counts, m.checksCounting])).toEqual(
      direct.moduleVerdicts.map((m) => [m.module, m.counts, m.checksCounting]),
    );
    expect(replayed.verdict.status).toBe(direct.verdict.status);
  });
});

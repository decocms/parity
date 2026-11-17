import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { withHealthyCand } from "../../src/checks/lib/cand-degraded.ts";
import { replayRecording } from "../../src/replay/replay.ts";
import { loadCheckContext } from "../../src/storage/capture-store.ts";
import type { CheckResult } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { CAND_HTML_DIFFERENT, FOUR, PROD_HTML, pairCtx, record } from "./helpers.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function mark(ctx: ReturnType<typeof pairCtx>) {
  for (const p of ctx.candPages) p.candDegraded = "document 245 KB against 1946 KB at priming";
  return ctx;
}

describe("a degraded capture is not judged", () => {
  it("is inconclusive in a content check, counted, and the run is not a pass", async () => {
    const t = makeTmpDir("cand-degraded-");
    cleanups.push(t.cleanup);
    const results = await runAllChecks(
      mark(pairCtx(t.path, PROD_HTML, CAND_HTML_DIFFERENT)),
      undefined,
      new Set(FOUR),
    );
    const html = results.find((r) => r.name === "html-structural-diff")!;
    expect(html.issues.filter((i) => !i.inconclusive)).toEqual([]);
    expect(html.issues.some((i) => i.id.includes(":cand-degraded:") && i.inconclusive)).toBe(true);
    expect(html.issues[0]!.summary).toContain("captured while the candidate was degraded");
    expect(html.inconclusive).toBe(1);
    expect(html.compared ?? 0).toBe(0);
    expect(results.every((r) => r.status !== "pass")).toBe(true);
  });

  it("same page, not marked: judged live (the finding is real)", async () => {
    const t = makeTmpDir("cand-degraded-");
    cleanups.push(t.cleanup);
    const results = await runAllChecks(
      pairCtx(t.path, PROD_HTML, CAND_HTML_DIFFERENT),
      undefined,
      new Set(FOUR),
    );
    expect(results.flatMap((r) => r.issues).some((i) => !i.inconclusive)).toBe(true);
  });

  it("scopes per capture: the unmarked page of the run is still judged", async () => {
    const seen: string[] = [];
    const spy = (ctx: { candPages: { url: string }[] }): CheckResult => {
      for (const p of ctx.candPages) seen.push(p.url);
      return { name: "spy", status: "pass", severity: "low", durationMs: 0, summary: "", issues: [] };
    };
    Object.defineProperty(spy, "name", { value: "spy" });
    const r = await withHealthyCand(spy as never)(
      makeContext({
        prodPages: [
          makePageCapture({ url: "http://x/a", side: "prod" }),
          makePageCapture({ url: "http://x/b", side: "prod" }),
        ],
        candPages: [
          makePageCapture({ url: "http://x/a", side: "cand", candDegraded: "x" }),
          makePageCapture({ url: "http://x/b", side: "cand" }),
        ],
      }),
    );
    expect(seen).toEqual(["http://x/b"]);
    expect(r.status).toBe("warn");
  });

  it("round-trips through a recording and replay reaches the same verdict; an older recording still loads", async () => {
    const t = makeTmpDir("cand-degraded-");
    cleanups.push(t.cleanup);
    const dir = join(t.path, "rec");
    await record(dir, mark(pairCtx(join(t.path, "src"), PROD_HTML, CAND_HTML_DIFFERENT)), FOUR);
    expect(loadCheckContext(dir).ctx.candPages[0]!.candDegraded).toContain("245 KB");
    const replay = await replayRecording(dir);
    expect(replay.issues.filter((i) => !i.inconclusive && i.check === "html-structural-diff")).toEqual([]);
    expect(replay.issues.some((i) => i.id.includes(":cand-degraded:"))).toBe(true);

    const old = join(t.path, "old");
    await record(old, pairCtx(join(t.path, "src2"), PROD_HTML, PROD_HTML), FOUR);
    expect(loadCheckContext(old).ctx.candPages[0]!.candDegraded).toBeUndefined();
  });
});

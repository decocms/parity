import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProdVaries } from "../../src/migrate/prod-varies.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import type { CheckResult, Issue } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { META, PROD_HTML, pairCtx } from "./helpers.ts";

// A `run --golden --record` of a page whose banner rotates in production (#908). The visual check is stubbed with
// the one finding it would file there: what is under test is that the replay applies the run's rule, not the pixels.
const KEY = "/::desktop";
const BANNER = { x: 0, y: 100, width: 1440, height: 500, type: "image-source", summary: "s" };
let findingType = "image-source";

function visualCheck(): CheckResult {
  const hotspot = { x: 20, y: 120, width: 600, height: 400, pixelCount: 240_000 };
  const issue: Issue = {
    id: `visual:heatmap:${KEY}:0`,
    severity: "high",
    category: "visual",
    page: KEY,
    check: "visual-regression-keyframes",
    summary: `[${findingType}] the hero's banner`,
  };
  return {
    ...{ name: "visual-regression-keyframes", status: "fail", severity: "high", durationMs: 1 },
    ...{ summary: "", issues: [issue], unit: "page-pair", compared: 1, passed: 0, inconclusive: 0 },
    data: {
      visualDiff: {
        results: [
          {
            ...{ pageKey: KEY, pagePath: "/", pageLabel: KEY, viewport: "desktop", pctDiff: 5 },
            ...{ prodScreenshotPath: "/nowhere/p.png", candScreenshotPath: "/nowhere/c.png" },
            verdict: "diffs",
            findings: [{ type: findingType, severity: "high", summary: "banner", hotspot }],
          },
        ],
      },
    },
  } as unknown as CheckResult;
}

// Separate file: this mocks runAllChecks for the whole module graph.
vi.mock("../../src/checks/index.ts", async (orig) => {
  const real = await orig<typeof import("../../src/checks/index.ts")>();
  return { ...real, runAllChecks: vi.fn(async () => [visualCheck()]) };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  findingType = "image-source";
  vi.restoreAllMocks();
});

const measured: ProdVaries = {
  ...{ version: 1, recordedAt: "2026-12-01T00:00:00.000Z", measuredAt: "t", maxShare: 0.33 },
  ...{ seen: "the two loads of production in the recording", kept: "its first load" },
  pages: [
    { key: KEY, page: "/", viewport: "desktop", state: "varies", regions: [BANNER], share: 0.1 },
  ],
};

/** A recording as `run --record` writes it; `prodVaries` as a `--golden` run passes it (absent for a live run). */
function recording(prodVaries?: ProdVaries | null): string {
  const t = makeTmpDir("replay-varies-");
  cleanups.push(t.cleanup);
  const dir = join(t.path, "rec");
  const ctx = pairCtx(join(t.path, "src"), PROD_HTML, PROD_HTML);
  saveCheckContext(dir, ctx, { ...META, ...(prodVaries !== undefined ? { prodVaries } : {}) });
  saveFetchLog(dir, { formatVersion: 1, entries: [] });
  return dir;
}

async function replay(dir: string) {
  const { replayRecording } = await import("../../src/replay/replay.ts");
  return replayRecording(dir);
}

async function cli(dir: string) {
  const { replayCommand } = await import("../../src/commands/replay.ts");
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
  const code = await replayCommand(dir, {});
  vi.restoreAllMocks();
  return { code, text: out.join("\n") };
}

describe("parity replay of a `run --golden` recording, where production varies by itself (#908)", () => {
  it("false positive: sets aside the rotating banner's other image as the run did, and says how many", async () => {
    const r = await replay(recording(measured));
    const issue = r.checks[0]?.issues[0];
    expect(issue?.inconclusive).toBe(true);
    expect(r.prodVaries).toMatchObject({ measured: true, varying: 1, regions: 1, setAside: 1 });
    expect(r.prodVaries?.pages[0]?.setAside).toEqual([`visual:heatmap:${KEY}:0`]);
    // The check no longer fails on it, as in the run (`applyProdVariance`).
    expect(r.outcome.checks["visual-regression-keyframes"]).toBe("warn");
    const { text } = await cli(recording(measured));
    expect(text).toContain("1 finding(s) inside them set aside as inconclusive");
  });

  it("real defect: a wrong size in the same region still counts", async () => {
    findingType = "size";
    const r = await replay(recording(measured));
    expect(r.checks[0]?.issues[0]?.inconclusive).toBeFalsy();
    expect(r.prodVaries).toMatchObject({ setAside: 0, varying: 1 });
    expect(r.outcome.checks["visual-regression-keyframes"]).toBe("fail");
  });

  it("a golden never measured sets nothing aside and says not checked; a live run's recording says nothing", async () => {
    const never = await replay(recording(null));
    expect(never.checks[0]?.issues[0]?.inconclusive).toBeFalsy();
    expect(never.prodVaries).toMatchObject({ measured: false, unchecked: 1, setAside: 0 });
    expect((await cli(recording(null))).text).toContain("production's own variation: not checked");

    const live = await replay(recording());
    expect(live.checks[0]?.issues[0]?.inconclusive).toBeFalsy();
    expect(live.prodVaries).toBeUndefined();
    expect((await cli(recording())).text).not.toContain("production's own variation");
  });
});

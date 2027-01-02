import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readEvents, readJson } from "../../src/hub/data.ts";
import {
  askGoldenAgain,
  goldenAgainOf,
  goldenAgainView,
  runGoldenAgain,
} from "../../src/hub/golden-again.ts";
import { goldenId } from "../../src/hub/golden-copy.ts";
import { runGolden } from "../../src/hub/golden-step.ts";
import { loadRunInput } from "../../src/hub/run-router-input.ts";
import { type RunDecision, runRoute } from "../../src/hub/run-router.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://shop.example.com";
let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v));
const state = () => readJson<Record<string, never>>(join(dir, "migration.json")) ?? {};
const golden = () => (state() as { golden?: Record<string, unknown> }).golden;
const closed = {
  ...{ score: 99, target: 95, run: "r-0", measuredAt: "2026-01-02T00:00:00.000Z", loop: "l" },
  ...{ by: "run-x", at: "2026-01-02T00:00:00.000Z", from: "code" },
};

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  mkdirSync(dir);
  put("migration.json", {
    ...{ phase: "fix", round: 2, siteProfile: "commerce" },
    autonomy: { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
    source: { prodUrl: PROD },
    target: { repo: "acme/store" },
    parity: { preview: "https://cand.example.com" },
    queue: [],
  });
  put("migration-plan.json", {
    ...{ url: PROD, timestamp: "t", source: { kind: "deco-fresh" }, target: {}, components: [] },
    pages: [
      { path: "/", kind: "home", status: "done", closed },
      { path: "/c", kind: "plp", status: "done", closed },
    ],
  });
  emitEvent(dir, "inventory-end", { status: "complete", reason: "the fixture's" });
});
afterEach(() => tmp.cleanup());

/** `parity run --record`, by the real writer: the pages given, each at mobile with its status. */
function recorder(status: Record<string, number>) {
  const runs: string[][] = [];
  const parity = async (args: string[]) => {
    if (args[0] === "ab-detect" || args[0] === "consent-detect")
      return { exit: 2, out: "", err: "" };
    if (args[0] === "open-states")
      return { exit: 0, out: JSON.stringify({ openings: 1, opened: 1 }), err: "" };
    runs.push(args);
    const to = args[args.indexOf("--record") + 1] as string;
    const prodPages = Object.entries(status).map(([path, s]) =>
      makePageCapture({ url: `${PROD}${path}`, pass: "visual", pairKey: path, status: s }),
    );
    if (prodPages.length) {
      saveCheckContext(to, makeContext({ prodPages, viewports: ["mobile"] }), {
        prodUrl: PROD,
        candUrl: PROD,
      });
      saveFetchLog(to, { formatVersion: 1, entries: [] });
    }
    return { exit: 0, out: "", err: "browser crashed" };
  };
  return { runs, parity, measure: async () => null as never };
}
/** The recording in use before the ask: both pages, as the setup left it. */
async function installed() {
  const out = await runGolden({ dir }, recorder({ "/": 200, "/c": 200 }));
  expect(out.status).toBe("recorded");
  return { at: golden()?.recordedAt, id: goldenId(dir) };
}
const route = (): RunDecision => runRoute(loadRunInput(dir, { now: Date.now() }));

describe("production recorded again, asked in the hub (#1236)", () => {
  it("takes one ask once: a second click gives back the same ask, and a second consumer records nothing", async () => {
    await installed();
    const a = askGoldenAgain(dir, "admin");
    expect(askGoldenAgain(dir, "admin")).toEqual({ id: a.id, fresh: false });
    const r = recorder({ "/": 200, "/c": 200 });
    const first = await runGoldenAgain({ dir }, r);
    expect(first).toMatchObject({ id: a.id, status: "recorded", pages: 2 });
    // The run loop, reaching its boundary after the hub took it: nothing waits, nothing is recorded.
    expect(await runGoldenAgain({ dir }, r)).toBeNull();
    // Named by id (the hub's own call, retried): the end on record, not a second recording.
    expect(await runGoldenAgain({ dir, id: a.id }, r)).toMatchObject({ status: "recorded" });
    expect(r.runs).toHaveLength(1);
    expect(readEvents(dir).filter((e) => e.type === "golden-again-end")).toHaveLength(1);
    // The setup's own step sees none of it: no `golden-end` was written, so it neither fails nor starts over.
    expect(readEvents(dir).filter((e) => e.type === "golden-end")).toHaveLength(1);
  });

  it("a recording that fails leaves the old one in place, and says why", async () => {
    const before = await installed();
    askGoldenAgain(dir, "admin");
    const out = await runGoldenAgain({ dir }, recorder({}));
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("no recording"),
    });
    expect(golden()?.recordedAt).toBe(before.at);
    expect(golden()?.replacedAt).toBeUndefined();
    expect(goldenId(dir)).toBe(before.id);
    const view = goldenAgainView(dir, undefined, false);
    expect(view.asks).toHaveLength(1);
    expect(view.asks[0]).toMatchObject({ state: "ended", outcome: "kept" });
    expect(view.recordedAt).toBe(before.at);
  });

  it("a recording with fewer pages than the one in use leaves the old one in place, naming what it lost", async () => {
    const before = await installed();
    askGoldenAgain(dir, "admin");
    // It holds a page, so alone it would be installed: only the one in use, with two, keeps it out.
    const out = await runGoldenAgain({ dir }, recorder({ "/": 200, "/c": 503 }));
    expect(out).toMatchObject({ status: "failed" });
    expect(out?.reason).toContain("it is kept (not held now: /c)");
    expect(golden()?.recordedAt).toBe(before.at);
    expect(goldenId(dir)).toBe(before.id);
    // No round is owed: nothing was replaced.
    expect(goldenAgainOf(readEvents(dir)).recorded).toEqual([]);
  });

  it("a whole recording replaces the old one: the pointer says when, and a joined computer's copy changes with it", async () => {
    const before = await installed();
    expect(golden()?.replacedAt).toBeUndefined();
    askGoldenAgain(dir, "admin");
    await new Promise((r) => setTimeout(r, 5));
    const out = await runGoldenAgain({ dir }, recorder({ "/": 200, "/c": 200 }));
    expect(out?.status).toBe("recorded");
    expect(golden()?.replacedAt).toEqual(expect.stringMatching(/^2\d{3}-/));
    // A joined worker's task names the recording by this identity and fetches it when it holds another.
    expect(goldenId(dir)).not.toBeNull();
    expect(goldenId(dir)).not.toBe(before.id);
    const view = goldenAgainView(dir, undefined, false);
    expect(view.last?.ms).toEqual(expect.any(Number));
    expect(view.asks[0]).toMatchObject({ outcome: "recorded", pages: 2, roundOpened: false });
  });
});

describe("the run router and an ask to record again", () => {
  it("takes it at the round boundary, then opens a round with no page, whose verification measures every page again", async () => {
    await installed();
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
    plan.pages[0].status = "code";
    delete plan.pages[0].closed;
    put("migration-plan.json", plan);
    const { id } = askGoldenAgain(dir, "admin");
    // A page is open: an agent may be reading the recording, so the page comes first.
    expect(route()).toMatchObject({ do: "page", page: "/" });
    plan.pages[0].status = "done";
    plan.pages[0].closed = closed;
    put("migration-plan.json", plan);
    expect(route()).toMatchObject({ do: "run", step: "golden-again", facts: { ask: id } });
    await runGoldenAgain({ dir }, recorder({ "/": 200, "/c": 200 }));
    // No page is reopened: a ready page becomes work only if the new reading puts it below target.
    const round = route();
    expect(round).toMatchObject({ do: "step", step: "round", round: 3, pages: [], golden: [id] });
    emitEvent(dir, "round-start", { round: 3, pages: [], golden: [id], by: "run-x" });
    put("migration.json", { ...state(), round: 3 });
    expect(goldenAgainOf(readEvents(dir))).toEqual({ asked: null, tries: 0, recorded: [] });
    expect(route()).toMatchObject({ do: "run", step: "verification" });
  });

  it("a recording that kept the old one opens no round", async () => {
    await installed();
    askGoldenAgain(dir, "admin");
    await runGoldenAgain({ dir }, recorder({}));
    expect(route()).toMatchObject({ do: "run", step: "verification" });
  });

  it("in go-live, it is taken between the steps, and its round sends the run back to the fix loop", async () => {
    await installed();
    put("migration.json", { ...state(), phase: "go-live" });
    const { id } = askGoldenAgain(dir, "admin");
    expect(route()).toMatchObject({ do: "run", step: "golden-again" });
    await runGoldenAgain({ dir }, recorder({ "/": 200, "/c": 200 }));
    expect(route()).toMatchObject({ do: "step", step: "round", pages: [], golden: [id] });
  });
});

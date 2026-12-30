import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { captureArgs, captureOut, lastPlan, runPlan } from "../../src/hub/plan-step.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
let source: string;
const CONFIRMED = { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" };
const URL_ = "https://www.example.com";

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  source = join(tmp.path, "source-store");
  mkdirSync(dir);
  mkdirSync(source);
  setState();
});
afterEach(() => tmp.cleanup());

function setState(over: Record<string, unknown> = {}) {
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      phase: "reconcile",
      autonomy: CONFIRMED,
      source: { prodUrl: URL_, kind: "deco-fresh", repo: source, confirmed: "repo" },
      target: { platform: "tanstack-deco" },
      ...over,
    }),
  );
}
const plan = (
  pages: Array<Record<string, unknown>>,
  components: Array<Record<string, unknown>> = [],
) => ({
  url: URL_,
  timestamp: "2026-12-30T10:00:00.000Z",
  source: { kind: "deco-fresh", label: "Deco", dir: source, notes: [] },
  target: { name: "tanstack-deco" },
  pages,
  components,
});
const canonical = () => JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
/** A `parity` that writes `captured` where the real capture would, and records what it was asked. */
function capture(captured: unknown, exit = 0) {
  const calls: string[][] = [];
  const parity = async (args: string[]) => {
    calls.push(args);
    const run = join(captureOut(dir), "www.example.com");
    mkdirSync(run, { recursive: true });
    if (captured !== null)
      writeFileSync(join(run, "migration-plan.json"), JSON.stringify(captured));
    return { exit, out: "", err: exit ? "browser crashed\nat page /" : "" };
  };
  return { calls, parity };
}

describe("the plan as a step of the run", () => {
  it("captures with the recorded source and the route scope, and writes the plan", async () => {
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ allow: ["/", "/p/**"], deny: [] }));
    const c = capture(
      plan([
        { path: "/", kind: "home" },
        { path: "/p/shoe", kind: "pdp" },
        { path: "/blog", kind: "other" },
      ]),
    );
    const out = await runPlan({ dir }, { parity: c.parity });
    expect(out).toEqual({
      status: "planned",
      pages: { inScope: 2, total: 3 },
      carried: 0,
      keptUncaptured: [],
    });
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual([
      "capture",
      "--url",
      URL_,
      "--out",
      captureOut(dir),
      "--download-component-assets",
      "--target",
      "tanstack-deco",
      "--routes",
      join(dir, "routes.json"),
      "--source",
      source,
      "--source-kind",
      "deco-fresh",
    ]);
    expect(canonical().pages).toHaveLength(3);
    expect(lastPlan(readEvents(dir))).toEqual({ status: "planned", reason: undefined });
  });

  it("merges, never overwrites: decisions, claim and closed survive, also on rows the capture lost", async () => {
    const closed = {
      score: 92,
      target: 90,
      run: "r1",
      measuredAt: "t",
      loop: "l",
      by: "run-loop",
      at: "t",
      from: "pending",
    };
    const claim = { token: "k", by: "worker-1", heartbeatAt: "2026-12-30T10:00:00.000Z" };
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify(
        plan(
          [
            { path: "/", kind: "home", status: "done", closed },
            { path: "/c/shoes", kind: "plp", status: "pending", claim },
            {
              path: "/p/old",
              kind: "pdp",
              status: "pending",
              closed: {
                ...closed,
                reopened: { run: "r2", score: 70, target: 90, at: "t", to: "pending" },
              },
            },
          ],
          [
            { name: "Header", status: "done", statusSource: "person" },
            { name: "Gone", status: "as-is", reference: "why" },
          ],
        ),
      ),
    );
    const c = capture(plan([{ path: "/", kind: "home" }], [{ name: "Header", status: "pending" }]));
    const out = await runPlan({ dir }, { parity: c.parity });
    expect(out.status).toBe("planned");
    const p = canonical();
    const page = (path: string) => p.pages.find((x: { path: string }) => x.path === path);
    expect(page("/")).toMatchObject({ status: "done", closed });
    expect(page("/c/shoes")).toMatchObject({ claim });
    expect(page("/p/old").closed.reopened.run).toBe("r2");
    expect(p.components.find((x: { name: string }) => x.name === "Header").status).toBe("done");
    expect(p.components.find((x: { name: string }) => x.name === "Gone").status).toBe("as-is");
  });

  it("is repeated after a kill with the same result: the merge is idempotent", async () => {
    const c = capture(plan([{ path: "/", kind: "home" }]));
    await runPlan({ dir }, { parity: c.parity });
    const first = canonical();
    const again = await runPlan({ dir }, { parity: c.parity });
    expect(again.status).toBe("planned");
    expect(canonical()).toEqual(first);
  });

  it("a capture with no page in scope is a failure and writes nothing", async () => {
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ allow: ["/p/**"], deny: [] }));
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify(plan([{ path: "/p/a", kind: "pdp", status: "done" }])),
    );
    const before = readFileSync(join(dir, "migration-plan.json"), "utf8");
    const out = await runPlan(
      { dir },
      { parity: capture(plan([{ path: "/", kind: "home" }])).parity },
    );
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("no page in scope (1 captured"),
    });
    expect(readFileSync(join(dir, "migration-plan.json"), "utf8")).toBe(before);
    const empty = await runPlan({ dir }, { parity: capture(plan([])).parity });
    expect(empty).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("0 captured"),
    });
    expect(lastPlan(readEvents(dir))?.status).toBe("failed");
  });

  it("a capture that fails is a failure with its reason", async () => {
    expect(
      await runPlan({ dir }, { parity: capture(plan([{ path: "/", kind: "home" }]), 1).parity }),
    ).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 1: browser crashed / at page /"),
    });
  });

  it("a capture that ends well and writes no plan is a failure", async () => {
    expect(await runPlan({ dir }, { parity: capture(null).parity })).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("wrote no migration-plan.json"),
    });
  });

  it("does not start without a confirmed contract or a settled source gate, and captures nothing", async () => {
    const c = capture(plan([{ path: "/", kind: "home" }]));
    setState({ autonomy: {} });
    expect((await runPlan({ dir }, { parity: c.parity })).status).toBe("failed");
    setState({ source: { prodUrl: URL_, kind: "unknown" } });
    expect(await runPlan({ dir }, { parity: c.parity })).toMatchObject({
      reason: expect.stringContaining("source gate is not settled"),
    });
    setState({ source: { prodUrl: URL_, confirmed: "design" } });
    expect(await runPlan({ dir }, { parity: c.parity })).toMatchObject({
      reason: expect.stringContaining("parity design"),
    });
    expect(c.calls).toEqual([]);
  });

  it("live-only captures with no source and no hunt on disk", () => {
    const r = captureArgs(dir, { source: { prodUrl: URL_, confirmed: "live-only" } });
    expect(r).toEqual({
      args: [
        "capture",
        "--url",
        URL_,
        "--out",
        captureOut(dir),
        "--download-component-assets",
        "--source-kind",
        "live-only",
        "--no-source-hunt",
      ],
    });
  });
});

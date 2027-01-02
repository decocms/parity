import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { countOnHub, hubLimits, setMachineRules } from "../../src/hub/machines.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { capacityView, milestonesReport } from "../../src/hub/milestones.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const comp = (name: string, status: string, verdict?: string) => ({
  name,
  role: "x",
  scope: "page",
  origin: "live-only",
  status,
  file: null,
  selector: `.${name}`,
  reference: null,
  verified: verdict ? { verdict, page: "/" } : null,
});
const PLAN = {
  url: "https://shop.example",
  timestamp: "2026-01-01T00:00:00.000Z",
  source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [
    { path: "/", kind: "home", status: "pending", components: ["Hero", "Shelf"] },
    { path: "/p", kind: "pdp", status: "pending", components: ["Buy"] },
    { path: "/blog", kind: "other", status: "pending", components: ["Post"] },
  ],
  components: [comp("Hero", "done", "pass"), comp("Shelf", "pending"), comp("Buy", "partial", "fail"), comp("Post", "pending")],
};
const T0 = Date.parse("2026-02-01T10:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function events(runs: number) {
  const out: unknown[] = [{ ts: at(0), type: "phase-change", phase: "fix", round: 1 }];
  for (let i = 0; i < runs; i++) {
    const agent = i % 2 ? "fixer" : "porter";
    out.push({ ts: at(1 + i * 12), type: "agent-start", agent, id: `a${i}`, round: 1 });
    out.push({ ts: at(11 + i * 12), type: "agent-stop", agent, id: `a${i}`, ok: true });
  }
  out.push({ ts: at(1 + runs * 12), type: "score", score: 80, round: 1 });
  return `${out.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

const roomy: CapacityInputs = { cores: 16, load1: 1, availableGB: 40, swapUsedGB: 0, swapTotalGB: 0, freeDiskGB: 500 };

describe("milestonesReport", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("milestones-");
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(PLAN));
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ phase: "fix", activeMilestone: "purchase", queue: [{ id: "c1", title: "cart total", status: "todo", page: "/p" }, { id: "c2", title: "blog", status: "todo", page: "/blog" }] }));
  });
  afterEach(() => tmp.cleanup());
  const report = (runs: number) => {
    writeFileSync(join(tmp.path, "events.jsonl"), events(runs));
    return milestonesReport(tmp.path, { capacity: decideCapacity(roomy) });
  };

  it("divides the work by the agents that run too, and a full computer's limit is not what is left of it", () => {
    setMachineRules(JSON.stringify({ hub: { mode: "dedicated", max: 4 } }));
    for (let i = 0; i < 4; i++) countOnHub(tmp.path, 1);
    try {
      writeFileSync(join(tmp.path, "events.jsonl"), events(12));
      const full = { ...decideCapacity(roomy), slots: 0, admit: false };
      const m = milestonesReport(tmp.path, { capacity: full }).milestones[0];
      expect(m?.estimate).toMatchObject({ status: "range", slots: 4 });
      // One that ended frees a slot: still four at once, never five.
      const one = milestonesReport(tmp.path, { capacity: { ...full, slots: 1 } }).milestones[0];
      expect(one?.estimate).toMatchObject({ slots: 4 });
      expect(capacityView().limits.max).toBe(4);
      expect(capacityView(tmp.path).limits.max).toBe(4);
      // Another migration gets what is left.
      expect(hubLimits(join(tmp.path, "other")).max).toBe(1);
    } finally {
      for (let i = 0; i < 4; i++) countOnHub(tmp.path, -1);
      setMachineRules(undefined);
    }
  });

  it("resolves the default milestone with progress, readiness, missing kinds and active badge", () => {
    const r = report(0);
    expect(r.milestones.length).toBeGreaterThan(0); // floor
    const m = r.milestones[0]!;
    expect(m).toMatchObject({ id: "purchase", pages: ["/", "/p"], missing: ["plp", "cart", "checkout"], openCards: 1 });
    expect(r.active).toBe("purchase");
    expect(m.measure?.components.inUse).toBe(3); // the blog's component is not in the milestone
    expect(m.readiness.total).toBeGreaterThan(0);
    expect(m.readiness.pass + m.readiness.fail + m.readiness.unknown).toBe(m.readiness.total);
    expect(r.capacity.slots).toBeGreaterThan(0);
  });

  it("estimates nothing without timed runs, and a range with them", () => {
    expect(report(3).milestones[0]!.estimate.status).toBe("none");
    const e = report(12).milestones[0]!.estimate;
    if (e.status !== "range") throw new Error(`expected a range, got ${JSON.stringify(e)}`);
    expect(e.lowMs).toBeLessThanOrEqual(e.highMs);
    expect(e.timedRuns).toBe(12);
  });

  it("answers without a plan: everything missing, no estimate", () => {
    const empty = makeTmpDir("milestones-empty-");
    try {
      const r = milestonesReport(empty.path, { capacity: decideCapacity(roomy) });
      expect(r.hasPlan).toBe(false);
      expect(r.milestones[0]!.missing.length).toBeGreaterThan(0);
      expect(r.milestones[0]!.estimate.status).toBe("none");
    } finally {
      empty.cleanup();
    }
  });

  it("is served by the MCP tool and the hub routes with the same shape", async () => {
    writeFileSync(join(tmp.path, "events.jsonl"), events(12));
    const tools = hubTools({ planDir: tmp.path, output: join(tmp.path, "out") }, "mcp");
    for (const n of ["MILESTONES", "CAPACITY"]) expect(tools.map((t) => t.name)).toContain(n);
    const viaTool = JSON.parse(((await tools.find((t) => t.name === "MILESTONES")!.handler({})).content[0] as { text: string }).text);
    const h = await startHub({ dir: tmp.path, port: 0, token: "t", uiDir: "" });
    try {
      const get = async (p: string) => (await fetch(`${h.url}${p}`, { headers: { authorization: "Bearer t" } })).json();
      const viaHttp = await get("/api/milestones");
      expect(Object.keys(viaHttp).sort()).toEqual(Object.keys(viaTool).sort());
      expect(viaHttp.milestones[0].id).toBe("purchase");
      const cap = await get("/api/capacity");
      // Additive: the original four stay, the machine chips read `inputs` / `terms` / `params`, the sum `others`.
      expect(Object.keys(cap).sort()).toEqual(["advice", "inputs", "limitedBy", "limits", "others", "params", "running", "slots", "terms", "unknown"]);
      expect(Object.keys(cap.inputs).sort()).toHaveLength(7);
      // What the computers run, and the joined ones, are the hub's own process's: a tool call may be another one.
      expect({ ...cap, running: undefined, others: undefined }).toEqual(JSON.parse(((await tools.find((t) => t.name === "CAPACITY")!.handler({})).content[0] as { text: string }).text));
    } finally {
      await h.close();
    }
  });

  it("carries the measurement the machine chips judge by, and reuses one reading for a few seconds", () => {
    const v = capacityView(tmp.path);
    // Floor: seven inputs, four terms, or the chips have nothing to judge.
    expect(Object.keys(v.inputs)).toHaveLength(7);
    expect(Object.keys(v.terms)).toHaveLength(4);
    expect(v.params.reserveGB).toBeGreaterThan(0);
    expect(capacityView(tmp.path)).toBe(v); // `measure()` shells out and every open screen polls
  });

  it("caps capacity at the state's budget.maxParallel", () => {
    mkdirSync(join(tmp.path, "x"), { recursive: true });
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ budget: { maxParallel: 1 } }));
    expect(capacityView(tmp.path).slots).toBeLessThanOrEqual(1);
  });
});

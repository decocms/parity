import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { SCENARIOS } from "../../src/engine/scenarios.ts";
import { defaultOutput, readEvents } from "../../src/hub/data.ts";
import {
  type MeasureAsk,
  askedScenarios,
  candidateCommit,
  measureArgs,
  measureNow,
  measureRefusal,
  measureView,
  pagesOf,
  readingRun,
  readingsDir,
  scenarioArgs,
  scenarioPages,
} from "../../src/hub/measure-now.ts";
import { planStep } from "../../src/hub/page-loop-steps.ts";
import { loadRouterInput } from "../../src/hub/router-input.ts";
import { route } from "../../src/hub/router.ts";
import { pageScoresOfRecord } from "../../src/migrate/page-score.ts";
import { loadPlan } from "../../src/migrate/plan.ts";
import { scoreOfRecord } from "../../src/migrate/score.ts";
import { startHub } from "../../src/server/hub.ts";
import { discoverRuns } from "../../src/storage/fs.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED } from "../helpers/page-groups.ts";

const T0 = Date.parse("2026-02-01T10:00:00Z");
const iso = (n: number) => new Date(T0 + n * 60_000).toISOString();
const roomy: CapacityInputs = {
  cores: 16,
  load1: 1,
  availableGB: 40,
  swapUsedGB: 0,
  swapTotalGB: 0,
  freeDiskGB: 500,
};
const full: CapacityInputs = { ...roomy, load1: 64, availableGB: 0.5 };

const PLAN = {
  url: "https://shop.example.com",
  timestamp: "2026-01-01T00:00:00.000Z",
  source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [
    { path: "/", kind: "home", status: "code", components: [] },
    { path: "/p", kind: "pdp", status: "code", components: [] },
  ],
  components: [],
};
const STATE = {
  phase: "fix",
  round: 1,
  autonomy: { mode: "autonomous", confirmedAt: iso(0), decisions: "delegated" },
  budget: { fixRounds: 4, maxParallel: 2 },
  parity: { target: 97, preview: "https://cand.example.com" },
  source: { prodUrl: "https://shop.example.com" },
  milestones: [{ id: "m1", name: "Home e PDP", pages: ["/", "/p"] }],
  activeMilestone: "m1",
};

/** What `parity run` leaves: a report that compared `/` on both sides. */
const report = (ts: string, status: string, score: number, issues = 0) => ({
  timestamp: ts,
  prodUrl: "https://shop.example.com",
  candUrl: "https://cand.example.com",
  viewports: ["mobile"],
  flowCaptures: ["prod", "cand"].map((side) => ({
    side,
    viewport: "mobile",
    pages: [{ url: `https://${side}.example.com/`, status: 200 }],
  })),
  issues: Array.from({ length: issues }, (_, i) => ({
    id: `x:${i}`,
    severity: "low",
    summary: "x",
    page: "/",
  })),
  verdict: { status, score },
  checks: JUDGED,
});

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
};
beforeEach(() => {
  tmp = makeTmpDir("measure-now-");
  dir = join(tmp.path, ".parity");
  mkdirSync(dir, { recursive: true });
  put("migration-plan.json", PLAN);
  put("migration.json", STATE);
});
afterEach(() => tmp.cleanup());

/** A fake `parity`: writes `body` as the report of a new run under the `--output` it was given, and prints its id. */
const fake =
  (body: unknown, exit = 0, seen: string[][] = []) =>
  async (args: string[]) => {
    seen.push(args);
    const out = args[args.indexOf("--output") + 1] as string;
    if (body === null) return { exit, out: "", err: "" };
    mkdirSync(join(out, "runs", "run-new"), { recursive: true });
    writeFileSync(join(out, "runs", "run-new", "report.json"), JSON.stringify(body));
    // What `run --json -` and `cache probe --json` print: the id of the run they left.
    return { exit, out: `${JSON.stringify({ type: "metadata", runId: "run-new" })}\n`, err: "" };
  };
const ask = (o: Partial<MeasureAsk> = {}): MeasureAsk => ({
  id: "m-1",
  kind: "parity",
  scope: "page",
  pages: ["/"],
  by: "ana@example.com",
  ...o,
});

describe("measure now: the command", () => {
  it("is the page loop's measurement, into the readings folder, with the candidate from the record", () => {
    const args = measureArgs(dir, "parity", ["/"]);
    const loop = planStep(
      {
        do: "run",
        step: "measure",
        page: "/",
        round: 1,
        cards: [],
        refs: [],
        isolation: "",
        attempt: 0,
        reason: "",
        facts: {},
        deferred: [],
      },
      {
        dir,
        state: STATE,
        plan: loadPlan(dir)!,
        page: "/",
        cards: [],
        rows: [],
        events: [],
        branch: null,
      },
    );
    expect("parity" in loop && loop.parity[0]).toBeTruthy();
    expect(args).toEqual([
      ...(loop as { parity: string[][] }).parity[0]!,
      "--output",
      readingsDir(dir),
      "--json",
      "-",
    ]);
    expect(args).toEqual(
      expect.arrayContaining([
        "--cand",
        "https://cand.example.com",
        "--prod",
        "https://shop.example.com",
        "--llm",
        "none",
      ]),
    );
  });

  it("measures the milestone's pages in one run, against the recording when it holds them all", () => {
    expect(pagesOf(dir, "milestone")).toEqual(["/", "/p"]);
    put("golden/context.json", {});
    put("migration.json", { ...STATE, golden: { pages: ["/", "/p"] } });
    const args = measureArgs(dir, "parity", ["/", "/p"]) as string[];
    expect(args[args.indexOf("--pages") + 1]).toBe("/,/p");
    expect(args[args.indexOf("--golden") + 1]).toBe(join(dir, "golden"));
    expect(args).not.toContain("--prod");
    // A page the recording does not hold: production, live.
    put("migration.json", { ...STATE, golden: { pages: ["/"] } });
    expect(measureArgs(dir, "parity", ["/", "/p"])).toContain("--prod");
  });

  it("probes the cache of the recorded candidate, over the same pages", () => {
    expect(measureArgs(dir, "cache", ["/", "/p"])).toEqual([
      "cache",
      "probe",
      "--url",
      "https://cand.example.com",
      "--urls",
      "/,/p",
      "--output",
      readingsDir(dir),
      "--json",
    ]);
    put("migration.json", { ...STATE, parity: {} });
    expect(measureArgs(dir, "cache", ["/"])).toMatchObject({
      refused: expect.stringContaining("candidata"),
    });
    expect(measureArgs(dir, "parity", ["/"])).toMatchObject({
      refused: expect.stringContaining("candidate"),
    });
  });

  it("refuses a page the plan does not have, and a milestone when none is current", () => {
    expect(pagesOf(dir, "page", "/nope")).toMatch(/não tem a página/);
    put("migration.json", { ...STATE, activeMilestone: undefined });
    expect(pagesOf(dir, "milestone")).toMatch(/não há marco atual/);
  });
});

describe("measure now: it does not race the run", () => {
  it("is refused on a page whose loop holds the lease, or on a machine with no room, and says why", () => {
    const now = Date.now();
    put("migration-plan.json", {
      ...PLAN,
      pages: [
        {
          ...PLAN.pages[0],
          claim: { token: "t", by: "hub-loop", heartbeatAt: new Date(now).toISOString() },
        },
        PLAN.pages[1],
      ],
    });
    expect(measureRefusal(dir, ["/", "/p"], now, decideCapacity(roomy))).toMatch(
      /loop da página está em \/ \(hub-loop\)/,
    );
    expect(measureRefusal(dir, ["/p"], now, decideCapacity(roomy))).toBeNull();
    expect(measureRefusal(dir, ["/p"], now, decideCapacity(full))).toMatch(/não tem folga/);
  });

  it("false positive: a lease that ran out holds nothing", () => {
    put("migration-plan.json", {
      ...PLAN,
      pages: [
        { ...PLAN.pages[0], claim: { token: "t", by: "dead", heartbeatAt: iso(0) } },
        PLAN.pages[1],
      ],
    });
    expect(measureRefusal(dir, ["/"], Date.now(), decideCapacity(roomy))).toBeNull();
  });
});

describe("measure now: the reading", () => {
  it("records the score and the findings with who asked, and links the run", async () => {
    const r = await measureNow(
      dir,
      ask(),
      measureArgs(dir, "parity", ["/"]) as string[],
      fake(report(iso(9), "fail", 81, 3)),
      new AbortController().signal,
    );
    expect(r).toMatchObject({
      outcome: "measured",
      score: 81,
      findings: 3,
      runId: "run-new",
      by: "ana@example.com",
    });
    const types = readEvents(dir).map((e) => e.type);
    expect(types).toEqual(["measure-now-start", "measure-now-end"]);
    expect(readEvents(dir)[0]).toMatchObject({
      by: "ana@example.com",
      kind: "parity",
      pages: ["/"],
    });
    expect(readingRun(dir, "m-1")).toBe(join(readingsDir(dir), "runs", "run-new"));
    expect(measureView(dir, undefined)).toEqual([
      expect.objectContaining({
        id: "m-1",
        outcome: "measured",
        score: 81,
        endedAt: expect.any(String),
      }),
    ]);
  });

  it("a run that could not judge is inconclusive, with no score; no report is a failure", async () => {
    const r = await measureNow(
      dir,
      ask(),
      ["run"].concat(["--output", readingsDir(dir)]),
      fake(report(iso(9), "inconclusive", 0)),
      new AbortController().signal,
    );
    expect(r.outcome).toBe("inconclusive");
    expect(r.score).toBeUndefined();
    const none = await measureNow(
      dir,
      ask({ id: "m-2" }),
      ["run", "--output", readingsDir(dir)],
      fake(null, 1),
      new AbortController().signal,
    );
    expect(none).toMatchObject({ outcome: "failed", reason: expect.stringContaining("no report") });
    expect(none.runId).toBeUndefined();
    // A torn report it did leave is named: the Cenários screen lists it as the latest word, not the pass before.
    const torn = await measureNow(
      dir,
      ask({ id: "m-3", kind: "scenarios" }),
      ["run", "--output", readingsDir(dir)],
      async () => {
        put("readings/runs/run-torn/report.json", '{"scenarioRun": {');
        return {
          exit: 1,
          out: `${JSON.stringify({ type: "metadata", runId: "run-torn" })}\n`,
          err: "",
        };
      },
      new AbortController().signal,
    );
    expect(torn).toMatchObject({ outcome: "failed", runId: "run-torn" });
  });

  it("a cache probe cut short is inconclusive, and its score is never shown as one", async () => {
    const args = measureArgs(dir, "cache", ["/"]) as string[];
    const cut = await measureNow(
      dir,
      ask({ kind: "cache" }),
      args,
      fake(report(iso(9), "pass", 100), 3),
      new AbortController().signal,
    );
    expect(cut).toMatchObject({ outcome: "inconclusive" });
    tmp.cleanup();
    mkdirSync(dir, { recursive: true });
    put("migration-plan.json", PLAN);
    put("migration.json", STATE);
    const ok = await measureNow(
      dir,
      ask({ kind: "cache" }),
      args,
      fake(report(iso(9), "pass", 100, 2), 1),
      new AbortController().signal,
    );
    expect(ok).toMatchObject({ outcome: "measured", findings: 2 });
    expect(ok.score).toBeUndefined();
  });

  it("reads the run its own command printed, never a folder another caller left meanwhile", async () => {
    // The go-live's scenario pass writes into the same readings: its folder appears while this one runs, with a
    // higher id and no report yet. "The first folder that was not there before" took it and recorded a failure.
    const intruder = join(readingsDir(dir), "runs", "zz-go-live-pass");
    const r = await measureNow(
      dir,
      ask(),
      measureArgs(dir, "parity", ["/"]) as string[],
      async (args) => {
        mkdirSync(intruder, { recursive: true });
        return fake(report(iso(9), "fail", 81, 3))(args);
      },
      new AbortController().signal,
    );
    expect(r).toMatchObject({ outcome: "measured", runId: "run-new", score: 81 });
    // And a command that printed no id left no run of its own, whatever folder is new.
    const none = await measureNow(
      dir,
      ask({ id: "m-2" }),
      measureArgs(dir, "parity", ["/"]) as string[],
      async () => {
        put("readings/runs/zz-other/report.json", report(iso(9), "pass", 100));
        return { exit: 0, out: "", err: "" };
      },
      new AbortController().signal,
    );
    expect(none).toMatchObject({ outcome: "failed", reason: expect.stringContaining("no report") });
  });

  it("stopped, it says stopped; a start the hub never ended is not left running", async () => {
    const stop = new AbortController();
    const r = await measureNow(
      dir,
      ask(),
      ["run", "--output", readingsDir(dir)],
      async () => {
        stop.abort();
        return { exit: null, out: "", err: "killed" };
      },
      stop.signal,
    );
    expect(r.outcome).toBe("stopped");
    put(
      "events.jsonl",
      `${JSON.stringify({ ts: iso(1), type: "measure-now-start", id: "m-9", kind: "parity", pages: ["/"], by: "admin" })}\n`,
    );
    expect(measureView(dir, "m-9")[0]).toMatchObject({ id: "m-9", running: true });
    expect(measureView(dir, undefined)[0]).toMatchObject({ id: "m-9", outcome: "stopped" });
  });
});

describe("measure now: the router does not take it for the round's run", () => {
  it("leaves the page's reading, the closing-run search and the score of record where they were", async () => {
    put(
      "events.jsonl",
      `${JSON.stringify({ ts: iso(1), type: "findings-filed", source: "triage", round: 1, created: 0 })}\n`,
    );
    put("runs/r-1/report.json", report(iso(5), "pass", 100));
    const output = defaultOutput(dir);
    const load = () =>
      loadRouterInput(dir, "/", {
        now: T0 + 60 * 60_000,
        worker: "hub",
        output,
        capacity: decideCapacity(roomy),
      });
    const before = load();
    expect(before.results.reading).toMatchObject({ score: 100, runId: "r-1" });
    const runsBefore = discoverRuns(dir, output).map((r) => r.id);
    expect(runsBefore).toEqual(["r-1"]);
    const scoreBefore = scoreOfRecord(dir, output);

    // Newer and lower than the loop's own: taken for the page's reading, it would send the page back to triage.
    const r = await measureNow(
      dir,
      ask(),
      measureArgs(dir, "parity", ["/"]) as string[],
      fake(report(iso(30), "fail", 40, 5)),
      new AbortController().signal,
    );
    expect(r).toMatchObject({ outcome: "measured", score: 40 });

    const after = load();
    expect(after.results.reading).toEqual(before.results.reading);
    expect(route(after.state, after.results)).toMatchObject({ do: "stop", why: "target" });
    // round-verify takes "the newest run that was not there before" from this list as the closing run.
    expect(discoverRuns(dir, output).map((x) => x.id)).toEqual(runsBefore);
    expect(scoreOfRecord(dir, output)).toEqual(scoreBefore);
    expect(pageScoresOfRecord(dir, output, ["/"]).get("/")).toMatchObject({
      runId: "r-1",
      score: 100,
    });
    // Nothing the router counts was written: no step, no source-run, no round-summary.
    expect(readEvents(dir).map((e) => e.type)).toEqual([
      "findings-filed",
      "measure-now-start",
      "measure-now-end",
    ]);
  });
});

describe("measure now: the hub's gate", () => {
  it("reads for anyone; asks and stops with the admin token only; the candidate in the body is ignored", async () => {
    const h = await startHub({
      port: 0,
      token: "hub-token",
      uiDir: "",
      adminToken: "admin-token",
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    const call = (method: string, body?: unknown, admin?: string, p = "/api/measure-now") =>
      fetch(`${h.url}${p}`, {
        method,
        headers: {
          authorization: "Bearer hub-token",
          "content-type": "application/json",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    try {
      expect(await (await call("GET")).json()).toEqual({ asks: [], canAsk: true });
      expect((await call("POST", { kind: "parity", scope: "page", page: "/" })).status).toBe(403);
      expect((await call("POST", { kind: "x", scope: "page" }, "admin-token")).status).toBe(400);
      expect((await call("POST", {}, "admin-token", "/api/measure-now/stop")).status).toBe(409);
      // A page its loop holds: refused before anything runs, with the reason.
      put("migration-plan.json", {
        ...PLAN,
        pages: [
          {
            ...PLAN.pages[0],
            claim: { token: "t", by: "hub-loop", heartbeatAt: new Date().toISOString() },
          },
          PLAN.pages[1],
        ],
      });
      const held = await call(
        "POST",
        { kind: "cache", scope: "page", page: "/", cand: "https://evil.example.net" },
        "admin-token",
      );
      expect(held.status).toBe(409);
      expect((await held.json()).error).toMatch(/hub-loop/);
      expect(readEvents(dir)).toHaveLength(0);
      // A report is served only from a recorded reading, never from a path the request names.
      expect(
        (await call("GET", undefined, undefined, "/api/measure-now/report/m-1/report.html")).status,
      ).toBe(404);
      expect(
        (
          await call(
            "GET",
            undefined,
            undefined,
            "/api/measure-now/report/m-1/..%2F..%2Fmigration.json",
          )
        ).status,
      ).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("serves a recorded reading's report sandboxed, and nothing outside its run", async () => {
    await measureNow(
      dir,
      ask(),
      measureArgs(dir, "parity", ["/"]) as string[],
      fake(report(iso(9), "pass", 99)),
      new AbortController().signal,
    );
    const run = readingRun(dir, "m-1") as string;
    writeFileSync(join(run, "a.png"), "shot");
    writeFileSync(join(dir, "secret.png"), "secret");
    const outside = '<img src="../../../secret.png">';
    writeFileSync(join(run, "report.html"), `<img class="x" src="a.png">${outside}`);
    const h = await startHub({
      port: 0,
      token: "hub-token",
      uiDir: "",
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    const get = (p: string) =>
      fetch(`${h.url}/api/measure-now/report/m-1/${p}`, {
        headers: { authorization: "Bearer hub-token" },
      });
    try {
      const r = await get("report.html");
      expect(r.status).toBe(200);
      const csp = r.headers.get("content-security-policy");
      expect(csp).toMatch(/^sandbox allow-scripts .*default-src 'none'/);
      expect(csp).not.toMatch(/allow-same-origin/);
      // Sandboxed, the page cannot send the hub's cookie: its own images go inside it, and no other file does.
      const shot = Buffer.from("shot").toString("base64");
      expect(await r.text()).toBe(`<img class="x" src="data:image/png;base64,${shot}">${outside}`);
      expect((await get("..%2F..%2F..%2Fmigration.json")).status).toBe(404);
    } finally {
      await h.close();
    }
  });
});

describe("measure now: scenarios", () => {
  it("is a scenario pass on live production, both URLs from the record, at most five pages", () => {
    put("golden/context.json", {});
    put("migration.json", { ...STATE, golden: { pages: ["/", "/p"] } });
    const args = measureArgs(
      dir,
      "scenarios",
      ["/", "/p"],
      ["inapp-instagram", "slow-3g"],
    ) as string[];
    const at = (f: string) => args[args.indexOf(f) + 1];
    expect(args.slice(0, 1)).toEqual(["run"]);
    expect(at("--only")).toBe("scenarios");
    expect(at("--scenario")).toBe("inapp-instagram,slow-3g");
    expect(at("--pages")).toBe("/,/p");
    // A golden run skips the scenario pass: production is loaded live even when the recording holds the pages.
    expect(args).not.toContain("--golden");
    expect(at("--prod")).toBe("https://shop.example.com");
    expect(at("--cand")).toBe("https://cand.example.com");
    expect(at("--output")).toBe(readingsDir(dir));
    expect(at("--llm")).toBe("none");
    const seven = ["/a", "/b", "/c", "/d", "/e", "/f", "/g"];
    const cut = scenarioArgs(STATE, undefined, seven, ["slow-3g"], "/o") as string[];
    expect(cut[cut.indexOf("--pages") + 1]?.split(",")).toHaveLength(5);
    expect(scenarioArgs(STATE, undefined, ["/"], [], "/o")).toMatchObject({
      refused: expect.any(String),
    });
    expect(
      scenarioArgs({ ...STATE, parity: {} }, undefined, ["/"], ["slow-3g"], "/o"),
    ).toMatchObject({
      refused: expect.stringContaining("candidata"),
    });
  });

  it("takes its five pages across page kinds, in plan order within, and says the rest", () => {
    const page = (path: string, kind: string) => ({ path, kind, status: "code", components: [] });
    put("migration-plan.json", {
      ...PLAN,
      pages: [
        ...[page("/a", "plp"), page("/b", "plp"), page("/c", "plp"), page("/d", "plp")],
        ...[page("/e", "plp"), page("/", "home"), page("/p", "pdp")],
      ],
    });
    const all = ["/a", "/b", "/c", "/d", "/e", "/", "/p"];
    expect(scenarioPages(dir, all)).toEqual({
      pages: ["/a", "/b", "/c", "/", "/p"],
      left: ["/d", "/e"],
    });
    // A page the plan has no kind for is a kind of its own, never dropped.
    expect(scenarioPages(dir, ["/a", "/zz"], 1)).toEqual({ pages: ["/a"], left: ["/zz"] });
    // False positive: five or fewer are all taken, and nothing is said left out.
    expect(scenarioPages(dir, ["/a", "/b", "/"])).toEqual({ pages: ["/a", "/b", "/"], left: [] });
  });

  it("checks ids against the registry: none is every automated one; unknown and device-only are refused", () => {
    const all = askedScenarios(undefined) as string[];
    expect(all.length).toBeGreaterThan(5);
    // Every automated one some check judges: `keyboard` and `a11y-tree` have none yet, and a cell that only
    // opened would read "igual". Asked by name, they run, and read as not judged.
    expect(all).toEqual(
      SCENARIOS.filter((s) => !s.manualOnly && !["keyboard", "a11y-tree"].includes(s.id)).map(
        (s) => s.id,
      ),
    );
    expect(askedScenarios([])).toEqual(all);
    expect(askedScenarios(["inapp-whatsapp"])).toEqual(["inapp-whatsapp"]);
    expect(askedScenarios(["keyboard"])).toEqual(["keyboard"]);
    expect(askedScenarios(["nope"])).toMatchObject({
      refused: expect.stringContaining("unknown scenario"),
    });
    expect(askedScenarios(["voiceover"])).toMatchObject({
      refused: expect.stringContaining("real device"),
    });
    expect(askedScenarios(["inapp-instagram-app"])).toMatchObject({
      refused: expect.stringContaining("real device"),
    });
    expect(askedScenarios("slow-3g")).toMatchObject({ refused: expect.any(String) });
  });

  it("reads the captures, not the verdict: a lone scenario is measured; none readable is inconclusive", async () => {
    const pass = (captures: object[]) => ({
      ...report(iso(9), "inconclusive", 0),
      scenarioRun: { requested: ["slow-3g"], captures },
    });
    const args = measureArgs(dir, "scenarios", ["/"], ["slow-3g"]) as string[];
    const cap = (side: string, o = {}) => ({
      scenario: "slow-3g",
      key: "/::mobile::slow-3g",
      side,
      status: 200,
      ...o,
    });
    const ok = await measureNow(
      dir,
      ask({ kind: "scenarios" }),
      args,
      fake(pass([cap("prod"), cap("cand")])),
      new AbortController().signal,
    );
    expect(ok).toMatchObject({ outcome: "measured", runId: "run-new" });
    expect(ok.score).toBeUndefined();
    tmp.cleanup();
    mkdirSync(dir, { recursive: true });
    put("migration-plan.json", PLAN);
    put("migration.json", STATE);
    const torn = await measureNow(
      dir,
      ask({ kind: "scenarios", id: "m-2" }),
      args,
      fake(pass([cap("prod", { status: 0, error: "Timeout" })])),
      new AbortController().signal,
    );
    expect(torn).toMatchObject({ outcome: "inconclusive", reason: "no capture was readable" });
    // Asked by name, a scenario no check judges opened on both sides and proved only that.
    const kb = (side: string) => cap(side, { scenario: "keyboard", key: "/::mobile::keyboard" });
    const opened = await measureNow(
      dir,
      ask({ kind: "scenarios", id: "m-3" }),
      measureArgs(dir, "scenarios", ["/"], ["keyboard"]) as string[],
      fake({
        ...pass([kb("prod"), kb("cand")]),
        scenarioRun: { requested: ["keyboard"], captures: [kb("prod"), kb("cand")] },
      }),
      new AbortController().signal,
    );
    expect(opened).toMatchObject({
      outcome: "inconclusive",
      reason: expect.stringContaining("only the page load was checked"),
    });
  });

  it("knows the candidate's commit only from a preview the hub started on that address", () => {
    expect(candidateCommit(dir)).toBeUndefined();
    put("previews.json", {
      previews: [
        {
          key: "branch:x",
          kind: "branch",
          sha: "abc1234def",
          port: 1,
          url: "https://other.example.com",
          cwd: "/",
          log: "",
          at: iso(0),
        },
        {
          key: "branch:y",
          kind: "branch",
          sha: "0123456789",
          port: 2,
          url: "https://cand.example.com/",
          cwd: "/",
          log: "",
          at: iso(0),
        },
      ],
    });
    expect(candidateCommit(dir)).toBe("0123456789");
    // The preview a pane shows, by its address: another origin is another commit, an unknown one is none.
    expect(candidateCommit(dir, "https://other.example.com/p/x")).toBe("abc1234def");
    expect(candidateCommit(dir, "https://nobody.example.com/")).toBeUndefined();
  });

  it("the hub's gate: admin only, ids from the registry, a held page refused, the URLs never from the body", async () => {
    const h = await startHub({
      port: 0,
      token: "hub-token",
      uiDir: "",
      adminToken: "admin-token",
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    const post = (body: unknown, admin?: string) =>
      fetch(`${h.url}/api/measure-now`, {
        method: "POST",
        headers: {
          authorization: "Bearer hub-token",
          "content-type": "application/json",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
        body: JSON.stringify(body),
      });
    try {
      expect((await post({ kind: "scenarios", scope: "milestone" })).status).toBe(403);
      const unknown = await post(
        { kind: "scenarios", scope: "milestone", scenarios: ["nope"] },
        "admin-token",
      );
      expect(unknown.status).toBe(400);
      expect((await unknown.json()).error).toMatch(/unknown scenario/);
      const device = await post(
        { kind: "scenarios", scope: "milestone", scenarios: ["voiceover"] },
        "admin-token",
      );
      expect(device.status).toBe(400);
      expect((await device.json()).error).toMatch(/real device/);
      // Valid ids (or none: every automated one) reach the lease check, and a page its loop holds is refused.
      put("migration-plan.json", {
        ...PLAN,
        pages: [
          {
            ...PLAN.pages[0],
            claim: { token: "t", by: "hub-loop", heartbeatAt: new Date().toISOString() },
          },
          PLAN.pages[1],
        ],
      });
      for (const scenarios of [undefined, ["inapp-instagram"]]) {
        const held = await post(
          {
            kind: "scenarios",
            scope: "milestone",
            scenarios,
            prod: "https://evil.example.net",
            cand: "https://evil.example.net",
          },
          "admin-token",
        );
        expect(held.status).toBe(409);
        expect((await held.json()).error).toMatch(/hub-loop/);
      }
      expect(readEvents(dir)).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ALL_CHECKS_BY_NAME, runAllChecks } from "../../src/checks/index.ts";
import * as e2e from "../../src/commands/e2e.ts";
import { offRequests, withoutOffFlows } from "../../src/commands/run.ts";
import { sweepCommand } from "../../src/commands/sweep.ts";
import { planGoldenRun } from "../../src/engine/golden.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import { milestonesReport } from "../../src/hub/milestones.ts";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import { replayRecording } from "../../src/replay/replay.ts";
import { renderAuditHtmlReport } from "../../src/report/audit-render.ts";
import { renderHtmlReport } from "../../src/report/render.ts";
import { BASELINE, CAPABILITIES, type CapabilitiesOff, capabilitiesOff, excludedLines } from "../../src/scope/capabilities.ts";
import { loadCheckContext, saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import type { CheckResult, FlowCapture, Side } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeRun } from "../helpers/make-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const dirWith = (files: Record<string, unknown> = {}, dir = makeTmpDir().path) => {
  mkdirSync(dir, { recursive: true });
  for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  return dir;
};
const CONTENT = { "migration.json": { siteProfile: "content" } };
const PERF_OFF = { "capabilities.json": { enabled: { perf: false }, reasons: { perf: "measured elsewhere" } } };

/** A journey that breaks on cand: what files commerce findings on a site that has a store. */
const journey = (side: Side): FlowCapture => ({
  flow: "purchase-journey",
  side,
  viewport: "mobile",
  pages: [makePageCapture({ side, url: `https://${side}.example.com/`, finalUrl: `https://${side}.example.com/` })],
  totalDurationMs: 1,
  steps: ["home", "add-to-cart", "go-checkout"].map((name, step) => ({
    step,
    name,
    side,
    viewport: "mobile" as const,
    status: side === "cand" && step > 0 ? ("failed" as const) : ("ok" as const),
    durationMs: 1,
    screenshotPath: "",
  })),
});
const context = (off?: CapabilitiesOff) => {
  const [prod, cand] = [journey("prod"), journey("cand")];
  return {
    ...makeContext({ prodFlows: [prod], candFlows: [cand], prodPages: prod.pages, candPages: cand.pages, outDir: makeTmpDir().path }),
    ...(off ? { capabilitiesOff: off } : {}),
  };
};
const COMMERCE = [...CAPABILITIES["purchase-journey"].checks, ...CAPABILITIES.catalog.checks, ...CAPABILITIES.login.checks];
const ALL_OFF = Object.fromEntries(Object.keys(CAPABILITIES).map((id) => [id, { reason: "r", source: "file" as const }])) as CapabilitiesOff;
const pick = (...names: string[]) => new Set(names);
const strip = (rs: CheckResult[]) => rs.map(({ durationMs: _d, syncMs: _s, ...r }) => r);

describe("what is in force", () => {
  it("no folder, no record, or a store: nothing is off", () => {
    expect(capabilitiesOff(join(makeTmpDir().path, "absent"))).toEqual({});
    expect(capabilitiesOff(dirWith())).toEqual({});
    // No file and no recorded profile: the intake alone does not change a run.
    expect(capabilitiesOff(dirWith({ "intake.json": { accounts: { loginTest: "none" } } }))).toEqual({});
    expect(capabilitiesOff(dirWith({ "migration.json": { siteProfile: "commerce" } }))).toEqual({});
  });
  it("a content migration and a decision in the file, each with its source", () => {
    expect(capabilitiesOff(dirWith(CONTENT)).catalog).toEqual({ reason: "siteProfile: content", source: "default" });
    expect(capabilitiesOff(dirWith(PERF_OFF))).toEqual({ perf: { reason: "measured elsewhere", source: "file" } });
  });
  it("an invalid registry throws", () => {
    expect(() => capabilitiesOff(dirWith({ "capabilities.json": "{" }))).toThrow(/invalid/);
  });
});

describe("checks", () => {
  it("every owned check is excluded with its reason, every baseline check is not", async () => {
    const rs = await runAllChecks(context(ALL_OFF));
    const excluded = rs.filter((r) => r.excluded && !r.excluded.part);
    expect(excluded.length).toBeGreaterThanOrEqual(15);
    expect(rs).toHaveLength(Object.keys(ALL_CHECKS_BY_NAME).length);
    expect(rs.length - excluded.length).toBe(BASELINE.checks.length);
    for (const r of excluded) {
      expect(BASELINE.checks).not.toContain(r.name);
      expect(r).toMatchObject({ status: "skipped", issues: [], excluded: { reason: "r" } });
      expect(r.summary).toMatch(/^excluded: \S+ is off \(r\)$/);
    }
  }, 30_000);

  it("FALSE POSITIVE guard: a content site gets no commerce finding", async () => {
    const live = await runAllChecks(context(), undefined, new Set(COMMERCE));
    expect(live.flatMap((r) => r.issues).length).toBeGreaterThan(0); // the fixture does break a store
    const rs = await runAllChecks(context(capabilitiesOff(dirWith(CONTENT))), undefined, new Set(COMMERCE));
    expect(rs).toHaveLength(COMMERCE.length);
    expect(rs.flatMap((r) => r.issues)).toEqual([]);
    expect(rs.every((r) => r.excluded?.reason === "siteProfile: content")).toBe(true);
  }, 30_000);

  it("nothing off is the run as it was", async () => {
    const [a, b] = [context(), context()];
    b.outDir = a.outDir;
    const names = new Set([...COMMERCE, "html-structural-diff", "datalayer-diff"]);
    const before = strip(await runAllChecks(a, undefined, names));
    expect(strip(await runAllChecks({ ...b, capabilitiesOff: {} }, undefined, names))).toEqual(before);
    expect(before.some((r) => "excluded" in r)).toBe(false);
  }, 30_000);
});

describe("verdict and score", () => {
  const judged = (name: string, issues: CheckResult["issues"] = []): CheckResult => ({
    name, status: issues.length ? "fail" : "pass", severity: "high", durationMs: 1, summary: "", issues, compared: 1, unit: "page",
  });
  const excluded = async () => runAllChecks(context(ALL_OFF), undefined, pick("web-vitals-mobile", "login-flow"));
  const score = (rs: CheckResult[]) => {
    const { verdict, moduleVerdicts } = scoreChecks(rs, { expectedDivergences: [] }, { prodPages: [], candPages: [] });
    return { verdict, moduleVerdicts };
  };

  it("an excluded check moves neither: same reading as without it", async () => {
    const bad = judged("html-structural-diff", [{ id: "x", severity: "high", category: "functional", check: "html-structural-diff", summary: "s" }]);
    const base = [bad, judged("cache-coverage"), judged("http-status-parity")];
    const off = await excluded();
    expect(off).toHaveLength(2);
    expect(score([...base, ...off])).toEqual(score(base));
    expect(score([...base, ...off]).moduleVerdicts.map((m) => m.module)).not.toContain("vitals");
  });
  it("only excluded checks is inconclusive, never green", async () => {
    expect(score(await excluded()).verdict).toMatchObject({ status: "inconclusive", score: 0, checksRun: 0 });
  });
});

describe("reports", () => {
  it("HTML says excluded and why, with no green tile", async () => {
    const checks = await runAllChecks(context(ALL_OFF), undefined, pick("web-vitals-mobile", "purchase-journey-flow"));
    const html = renderHtmlReport(makeRun({ checks }), "/tmp/none");
    expect(html).toContain("Excluded, not judged: perf off (r): web-vitals-mobile");
    expect(html.match(/status-pill status-skipped">excluded</g)).toHaveLength(4); // table and detail, two checks
    expect(html).not.toContain("status-pill status-pass");
    expect(html).not.toContain('<div class="tile-label">Vitals</div>');
    expect(html).not.toContain('<div class="tile-label">Journey</div>');
  });
  it("the e2e HTML carries the same lines", () => {
    const result = { pages: [], allIssues: [], totals: { pages: 0, issues: 0, critical: 0, high: 0, medium: 0, low: 0 } };
    const html = renderAuditHtmlReport({ result, url: "https://example.com", generatedAt: "", durationMs: 1, excluded: ["login off (r): login-flow"] });
    expect(html).toContain("Excluded, not judged: login off (r): login-flow");
  });
  it("groups by capability and names a partial exclusion", () => {
    const e = { capability: "purchase-journey", reason: "r" };
    expect(excludedLines([{ name: "a", excluded: e }, { name: "b", excluded: { ...e, part: "events" } }, { name: "c" }])).toEqual([
      "purchase-journey off (r): a, b (events)",
    ]);
  });
});

describe("recordings", () => {
  it("a replay leaves out what the run left out", async () => {
    const dir = join(makeTmpDir().path, "rec");
    saveCheckContext(dir, context({ "purchase-journey": { reason: "r", source: "file" } }), {
      prodUrl: "https://prod.example.com",
      candUrl: "https://cand.example.com",
      checkNames: ["purchase-journey-flow", "http-status-parity"],
    });
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const r = await replayRecording(dir);
    expect(r.checks.find((c) => c.name === "purchase-journey-flow")?.excluded?.capability).toBe("purchase-journey");
    expect(r.issues.filter((i) => i.check === "purchase-journey-flow")).toEqual([]);

    // The golden never served that check, so a run that turned it back on is not covered.
    const plan = (off: CapabilitiesOff) =>
      planGoldenRun(loadCheckContext(dir), {
        viewports: ["mobile"], flows: [], explicitPages: null, visualPagesLimit: 0, vitalsPagesLimit: 0,
        checkNames: pick("purchase-journey-flow", "http-status-parity"), capabilitiesOff: off,
      }).errors.join();
    expect(plan({})).toContain("purchase-journey-flow");
    expect(plan({ "purchase-journey": { reason: "r", source: "file" } })).not.toContain("does not cover");
  });
});

describe("flags and flows", () => {
  const content = capabilitiesOff(dirWith(CONTENT));
  const perf = capabilitiesOff(dirWith(PERF_OFF));
  const catalogFile = { catalog: { reason: "r", source: "file" as const } };

  it.each([
    ["a flow the file turned off", catalogFile, { flows: ["plp", "homepage"] }, "flow plp"],
    ["a module made only of off checks", perf, { only: "vitals,seo" }, "--only vitals"],
    ["one off check", perf, { only: "check:web-vitals-mobile" }, "enable perf"],
    ["--profile commerce on a content migration", content, { profile: "commerce" }, "enable catalog"],
    ["nothing asked is left, even by default", content, { only: "check:login-flow" }, "enable login"],
  ])("refused: %s", (_, off, asked, says) => {
    expect(offRequests(off, asked).join("\n")).toContain(says);
  });
  it.each([
    ["nothing off", {}, { profile: "commerce", flows: ["plp"], only: "e2e,check:login-flow" }],
    ["the standard recipe on a content site is narrowed, not refused", content, { flows: ["purchase-journey", "plp", "pdp", "search"] }],
    ["a module that keeps baseline checks", content, { only: "e2e" }],
    ["flags that only narrow", perf, { profile: "content", only: "seo,check:login-flow", flows: ["homepage"] }],
  ])("allowed: %s", (_, off, asked) => {
    expect(offRequests(off, asked)).toEqual([]);
  });

  it("drops only the flows an off capability owns and always keeps pages for the baseline", () => {
    expect(withoutOffFlows(["purchase-journey"], content)).toEqual(["homepage"]);
    expect(withoutOffFlows(["purchase-journey"], { "purchase-journey": { reason: "r", source: "file" } })).toEqual(["homepage", "plp", "pdp"]);
    expect(withoutOffFlows(["search", "login"], content)).toEqual(["homepage", "search"]);
    const same = ["purchase-journey" as const];
    expect(withoutOffFlows(same, perf)).toBe(same);
  });
});

describe("the commands", () => {
  const cli = (files: Record<string, unknown>, ...args: string[]) => {
    const cwd = makeTmpDir().path;
    dirWith(files, join(cwd, ".parity"));
    return spawnSync("bun", [resolve(__dirname, "../../src/cli.ts"), ...args], { cwd, encoding: "utf8", timeout: 25_000 });
  };
  const pair = ["--prod", "http://127.0.0.1:1", "--cand", "http://127.0.0.1:1"];
  const url = ["--url", "http://127.0.0.1:1"];
  const broken = { "capabilities.json": { enabled: { checkout: false } } };
  const off = (id: string) => ({ "capabilities.json": { enabled: { [id]: false }, reasons: { [id]: "r" } } });

  it.each([
    ["run", broken, ["run", ...pair], "capabilities.json is invalid"],
    ["e2e", broken, ["e2e", ...url], "capabilities.json is invalid"],
    ["sweep", broken, ["sweep", ...url], "capabilities.json is invalid"],
    ["check", broken, ["check", "cache-coverage", ...pair], "capabilities.json is invalid"],
    ["readiness", broken, ["readiness"], "capabilities.json is invalid"],
    ["run, typing the default flow", off("purchase-journey"), ["run", ...pair, "--flows", "purchase-journey"], "enable purchase-journey"],
    ["e2e, naming an off flow", off("login"), ["e2e", ...url, "--flows", "homepage,login"], "enable login"],
    ["e2e, nothing left", CONTENT, ["e2e", ...url, "--flows", "purchase-journey"], "enable purchase-journey"],
    ["check by name", CONTENT, ["check", "plp-sorting", ...pair], "enable catalog"],
    ["sweep turned off", off("browser-sweep"), ["sweep", ...url], "enable browser-sweep"],
  ])("exit 2: %s", (_, files, args, says) => {
    const r = cli(files, ...args);
    expect(r.stdout + r.stderr).toContain(says);
    expect(r.status).toBe(2);
  }, 30_000);

  // `qa run` derives profile, flows and modules from qa.json: nobody typed them, so an off capability
  // narrows the run instead of refusing it. Nothing listens on these ports: `run` stops at pre-flight.
  const REFUSED = "A flag never turns it back on";
  const qa = (profile: string) => ({
    version: 1, profile, candUrl: "http://127.0.0.1:2", site: { kind: "commerce", evidence: "x" }, pages: ["/"], target: 90, createdAt: "2026-12-01T00:00:00Z",
    ...(profile === "new-site" ? {} : { prodUrl: "http://127.0.0.1:1" }),
  });
  it.each([
    ["login", "fresh-to-tanstack", "capabilities: flows homepage,plp,pdp,purchase-journey (was purchase-journey,login)"],
    ["purchase-journey", "platform-change", "capabilities: flows homepage,plp,pdp,login (was purchase-journey,login)"],
    ["catalog", "fresh-to-tanstack", "capability off: catalog"],
    ["catalog", "cms-upgrade", "capabilities: flows homepage (was homepage,plp,pdp)"],
    ["login", "new-site", "flow login excluded: login is off (r)"],
  ])("qa run is not refused with %s off (%s)", (id, profile, says) => {
    const r = cli({ ...off(id), "qa.json": qa(profile) }, "qa", "run", "--no-sweep");
    expect(r.stdout + r.stderr).toContain(says);
    expect(r.stdout + r.stderr).not.toContain(REFUSED);
  }, 30_000);
  it.each([
    ["the capability turned on", { "purchase-journey": true }, true],
    ["nothing turned on", {}, false],
    ["only the sweep turned on", { "browser-sweep": true }, false],
  ])("run on a content site answered in qa.json, %s", (_, enabled, keeps) => {
    const answered = { ...qa("fresh-to-tanstack"), site: { kind: "content", evidence: "x" } };
    const r = cli({ "capabilities.json": { enabled }, "qa.json": answered }, "run", ...pair);
    expect(r.stdout).toContain("site kind: content");
    expect(r.stdout.includes("e2e module dropped")).toBe(!keeps);
    // The other store capabilities go off, as on a migration that recorded it.
    expect(r.stdout.match(/capability off: [\w-]+/g) ?? []).toEqual(keeps ? ["capability off: catalog", "capability off: login"] : []);
  }, 30_000);
  it("qa run with an invalid registry runs nothing", () => {
    const r = cli({ ...broken, "qa.json": qa("fresh-to-tanstack") }, "qa", "run", "--json");
    expect(JSON.parse(r.stdout).error).toContain("capabilities.json is invalid");
    expect(r.status).toBe(2);
  }, 30_000);
});

describe("the default sweep", () => {
  const flowsOf = async (files: Record<string, unknown>) => {
    const run = vi.spyOn(e2e, "e2eCommand").mockResolvedValue(2);
    vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // The home is never fetched: the profile is recorded in the same dir as the registry.
      await sweepCommand({ url: "http://127.0.0.1:1", routes: dirWith(files), viewports: "mobile", output: makeTmpDir().path });
      return run.mock.calls[0]?.[0].flows.split(",");
    } finally {
      vi.restoreAllMocks();
    }
  };
  it("runs on a content site the store flows the file turned on, and only those", async () => {
    expect(await flowsOf(CONTENT)).toEqual(["homepage", "spa-navigation", "adversarial"]);
    const login = { ...CONTENT, "capabilities.json": { enabled: { login: true, perf: false } } };
    expect(await flowsOf(login)).toEqual(["homepage", "spa-navigation", "login", "account-area", "adversarial"]);
  });
});

describe("readiness", () => {
  const ids = (xs: { id: string }[] = []) => xs.map((x) => x.id);

  it("a content migration is not held back by login and checkout, and says so", () => {
    const store = readiness(dirWith({ "migration.json": { siteProfile: "commerce" } }));
    expect(ids(store.items)).toEqual(expect.arrayContaining(["login", "checkout"]));
    expect(store).not.toHaveProperty("excluded");

    const r = readiness(dirWith(CONTENT));
    expect(ids(r.excluded)).toEqual(["login", "checkout"]);
    expect(ids(r.items)).toEqual(ids(store.items).filter((i) => i !== "login" && i !== "checkout"));
    expect(r.excluded?.every((x) => x.reason.includes("siteProfile: content"))).toBe(true);
    expect(r.ready).toBe(false); // the score was never measured: excluding two items opens nothing
  });
  it("perf and the sweep follow their capability", () => {
    const enabled = { perf: false, "browser-sweep": false };
    expect(ids(readiness(dirWith({ "capabilities.json": { enabled } })).excluded).sort()).toEqual(["perf", "qa-sweep"]);
  });
  it("an invalid registry judges nothing", () => {
    const r = readiness(dirWith({ "capabilities.json": "{" }));
    expect(r.items).toMatchObject([{ id: "capabilities", status: "unknown" }]);
    expect(readinessExit(r)).toBe(2);
  });
  it("a milestone does not owe a flow that is off", () => {
    const at = (siteProfile: string) => {
      const dir = dirWith({
        "migration.json": { siteProfile, milestones: [{ id: "m1", name: "M1", pages: ["/"], flows: ["login"] }] },
        "migration-plan.json": { url: "https://prod.example", components: [], pages: [{ path: "/", status: "pending" }] },
      });
      const capacity = { slots: 1, limitedBy: "max", unknown: [] } as never;
      return milestonesReport(dir, { capacity }).milestones.find((m) => m.id === "m1")?.measure?.flows.total;
    };
    expect(at("commerce")).toBe(1);
    expect(at("content")).toBe(0);
  });
});

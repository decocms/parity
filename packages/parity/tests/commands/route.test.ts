import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routeCheckCommand } from "../../src/commands/route.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp = makeTmpDir();
beforeEach(() => {
  tmp = makeTmpDir();
});
afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

const step = (s: string) => ({ step: s, reason: "t" });
const STYLE_ROUTE = ["fixer", "gate", "deterministic", "merge"].map(step);

const cssDiff = `diff --git a/src/Hero.module.css b/src/Hero.module.css
--- a/src/Hero.module.css
+++ b/src/Hero.module.css
-  padding: 8px;
+  padding: 12px;
`;
const loaderDiff = `diff --git a/src/routes/plp.tsx b/src/routes/plp.tsx
--- a/src/routes/plp.tsx
+++ b/src/routes/plp.tsx
-  const items = await load(a);
+  const items = await load(a, { page });
`;
const loginDiff = `diff --git a/src/server/login-proxy.ts b/src/server/login-proxy.ts
--- a/src/server/login-proxy.ts
+++ b/src/server/login-proxy.ts
+  headers.set("set-cookie", session);
`;

function run(route: unknown[] | undefined, diff: string, gates?: unknown) {
  writeFileSync(
    join(tmp.path, "migration.json"),
    JSON.stringify({ queue: [{ id: "c1", title: "t", route }], gates }),
  );
  const f = join(tmp.path, "d.diff");
  writeFileSync(f, diff);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const code = routeCheckCommand({ dir: tmp.path, card: "c1", diffFiles: f, json: true });
  const ev = readFileSync(join(tmp.path, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { code, ev: ev.at(-1) };
}

describe("parity route check", () => {
  it("without --card the card is the queue row carrying the PR (the merge guard has only the PR)", () => {
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({
        queue: [{ id: "c9", title: "t", pr: "107", route: STYLE_ROUTE }],
        gates: { "107": { steps: { gate: "passed" }, qa: { mode: "deterministic", verdict: "identical" } } },
      }),
    );
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, cssDiff);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const logged = vi.spyOn(console, "log");
    const code = routeCheckCommand({ dir: tmp.path, pr: "107", diffFiles: f, json: true });
    expect(code, String(logged.mock.calls)).toBe(0);
    const ev = readFileSync(join(tmp.path, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ev.at(-1)).toMatchObject({ card: "c9", verdict: "ok" });
  });

  it("no queue row: the card is the id in the PR title seen on agent-start, and its ok agent-stops are the evidence", () => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [] }));
    const ev = (o: object) => `${JSON.stringify({ ts: "2026-11-18T00:00:00Z", ...o })}\n`;
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, loaderDiff);
    const stops = (agents: string[]) =>
      writeFileSync(
        join(tmp.path, "events.jsonl"),
        ev({ type: "agent-start", agent: "fixer", card: "V8-STALE-CHUNK" }) +
          ev({ type: "agent-start", agent: "qa", card: "V8-OTHER" }) +
          agents.map((a) => ev({ type: "agent-stop", agent: a, card: "V8-STALE-CHUNK", ok: true })).join("") +
          ev({ type: "agent-stop", agent: "reviewer", card: "V8-OTHER", ok: true }),
      );
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const go = () => {
      const code = routeCheckCommand({ dir: tmp.path, pr: "120", diffFiles: f, json: true, headCommittedAt: "2026-11-17T00:00:00Z", prInfo: { title: "fwup V8-STALE-CHUNK: reload", headRefName: "fwup/v8-stale-chunk" } });
      return { code, out: JSON.parse(String(logged.mock.calls.at(-1)?.[0])) };
    };
    stops(["fixer", "qa"]);
    let r = go();
    expect(r.out.card).toBe("V8-STALE-CHUNK");
    expect(r.out.verdict).toBe("missing"); // logic: build + reviewer never ran for THIS card (V8-OTHER's reviewer is not its)
    expect(r.out.missing.map((m: { step: string }) => m.step)).toEqual(expect.arrayContaining(["gate", "build", "reviewer"]));
    stops(["fixer", "qa", "gate", "builder", "reviewer"]);
    r = go();
    expect(r.out.verdict).toBe("ok");
    expect(r.code).toBe(0);
  });

  it("neither --card nor --pr is a usage error and emits no event", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [] }));
    expect(routeCheckCommand({ dir: tmp.path, json: true })).toBe(64);
    expect(existsSync(join(tmp.path, "events.jsonl"))).toBe(false);
  });

  it("cards sharing a PR are judged together (routes unioned); a URL of another repo or a digit run in a URL is not a match", () => {
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({
        target: { repo: "o/r" },
        queue: [
          { id: "a", title: "a", pr: "https://github.com/o/r/pull/107", route: ["fixer", "gate", "merge"].map(step) },
          { id: "b", title: "b", pr: "107", route: ["qa"].map(step) },
          { id: "c", title: "c", pr: "https://github.com/x/y/pull/107", route: ["deterministic"].map(step) },
        ],
      }),
    );
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, cssDiff);
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    routeCheckCommand({ dir: tmp.path, pr: "107", diffFiles: f, json: true });
    const out = JSON.parse(String(logged.mock.calls.at(-1)?.[0]));
    expect(out.card).toBe("a");
    // the measure step is b's `qa` (union), not c's `deterministic` (other repo): on a route, so not-recorded
    expect(out.missing).toContainEqual(expect.objectContaining({ step: "qa", state: "not-recorded" }));
    expect(out.missing.map((m: { step: string }) => m.step)).not.toContain("deterministic");
  });

  it("css-only diff on a style route is ok", () => {
    const { code, ev } = run(STYLE_ROUTE, cssDiff);
    expect(code).toBe(0);
    expect(ev).toMatchObject({ type: "route-check", card: "c1", missing: [], verdict: "ok" });
  });

  it("className-only tsx change is still visual (false-positive fixture)", () => {
    const d = `diff --git a/src/Hero.tsx b/src/Hero.tsx\n-  <div className="p-2">\n+  <div className="p-3">\n`;
    expect(run(STYLE_ROUTE, d).code).toBe(0);
  });

  it("the same card touching a loader is missing the reviewer", () => {
    const { code, ev } = run(STYLE_ROUTE, loaderDiff);
    expect(code).toBe(1);
    expect(ev.missing).toEqual(expect.arrayContaining(["reviewer", "build"]));
    expect(ev.verdict).toBe("missing");
  });

  it("a login proxy diff without security / login-test is missing both", () => {
    const route = ["fixer", "build", "reviewer", "gate", "qa", "merge"].map(step);
    const { code, ev } = run(route, loginDiff);
    expect(code).toBe(1);
    expect(ev.missing).toEqual(expect.arrayContaining(["security", "security-test", "login-test"]));
  });

  it("with --pr, a step on the route but not recorded is missing", () => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "c1", title: "t", route: STYLE_ROUTE }], gates: { "7": { steps: { gate: "passed" } } } }));
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, cssDiff);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(routeCheckCommand({ dir: tmp.path, card: "c1", pr: "7", diffFiles: f })).toBe(1);
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "c1", title: "t", route: STYLE_ROUTE }], gates: { "7": { steps: { gate: "passed" }, qa: { mode: "deterministic", verdict: "identical" } } } }));
    expect(routeCheckCommand({ dir: tmp.path, card: "c1", pr: "7", diffFiles: f })).toBe(0);
  });

  it("a step added to the PR's own route counts when it passed, and only then", () => {
    const planned = ["fixer", "deterministic", "merge"].map(step);
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, cssDiff);
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const check = (gate: object) => {
      const qa = { mode: "deterministic", verdict: "identical" };
      writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "c1", title: "t", route: planned }], gates: { "7": { qa, ...gate } } }));
      const code = routeCheckCommand({ dir: tmp.path, card: "c1", pr: "7", diffFiles: f, json: true });
      return [code, JSON.parse(String(logged.mock.calls.at(-1)?.[0])).missing.map((m: { step: string; state: string }) => `${m.step} ${m.state}`)];
    };
    const route = ["gate", "deterministic"].map(step);
    expect(check({ route, steps: { gate: "passed" } })).toEqual([0, []]);
    expect(check({ route: ["gate", "deterministic"], steps: { gate: "passed" } })).toEqual([0, []]);
    expect(check({ route, steps: { gate: "failed" } })).toEqual([1, ["gate not-recorded"]]);
    expect(check({ steps: { gate: "passed" } })).toEqual([1, ["gate not-on-route"]]);
  });

  it("no route or no diff cannot judge (exit 2)", () => {
    expect(run([], cssDiff).code).toBe(2);
    expect(run(STYLE_ROUTE, "").code).toBe(2);
    expect(run(STYLE_ROUTE, "").ev.verdict).toBe("inconclusive");
  });
});

describe("parity route check without a recorded route (policy floor alone)", () => {
  const serverFn = `diff --git a/src/invoke/cart.server.ts b/src/invoke/cart.server.ts
--- a/src/invoke/cart.server.ts
+++ b/src/invoke/cart.server.ts
+  export const f = createServerFn().handler(() => 1);
`;
  const floorRun = (state: object, diff: string, events: object[] = []) => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "c1", title: "t", pr: "7" }], ...state }));
    writeFileSync(join(tmp.path, "events.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, diff);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = routeCheckCommand({ dir: tmp.path, pr: "7", diffFiles: f, json: true });
    return { code, out: JSON.parse(String(log.mock.calls.at(-1)?.[0])) };
  };
  const full = {
    review: "approved",
    security: "approved",
    steps: { gate: "passed", build: "passed" },
    qa: { mode: "deterministic", verdict: "identical" },
  };

  it("gates covering the floor of a server-fn diff are ok", () => {
    expect(floorRun({ gates: { "7": full } }, serverFn).code).toBe(0);
  });
  it("a visual-only diff needs only gate + a measuring step (false-positive fixture)", () => {
    const g = { steps: { gate: "passed" }, qa: { mode: "deterministic", verdict: "identical" } };
    expect(floorRun({ gates: { "7": g } }, cssDiff).out.verdict).toBe("ok");
  });
  it("missing security on a server-fn diff is listed", () => {
    const { code, out } = floorRun({ gates: { "7": { ...full, security: undefined } } }, serverFn);
    expect(code).toBe(1);
    expect(out.missing.map((m: { step: string }) => m.step)).toContain("security");
  });
  const stop = (o: object) => ({ type: "agent-stop", card: "c1", ok: true, ts: "2026-11-18T12:00:00Z", ...o });
  const floorAt = (evs: object[], headCommittedAt = "2026-11-18T10:00:00Z", diff = serverFn) => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "c1", title: "t", pr: "7" }] }));
    writeFileSync(join(tmp.path, "events.jsonl"), [stop({ agent: "scout", id: "g" }), ...evs].map((e) => `${JSON.stringify(e)}\n`).join(""));
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, diff);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = routeCheckCommand({ dir: tmp.path, pr: "7", diffFiles: f, json: true, headCommittedAt });
    const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    return { code, out, missing: (out.missing ?? []).map((m: { step: string }) => m.step) as string[] };
  };

  it("an ok agent-stop for the card counts as evidence; with nothing recorded it is inconclusive", () => {
    const r = floorAt([stop({ agent: "parity:reviewer", id: "a", ts: "2026-11-18T12:00:00Z" }), { type: "agent-start", id: "a", ts: "2026-11-18T11:00:00Z" }]);
    expect(r.out.verdict).toBe("missing");
    expect(r.missing).toContain("gate");
    expect(r.missing).not.toContain("reviewer"); // the ok stop IS reviewer evidence
    const none = floorRun({}, serverFn);
    expect(none.code).toBe(2);
    expect(none.out.verdict).toBe("inconclusive");
  });
  it("a stop without an explicit ok (no PARITY_RESULT) or with ok:false is not a passed step", () => {
    const r = floorAt([stop({ agent: "gate", ok: undefined }), stop({ agent: "reviewer", ok: false }), stop({ agent: "builder" })]);
    expect(r.missing).toEqual(expect.arrayContaining(["gate", "reviewer"]));
    expect(r.missing).not.toContain("build");
  });
  it("evidence from before the PR's head commit, or tagged with another PR, does not count", () => {
    const old = stop({ agent: "reviewer", id: "o", ts: "2026-11-18T09:00:00Z" });
    expect(floorAt([old]).missing).toContain("reviewer");
    // started before the head commit, finished after: it judged the previous diff
    const slow = [{ type: "agent-start", id: "s", ts: "2026-11-18T09:00:00Z" }, stop({ agent: "reviewer", id: "s" })];
    expect(floorAt(slow).missing).toContain("reviewer");
    expect(floorAt([stop({ agent: "reviewer", id: "p", pr: 6 })]).missing).toContain("reviewer");
    expect(floorAt([stop({ agent: "reviewer", id: "p", pr: 7, ts: "2026-11-18T09:00:00Z" })]).missing).not.toContain("reviewer");
  });
  it("a bundled PR collects the stops of every card on it", () => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "c1", title: "a", pr: "7" }, { id: "c2", title: "b", pr: "7" }] }));
    writeFileSync(join(tmp.path, "events.jsonl"), `${JSON.stringify(stop({ agent: "reviewer", card: "c2", id: "r", ts: "2026-11-18T12:00:00Z" }))}\n`);
    const f = join(tmp.path, "d.diff");
    writeFileSync(f, serverFn);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    routeCheckCommand({ dir: tmp.path, pr: "7", diffFiles: f, json: true, headCommittedAt: "2026-11-18T10:00:00Z" });
    const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(out.missing.map((m: { step: string }) => m.step)).not.toContain("reviewer");
  });
  it("without a route, a perf-optimizer that ran brings the benchmark requirement", () => {
    const r = floorAt([stop({ agent: "perf-optimizer", id: "p" })], "2026-11-18T10:00:00Z", cssDiff);
    expect(r.missing).toContain("benchmark");
  });
});

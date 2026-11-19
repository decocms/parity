import { readFileSync, writeFileSync } from "node:fs";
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

  it("no route or no diff cannot judge (exit 2)", () => {
    expect(run([], cssDiff).code).toBe(2);
    expect(run(STYLE_ROUTE, "").code).toBe(2);
    expect(run(STYLE_ROUTE, "").ev.verdict).toBe("inconclusive");
  });
});

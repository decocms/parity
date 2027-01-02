import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubOverview } from "../../src/hub/data.js";
import { planProgress } from "../../src/migrate/plan.js";
import { isMeasured, measureComponents, planRows, segmentOf } from "../../src/migrate/progress.js";
import { cockpitApi } from "../../src/server/cockpit-api.js";
import { migrationOverview } from "../../src/server/cockpit-actions.js";
import { makeTmpDir } from "../helpers/tmp-dir.js";

// Anonymised shape of a live pilot: most components ported but unmeasured and never located on a
// page, a few measured, one failing, a done page whose components are mostly unmeasured.
const verified = (verdict: string, page?: string) => ({ at: "2026-09-02T10:00:00Z", verdict, against: "prod", ...(page ? { page } : {}) });
const comp = (name: string, status: string, extra: Record<string, unknown> = {}) => ({ name, scope: "page", status, origin: "capture", ...extra });
const components = [
  ...Array.from({ length: 30 }, (_, i) => comp(`Ghost${i}`, "partial")), // ported, never located
  ...Array.from({ length: 4 }, (_, i) => comp(`Seen${i}`, "partial")), // ported, on page A, unmeasured
  comp("Hero", "partial", { verified: verified("pass", "/a") }),
  comp("Shelf", "done", { verified: verified("pass", "/a") }),
  comp("Banner", "partial", { verified: verified("fail", "/a") }),
  comp("Menu", "as-is"),
  comp("Old", "vanished"),
  comp("Header", "partial", { scope: "global" }),
  comp("Pending1", "pending"),
  comp("Typed", "pending", { liveType: "site/sections/Typed.tsx" }),
  comp("Derived", "pending", { liveType: "site/sections/D.tsx", liveTypeSource: "derived-from-file" }),
];
const plan = {
  url: "https://shop.example",
  timestamp: "2026-09-01T00:00:00Z",
  source: { kind: "vtex-io", label: "VTEX IO", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [
    { path: "/a", kind: "home", status: "done", components: ["Seen0", "Seen1", "Seen2", "Seen3", "Hero", "Shelf", "Banner", "Menu", "Pending1"] },
    { path: "/b", kind: "plp", status: "pending", components: [] },
  ],
  components,
};

describe("progress — one computation, honest denominator", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp?.cleanup());

  it("headline is over what is in use; the unlocated are counted apart; segments sum", () => {
    const m = measureComponents(planRows(plan as never));
    expect(m.total).toBe(components.length - 1); // all but `Old`: vanished is no component of the store
    // floor: the fixture must exercise every branch, or the sums below prove nothing.
    expect(m.notSeen).toBeGreaterThanOrEqual(30);
    expect(m.inUse + m.notSeen).toBe(m.total);
    expect(Object.values(m.segments).reduce((a, b) => a + b, 0)).toBe(m.inUse);
    expect(m.segments).toEqual({ identical: 2, unmeasured: 5, differs: 1, accepted: 1, dismissed: 0, notStarted: 2 });
    // Derived liveType is not a sighting; a stated one is; global is always in use.
    expect(m.notSeen).toBe(31); // 30 ghosts + the pending one whose liveType was only derived from a file
  });

  it("`done` with no verdict is unmeasured, and counted apart as doneUnmeasured", () => {
    const m = measureComponents([
      { status: "done", verdict: null, inUse: true },
      { status: "done", verdict: "pass", inUse: true },
      { status: "partial", verdict: null, inUse: true },
      { status: "done", verdict: "inconclusive", inUse: true },
    ]);
    expect(m.inUse).toBe(4);
    expect(m.segments.unmeasured).toBe(3);
    expect(m.segments.identical).toBe(1);
    expect(m.doneUnmeasured).toBe(2);
    // The one a measurement ran on and could not judge is said apart from "never measured".
    expect(m.inconclusive).toBe(1);
  });

  it("an empty plan, or one with nothing in use, has no percentage rather than 0% or 100%", () => {
    expect(measureComponents([]).pct).toBeNull();
    expect(measureComponents([{ status: "partial", verdict: null, inUse: false }]).pct).toBeNull();
  });

  it("tile, lens and MCP read the same numbers", () => {
    tmp = makeTmpDir();
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(plan));
    const want = measureComponents(planRows(plan as never));
    expect(planProgress(plan as never).components.measure).toEqual(want);
    expect(hubOverview(tmp.path, join(tmp.path, "out")).components).toEqual(want);
    const o = migrationOverview(tmp.path)!;
    expect(o.progress?.components.measure).toEqual(want);
    // The library the lens and tile fold from carries the same partition.
    const lib = cockpitApi("/api/components", new URLSearchParams(), { planDir: tmp.path, output: tmp.path, benchDir: tmp.path } as never)?.body as Array<{ status: string; inUse: boolean; verdict: string | null }>;
    expect(lib.length).toBe(components.length);
    expect(lib.filter((c) => c.inUse).length).toBeGreaterThan(0);
    // What the cockpit folds client-side from this library is the server's measure, row for row.
    expect(measureComponents(lib.map((c) => ({ status: c.status, verdict: c.verdict, inUse: c.inUse })))).toEqual(want);
  });

  it("what a QA said of a pull request is neither identical nor different", () => {
    for (const verdict of ["pass", "fail"]) {
      const [said, read, audited] = planRows({
        components: [
          comp("Header", "done", { verified: verified(verdict) }),
          comp("Footer", "done", { verified: verified(verdict, "/a") }),
          comp("Hero", "done", { verified: { ...verified(verdict), parityVersion: "1.0.0" } }),
        ],
        pages: [],
      } as never);
      expect(segmentOf(said!)).toBe("unmeasured");
      expect(segmentOf(read!)).toBe(verdict === "pass" ? "identical" : "differs");
      expect(segmentOf(audited!)).toBe(segmentOf(read!));
    }
    expect(isMeasured(null)).toBe(false);
    // A row of an older hub says nothing about it: read as it always was.
    expect(segmentOf({ status: "done", verdict: "pass" })).toBe("identical");
  });

  it("a done page keeps its gate and reports its own, lower, component measure", () => {
    tmp = makeTmpDir();
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(plan));
    const a = migrationOverview(tmp.path)!.pages.find((p) => p.path === "/a")!;
    expect(a.status).toBe("done");
    expect(a.measure.segments.identical).toBe(2);
    expect(a.measure.inUse).toBe(9);
    const b = migrationOverview(tmp.path)!.pages.find((p) => p.path === "/b")!;
    expect(b.measure.pct).toBeNull();
  });
});

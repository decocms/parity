import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMilestones } from "../../src/commands/milestones.ts";
import { readiness } from "../../src/hub/readiness.ts";
import { targetOf } from "../../src/hub/router-input.ts";
import { intakeGaps } from "../../src/intake/gaps.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { targetScoreOf } from "../../src/migrate/milestones.ts";
import { DEFAULT_MILESTONE, resolveMilestone } from "../../src/migrate/milestones.ts";
import { measureMilestone } from "../../src/migrate/progress.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const v = (verdict: string) => ({ at: "2026-09-02T10:00:00Z", verdict, against: "prod", page: "/" });
const comp = (name: string, status: string, verdict?: string) => ({
  name,
  scope: "page",
  status,
  origin: "capture",
  ...(verdict ? { verified: v(verdict) } : {}),
});
// home/plp/pdp, no cart page and no crawlable checkout; /about is off-milestone.
const plan = {
  pages: [
    { path: "/", kind: "home", components: ["Hero", "Shelf"] },
    { path: "/c", kind: "plp", components: ["Shelf", "Filters"] },
    { path: "/p", kind: "pdp", components: ["Buy"] },
    { path: "/about", kind: "content", components: ["Story"] },
  ],
  components: [
    comp("Hero", "done", "pass"),
    comp("Shelf", "done", "pass"),
    comp("Filters", "partial", "fail"),
    comp("Buy", "pending"),
    comp("Story", "pending"),
  ],
};
const json = (p: string, o: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(o));
};

describe("milestones", () => {
  it("the default resolves the pages the plan has and lists the rest as missing", () => {
    const r = resolveMilestone(plan, DEFAULT_MILESTONE);
    expect(r.resolved).toEqual(["/", "/c", "/p"]);
    expect(r.missing).toEqual(["cart", "checkout"]);
    expect(resolveMilestone({ pages: [] }, DEFAULT_MILESTONE).missing).toHaveLength(5); // nothing resolved is not "nothing missing"
  });

  it("a path entry matches exactly; a kind matches every page of it", () => {
    const r = resolveMilestone(
      {
        pages: [
          { path: "/a", kind: "plp" },
          { path: "/b", kind: "plp" },
        ],
      },
      { id: "x", name: "x", pages: ["plp", "/z"], flows: [] },
    );
    expect(r).toMatchObject({ resolved: ["/a", "/b"], missing: ["/z"] });
  });

  it("measureMilestone is over the milestone's pages only, flows unread count as not passing", () => {
    const m = measureMilestone(plan as never, DEFAULT_MILESTONE, { "purchase-journey": true });
    expect(m.components.total).toBe(4); // Story is off-milestone
    expect(m.components.segments.identical).toBe(2);
    expect(m.flows).toEqual({ passing: 1, total: 2, pct: 50 });
    expect(measureMilestone(plan as never, DEFAULT_MILESTONE).flows.passing).toBe(0);
  });

  it("intake: milestones parse, and the gap is listed", () => {
    const ok = parseIntake({
      site: { prodUrl: "https://x.com" },
      scope: { milestones: [{ id: "a", name: "A", pages: ["/"], flows: [] }] },
    });
    expect(ok.errors).toEqual([]);
    expect(
      parseIntake({ site: { prodUrl: "https://x.com" }, scope: { milestones: [{ id: "a" }] } })
        .errors.length,
    ).toBeGreaterThan(0);
    expect(intakeGaps({ site: { prodUrl: "https://x.com" } } as never).ask).toContain("milestones");
    expect(intakeGaps(ok.intake as never).answered.map((a) => a.item)).toContain("milestones");
  });

  describe("on disk", () => {
    let tmp: ReturnType<typeof makeTmpDir>;
    let dir: string;
    beforeEach(() => {
      tmp = makeTmpDir("milestones-");
      dir = join(tmp.path, ".parity");
      mkdirSync(dir, { recursive: true });
    });
    afterEach(() => tmp.cleanup());

    it("loadMilestones: default with no state/intake, state wins over intake", () => {
      json(join(dir, "migration-plan.json"), {
        ...plan,
        url: "x",
        timestamp: "t",
        source: { kind: "k", label: "k", dir: null },
        target: { name: "t" },
      });
      const d = loadMilestones(dir);
      expect(d.source).toBe("default");
      expect(d.milestones[0]?.missing).toEqual(["cart", "checkout"]);
      json(join(dir, "intake.json"), {
        site: { prodUrl: "https://x.com" },
        scope: { milestones: [{ id: "i", name: "I", pages: ["/about"], flows: [] }] },
      });
      expect(loadMilestones(dir).milestones[0]?.id).toBe("i");
      json(join(dir, "migration.json"), {
        milestones: [{ id: "s", name: "S", pages: ["home"], flows: [] }],
      });
      expect(loadMilestones(dir)).toMatchObject({
        source: "state",
        milestones: [{ id: "s", resolved: ["/"] }],
      });
    });

    it("readiness --milestone judges only the milestone's pages, cards and flows", () => {
      json(join(dir, "migration.json"), {
        parity: { target: 97 },
        queue: [
          { id: "in", title: "pdp buy broken", status: "todo", severity: "high", page: "/p" },
          { id: "out", title: "about broken", status: "todo", severity: "high", page: "/about" },
        ],
      });
      json(join(dir, "migration-plan.json"), plan);
      json(join(dir, "parity-output", "runs", "r1", "report.json"), {
        timestamp: "r1",
        flows: ["purchase-journey"],
        verdict: { status: "pass", score: 98 },
        checks: [],
        flowCaptures: [
          {
            flow: "purchase-journey",
            side: "cand",
            steps: [
              { name: "add-to-cart", status: "ok" },
              { name: "cart", status: "fail" },
            ],
          },
        ],
      });
      const r = readiness(dir, { pages: ["/p"], flows: ["purchase-journey"] });
      const by = (id: string) => r.items.find((i) => i.id === id);
      expect(r.items.length).toBeGreaterThanOrEqual(8); // floor
      expect(by("cards")).toMatchObject({ status: "fail", link: "card:in" });
      expect(by("cards")?.detail).not.toContain("about");
      expect(by("purchase-journey")?.status).toBe("fail");
      expect(by("login")).toBeUndefined(); // not this milestone's flow
      expect(by("checkout")).toBeUndefined();
      expect(by("components")?.detail).toBe(
        "0 de 1 em uso medidos idênticos (0%)".replace("0 de 1", "0 de 1"),
      ); // Buy only
      expect(by("score")?.label).toContain("site-wide");
      // unscoped keeps the old items untouched
      const all = readiness(dir);
      expect(all.items.some((i) => i.id === "login")).toBe(true);
      expect(all.items.find((i) => i.id === "cards")?.detail).toContain("2 aberto");
    });
  });
});

describe("the score a page is done at", () => {
  it("is the recorded one, 95 when nobody recorded one, and none when what is recorded is not a score", () => {
    expect(targetScoreOf({ parity: { target: 80 } })).toBe(80);
    expect(targetScoreOf({ parity: { target: 0 } })).toBe(0);
    for (const state of [{}, { parity: {} }, null]) expect(targetScoreOf(state)).toBe(95);
    for (const target of ["95", 950, Number.NaN])
      expect(targetScoreOf({ parity: { target } })).toBeNull();
  });
  it("is what the router gives a page no milestone gates", () => {
    expect(targetOf([], { parity: {} }, "/")).toBe(95);
  });
});

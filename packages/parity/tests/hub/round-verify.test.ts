import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { Readiness } from "../../src/hub/readiness.ts";
import {
  type VerifyDeps,
  lastVerification,
  nextAfterVerification,
  runVerification,
} from "../../src/hub/round-verify.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const PAGES = ["/", "/c"];

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: PAGES.map((path) => ({ path, kind: "home", status: "done", components: ["Shelf"] })),
    components: [{ name: "Shelf", role: "x", scope: "page", origin: "live-only", status: "done" }],
  });
  put("migration.json", {
    ...{ phase: "parity", round: 2, siteProfile: "commerce", activeMilestone: "m1" },
    milestones: [{ id: "m1", name: "First", pages: PAGES, flows: [], target: 90 }],
    source: { prodUrl: "https://shop.example.com" },
    target: { repo: "acme/store" },
    budget: { fixRounds: 3 },
    parity: { target: 95, preview: "https://cand.example.com" },
    queue: [],
  });
});
afterEach(() => tmp.cleanup());

const vitals = (over: object = {}) => ({
  ...{ id: "lcp-worse", severity: "high", category: "performance", page: "/" },
  ...{ check: "web-vitals-mobile", summary: "LCP is 1.2 s worse than prod" },
  ...over,
});
let runs = 0;
/** What `parity run` leaves: one report comparing `pages` on both sides, with `issues`. */
function report(
  issues: object[] = [],
  pages = PAGES,
  checks = [{ name: "web-vitals-mobile", status: "pass" }],
) {
  const side = (s: string) => ({
    ...{ side: s, viewport: "mobile" },
    pages: pages.map((p) => ({ url: `https://${s}.example.com${p}`, status: 200 })),
  });
  const id = `r-${++runs}`;
  put(`runs/${id}/report.json`, {
    ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues, checks },
    ...{ prodUrl: "https://shop.example.com", candUrl: "https://cand.example.com" },
    ...{ flowCaptures: [side("prod"), side("cand")], verdict: { status: "pass", score: 98 } },
  });
  return id;
}
const ready =
  (items: Array<[string, "pass" | "fail" | "unknown"]>): VerifyDeps["readiness"] =>
  () =>
    ({
      ready: false,
      checkedAt: "",
      items: items.map(([id, status]) => ({ id, label: id, status, detail: `${id} ${status}` })),
    }) as Readiness;
const OK = ready([
  ["cards", "pass"],
  ["components", "pass"],
  ["coverage", "pass"],
  ["qa-sweep", "unknown"],
]);

/** Scripted commands, by verb; every call is recorded. */
function deps(o: { run?: () => void; audit?: string; file?: number } = {}, readiness = OK) {
  const called: string[][] = [];
  const d: VerifyDeps = {
    readiness,
    parity: async (args) => {
      called.push(args);
      if (args[0] === "run") {
        (o.run ?? (() => report()))();
        return { exit: 0, out: "" };
      }
      if (args[0] === "plan")
        return {
          exit: 0,
          out: o.audit ?? JSON.stringify({ identical: 1, differs: 0, inconclusive: 0, located: 1 }),
        };
      if (args[0] === "qa") {
        emitEvent(dir, "findings-filed", { source: "verify", created: 1 });
        return { exit: o.file ?? 0, out: "{}" };
      }
      return { exit: 2, out: "" };
    },
  };
  return { d, called, verbs: () => called.map((a) => a.slice(0, 2).join(" ")) };
}

describe("the round's verification, measured part", () => {
  it("passes on a closing run with flows over every page of the milestone, and declares it", async () => {
    const x = deps();
    const v = await runVerification({ dir }, x.d);
    expect(v).toMatchObject({
      status: "passed",
      round: 2,
      milestone: "m1",
      pages: PAGES,
      fell: [],
    });
    expect(v.unmeasured).toEqual([]);
    const run = x.called.find((a) => a[0] === "run") as string[];
    expect(run[run.indexOf("--flows") + 1]).toBe("purchase-journey,plp,pdp,search");
    expect(run[run.indexOf("--pages") + 1]).toBe("/,/c");
    expect(readEvents(dir).filter((e) => e.type === "source-run")).toMatchObject([
      { source: "measure", round: 2, runId: v.runId },
    ]);
    expect(lastVerification(readEvents(dir))).toMatchObject({ status: "passed", key: "r2:m1" });
    expect(nextAfterVerification(v).do).toBe("advance");
  });

  it("leaves out the flows of a capability that is off, as excluded, never as passed", async () => {
    put("capabilities.json", { enabled: { catalog: false }, reasons: { catalog: "content only" } });
    const x = deps();
    const v = await runVerification({ dir }, x.d);
    const run = x.called.find((a) => a[0] === "run") as string[];
    expect(run[run.indexOf("--flows") + 1]).toBe("purchase-journey,search");
    expect(v.excluded).toEqual([
      { flow: "plp", capability: "catalog", reason: "content only" },
      { flow: "pdp", capability: "catalog", reason: "content only" },
    ]);
  });

  it("is inconclusive when the run did not compare a page, and names it", async () => {
    const x = deps({ run: () => report([], ["/"]) });
    const v = await runVerification({ dir }, x.d);
    expect(v.status).toBe("inconclusive");
    expect(v.unmeasured[0]?.reason).toContain("did not compare /c");
    // Never declared: a partial run is not the round's score.
    expect(readEvents(dir).filter((e) => e.type === "source-run")).toHaveLength(0);
    expect(nextAfterVerification(v).do).toBe("ask");
  });

  it("is inconclusive, not passed, when a run left no report at all", async () => {
    const x = deps({ run: () => {} });
    const v = await runVerification({ dir }, x.d);
    expect(v).toMatchObject({ status: "inconclusive", unmeasured: [{ what: "measure" }] });
  });

  it("is inconclusive when the closing run judged no perf check: a dev server is not timed", async () => {
    const x = deps({
      run: () => report([], PAGES, [{ name: "web-vitals-mobile", status: "inconclusive" }]),
    });
    const v = await runVerification({ dir }, x.d);
    expect(v.status).toBe("inconclusive");
    expect(v.unmeasured.map((u) => u.what)).toEqual(["perf"]);
  });

  it("judges only the round's readiness items: an unknown go-live item does not hold a round", async () => {
    const v = await runVerification({ dir }, deps().d);
    expect(v.status).toBe("passed");
    const failing = await runVerification(
      { dir, milestone: null },
      deps(
        {},
        ready([
          ["components", "fail"],
          ["drift", "unknown"],
          ["score", "pass"],
        ]),
      ).d,
    );
    expect(failing).toMatchObject({ status: "failed", failing: ["components"], key: "r2:site" });
    // Nothing to send back to a page loop: a person is asked, never an empty round.
    expect(nextAfterVerification(failing)).toMatchObject({ do: "ask" });
  });

  it("says which pages fell, and the router's round takes them", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => ({
      ...{ id: `d${i}`, severity: "high", category: "visual", page: "/c", check: "dom" },
      summary: `finding ${i}`,
    }));
    const v = await runVerification({ dir }, deps({ run: () => report(eight) }).d);
    expect(v.status).toBe("failed");
    expect(v.fell).toEqual([{ page: "/c", score: expect.any(Number), target: 90 }]);
    expect(nextAfterVerification(v)).toMatchObject({ do: "round", round: 3, pages: ["/c"] });
  });

  it("files a perf regression as a card on its page, once, and marks it new against the last closing run", async () => {
    const before = report([]);
    emitEvent(dir, "source-run", { round: 1, source: "measure", runId: before });
    const x = deps({ run: () => report([vitals()]) });
    const v = await runVerification({ dir }, x.d);
    expect(v).toMatchObject({ status: "failed", cards: ["lcp-worse"], cardPages: ["/"] });
    expect(v.perf).toEqual({ against: before, findings: 1, new: 1 });
    expect(state().queue).toMatchObject([{ id: "lcp-worse", page: "/", from: "verify", round: 2 }]);
    const qa = x.called.find((a) => a[0] === "qa") as string[];
    expect(qa).toEqual(expect.arrayContaining(["--yes", "--source", "verify", "--round", "2"]));

    // Called again for the same round: the record answers, and nothing runs or is filed twice.
    const again = deps({ run: () => report([vitals()]) });
    expect(await runVerification({ dir }, again.d)).toEqual(v);
    expect(again.called).toHaveLength(0);
    expect(state().queue).toHaveLength(1);
  });

  it("says a perf finding on no plan page, instead of filing a card nobody takes", async () => {
    const v = await runVerification(
      { dir },
      deps({ run: () => report([vitals({ page: "/elsewhere" })]) }).d,
    );
    expect(v.cards).toEqual([]);
    expect(v.unfiled).toEqual([{ what: "lcp-worse", reason: "on no plan page (/elsewhere)" }]);
  });

  it("killed after the measurement, goes on from its record without measuring again", async () => {
    const first = deps({}, () => {
      throw new Error("killed");
    });
    await expect(runVerification({ dir }, first.d)).rejects.toThrow("killed");
    expect(first.verbs()).toEqual(["run --cand", "plan audit"]);
    const then = deps();
    const v = await runVerification({ dir }, then.d);
    expect(v.status).toBe("passed");
    expect(then.called).toHaveLength(0);
    expect(readEvents(dir).filter((e) => e.type === "source-run")).toHaveLength(1);
  });

  it("an inconclusive round is measured again on the next call, and the readings that stood are kept", async () => {
    const v = await runVerification({ dir }, deps({ run: () => report([], ["/"]) }).d);
    expect(v.status).toBe("inconclusive");
    const x = deps();
    expect((await runVerification({ dir }, x.d)).status).toBe("passed");
    expect(x.verbs()).toEqual(["run --cand", "plan audit"]);
  });

  it("does not loop past the fix-round budget: a person decides", async () => {
    put("migration.json", { ...state(), round: 3 });
    const v = await runVerification({ dir }, deps({ run: () => report([vitals()]) }).d);
    expect(v.budget).toEqual({ fixRounds: 3, left: false });
    expect(nextAfterVerification(v)).toMatchObject({
      do: "ask",
      reason: expect.stringContaining("budget (3) is spent"),
    });
  });
});

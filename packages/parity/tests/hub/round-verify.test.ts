import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readEvents, roundSummaries } from "../../src/hub/data.ts";
import type { DispatchInput } from "../../src/hub/dispatch.ts";
import type { Readiness } from "../../src/hub/readiness.ts";
import { lastHunt, runHunt, verifyRound } from "../../src/hub/round-hunt.ts";
import {
  type VerifyDeps,
  lastVerification,
  nextAfterVerification,
  runVerification,
} from "../../src/hub/round-verify.ts";
import { loadRunInput } from "../../src/hub/run-router-input.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED } from "../helpers/page-groups.ts";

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
    // Never two in one millisecond: the newest reading of a page is picked by time.
    ...{
      timestamp: new Date(Date.now() + runs).toISOString(),
      viewports: ["mobile"],
      issues,
      checks: [...JUDGED, ...checks],
    },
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

describe("links to pages not migrated yet, in the final review", () => {
  const dead = (to: string) => ({
    ...{ id: `nav:broken:${to}`, severity: "medium", category: "functional", page: "/::mobile" },
    ...{ check: "nav-links-health", summary: `nav link ${to} 404`, waitsFor: to },
  });
  const pending = (path: string) => {
    const plan = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
    const rest = plan.pages.filter((p: { path: string }) => p.path !== path);
    put("migration-plan.json", {
      ...plan,
      pages: [...rest, { path, kind: "plp", status: "pending" }],
    });
  };

  it("over the whole site nothing waits: it fails, by the page's name, and the score counts it", async () => {
    pending("/sale");
    const pages = [...PAGES, "/sale"];
    const issues = [dead("/sale"), { ...dead("/sale"), id: "b" }];
    const v = await runVerification(
      { dir, milestone: null },
      deps({ run: () => report(issues, pages) }).d,
    );
    expect(v).toMatchObject({ status: "failed", waiting: [{ page: "/", waitsFor: "/sale" }] });
    expect(v.failing).toContain("waiting-links");
    expect(v.fell).toMatchObject([{ page: "/" }]);
    expect(nextAfterVerification(v).reason).toContain("links to pages never built: /sale");
  });

  it("over a milestone, one to a later page is named and fails nothing; one to its own page counts", async () => {
    pending("/sale");
    const run = (to: string) => () => report([dead(to), { ...dead(to), id: "b" }]);
    const v = await runVerification({ dir }, deps({ run: run("/sale") }).d);
    expect(v).toMatchObject({ status: "passed", waiting: [{ page: "/", waitsFor: "/sale" }] });
    pending("/c");
    put("migration.json", { ...state(), round: 3 });
    const own = await runVerification({ dir }, deps({ run: run("/c") }).d);
    expect(own).toMatchObject({ status: "failed", fell: [{ page: "/" }] });
    expect(own).not.toHaveProperty("waiting");
  });
});

describe("production's sitemap addresses left waiting, in the final review", () => {
  const waited = (page: string) => () => {
    const id = report();
    const file = `runs/${id}/report.json`;
    const r = JSON.parse(readFileSync(join(dir, file), "utf8"));
    put(file, { ...r, seo: { sitemap: { waiting: [{ page, urls: 50 }] } } });
  };
  it("over the whole site they count, by the page's name; over a milestone, only its own pages'", async () => {
    const site = await runVerification({ dir, milestone: null }, deps({ run: waited("/late") }).d);
    expect(site).toMatchObject({ status: "failed", failing: ["sitemap"] });
    expect(site.unfiled.find((u) => u.what === "sitemap")?.reason).toContain("/late (50)");
    const later = await runVerification({ dir }, deps({ run: waited("/late") }).d);
    expect(later).toMatchObject({ status: "passed", failing: [] });
    put("migration.json", { ...state(), round: 3 });
    const own = await runVerification({ dir }, deps({ run: waited("/c") }).d);
    expect(own).toMatchObject({ status: "failed", failing: ["sitemap"] });
  });
});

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

  it("runs the login and the checkout its readiness judges: a milestone's when it names them, all the site's", async () => {
    const flowsOf = async () => {
      const x = deps();
      await runVerification({ dir }, x.d);
      const run = x.called.find((a) => a[0] === "run") as string[];
      return run[run.indexOf("--flows") + 1];
    };
    const at = (milestones: object, activeMilestone: string | null) => {
      put("migration.json", {
        ...state(),
        milestones,
        activeMilestone,
        round: Number(state().round) + 1,
      });
    };
    at([{ id: "m1", name: "First", pages: PAGES, flows: ["login", "homepage"], target: 90 }], "m1");
    expect(await flowsOf()).toBe("purchase-journey,plp,pdp,search,login");
    // The site as a whole: readiness judges both, so both run.
    at([], null);
    expect(await flowsOf()).toBe("purchase-journey,plp,pdp,search,login,checkout");
  });

  it("compares with the recording of production only when the folder holds one", async () => {
    const against = async () => {
      const x = deps();
      await runVerification({ dir }, x.d);
      return x.called[0]?.join(" ");
    };
    // `--golden` refuses a folder with no context: every round would end with nothing measured.
    mkdirSync(join(dir, "golden"));
    expect(await against()).toContain("--prod https://shop.example.com");
    put("migration.json", { ...state(), round: 3 });
    put("golden/context.json", {});
    expect(await against()).toContain(`--golden ${join(dir, "golden")}`);
    // `--golden` refuses a run of a page the recording lacks: live production then, never no reading.
    put("migration.json", { ...state(), round: 4, golden: { pages: ["/"] } });
    expect(await against()).toContain("--prod https://shop.example.com");
    put("migration.json", { ...state(), round: 5, golden: { pages: ["/", "/c/"] } });
    expect(await against()).toContain(`--golden ${join(dir, "golden")}`);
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

  it("is inconclusive when the closing run of a hosted candidate judged no perf check", async () => {
    const x = deps({
      run: () => report([], PAGES, [{ name: "web-vitals-mobile", status: "inconclusive" }]),
    });
    const v = await runVerification({ dir }, x.d);
    expect(v.status).toBe("inconclusive");
    expect(v.unmeasured.map((u) => u.what)).toEqual(["perf"]);
    expect(v.perf).toBeUndefined();
  });

  it("a dev server is not timed: said, and the round is still judged", async () => {
    const state = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    put("migration.json", {
      ...state,
      parity: { ...state.parity, preview: "http://localhost:5173" },
    });
    const x = deps({
      run: () => report([], PAGES, [{ name: "web-vitals-mobile", status: "inconclusive" }]),
    });
    const v = await runVerification({ dir }, x.d);
    expect(v.status).toBe("passed");
    expect(v.unfiled).toEqual([{ what: "perf", reason: expect.stringContaining("dev server") }]);
    expect(v.perf).toBeUndefined();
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

  it("a group the closing run judged on no page is a hole, never a pass", async () => {
    const noSeo = () => {
      const id = report();
      const at = join(dir, `runs/${id}/report.json`);
      const r = JSON.parse(readFileSync(at, "utf8"));
      r.checks = r.checks.filter((c: { name: string }) => c.name !== "meta-seo-parity");
      writeFileSync(at, JSON.stringify(r));
      return id;
    };
    const v = await runVerification({ dir }, deps({ run: noSeo }).d);
    expect(v.status).toBe("inconclusive");
    expect(JSON.stringify(v.unmeasured)).toContain("judged nothing of");
    expect(JSON.stringify(v.unmeasured)).toContain("(seo)");
  });

  it("says which pages fell, and the router's round takes them", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => ({
      ...{ id: `d${i}`, severity: "high", category: "visual", page: "/c", check: "dom" },
      summary: `finding ${i}`,
    }));
    const v = await runVerification({ dir }, deps({ run: () => report(eight) }).d);
    expect(v.status).toBe("failed");
    expect(v.fell).toMatchObject([{ page: "/c", score: expect.any(Number), target: 90 }]);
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

  it("a round inconclusive only for perf is measured again, and passes on a run that judged it", async () => {
    const first = deps({
      run: () => report([], PAGES, [{ name: "web-vitals-mobile", status: "inconclusive" }]),
    });
    const v = await runVerification({ dir }, first.d);
    expect(v.status).toBe("inconclusive");
    expect(v.unmeasured.map((u) => u.what)).toEqual(["perf"]);
    // Not the round's score: a run with no perf reading is not declared.
    expect(readEvents(dir).filter((e) => e.type === "source-run")).toHaveLength(0);
    const then = deps();
    expect((await runVerification({ dir }, then.d)).status).toBe("passed");
    expect([...first.verbs(), ...then.verbs()].filter((x) => x === "run --cand")).toHaveLength(2);
  });

  describe("a closing run with no perf reading", () => {
    const NO_PERF = [{ name: "web-vitals-mobile", status: "inconclusive" }];
    const eight = Array.from({ length: 8 }, (_, i) => ({
      ...{ id: `d${i}`, severity: "high", category: "visual", page: "/c", check: "dom" },
      summary: `finding ${i}`,
    }));
    const declared = () =>
      readEvents(dir)
        .filter((e) => e.type === "source-run" && e.source === "measure")
        .map((e) => e.runId);

    it("still fails the round on a page below target, says perf was not measured, and is final", async () => {
      const x = deps({ run: () => report(eight, PAGES, NO_PERF) });
      const v = await runVerification({ dir }, x.d);
      expect(v).toMatchObject({
        ...{ status: "failed", fell: [{ page: "/c", target: 90 }] },
        unmeasured: [{ what: "perf" }],
      });
      expect(v.perf).toBeUndefined();
      expect(x.verbs()).toEqual(["run --cand", "plan audit"]);
      expect(nextAfterVerification(v)).toMatchObject({
        ...{ do: "round", round: 3, pages: ["/c"] },
        reason: expect.stringContaining("not measured: perf"),
      });
      expect(declared()).toEqual([v.runId]);
      const again = deps();
      expect(await runVerification({ dir }, again.d)).toEqual(v);
      expect(again.called).toHaveLength(0);

      // The next round measures again, and this run is no baseline for its perf.
      put("migration.json", { ...state(), round: 3 });
      const next = deps({ run: () => report([vitals()]) });
      const v3 = await runVerification({ dir }, next.d);
      expect(next.verbs()).toContain("run --cand");
      expect(v3.runId).not.toBe(v.runId);
      expect(v3.perf).toEqual({ against: null, findings: 1, new: 1 });
    });

    it("the hunt and the router take that round as ended: its pages go back", async () => {
      put("migration.json", {
        ...state(),
        autonomy: {
          ...{ mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
          contract: { huntMinutes: 0 },
        },
      });
      emitEvent(dir, "verify-round-start", { key: "r2:m1" });
      await verifyRound({ dir }, deps({ run: () => report(eight, PAGES, NO_PERF) }).d);
      const s = loadRunInput(dir, { now: Date.now() }).verification;
      expect(s?.next).toMatchObject({ do: "round", round: 3, pages: ["/c"] });
      expect(s?.fell).toMatchObject([{ page: "/c" }]);
      const sum = readEvents(dir).find((e) => e.type === "round-summary");
      expect(sum?.sources).toContainEqual({ id: "measure", ran: true, found: 8 });
      expect(sum?.sources).toContainEqual({ id: "performance", ran: false });
      expect(sum?.deferred).toContainEqual({
        ...{ item: "perf", reason: expect.stringContaining("not measured") },
      });
    });

    it("alone, everything read from it is read again from the next run", async () => {
      await runVerification({ dir }, deps({ run: () => report([], PAGES, NO_PERF) }).d);
      expect(declared()).toEqual([]);
      const x = deps({ run: () => report([vitals()]) }, ready([["cards", "fail"]]));
      const v = await runVerification({ dir }, x.d);
      // Neither the old readiness nor the old "nothing to file" stands for the new run; the audit does.
      expect(x.verbs()).toEqual(["run --cand", "qa file"]);
      expect(v).toMatchObject({ status: "failed", failing: ["cards"], cards: ["lcp-worse"] });
      expect(declared()).toEqual([v.runId]);
    });

    it("over the whole site, an earlier round's score is not read as this one's", async () => {
      const score = ready([
        ["components", "pass"],
        ["score", "fail"],
      ]);
      const x = deps({ run: () => report([], PAGES, NO_PERF) }, score);
      const v = await runVerification({ dir, milestone: null }, x.d);
      expect(v).toMatchObject({ status: "inconclusive", failing: [] });
      const then = await runVerification({ dir, milestone: null }, deps({}, score).d);
      expect(then).toMatchObject({ status: "failed", failing: ["score"] });
    });

    it("over the whole site, its own score below target fails the round", async () => {
      put("migration.json", { ...state(), parity: { ...state().parity, target: 99 } });
      const score = ready([
        ["components", "pass"],
        ["score", "fail"],
      ]);
      const x = deps({ run: () => report([], PAGES, NO_PERF) }, score);
      const v = await runVerification({ dir, milestone: null }, x.d);
      expect(v).toMatchObject({ status: "failed", fell: [], failing: ["score"] });
      expect(v.unmeasured).toMatchObject([{ what: "perf" }]);
      expect(declared()).toEqual([v.runId]);
    });
  });

  it("a late round of a long run still sends its pages back: the rounds are each page's", async () => {
    put("migration.json", { ...state(), round: 40 });
    const v = await runVerification({ dir }, deps({ run: () => report([vitals()]) }).d);
    expect(v.budget).toEqual({ fixRounds: 3, left: true });
    expect(nextAfterVerification(v)).toMatchObject({ do: "round", round: 41, pages: ["/"] });
  });

  it("does not verify again when the page it sends back has no round left", async () => {
    for (const round of [0, 1, 2]) {
      const id = `c-${round}`;
      emitEvent(dir, "step-start", { id, step: "file-findings", page: "/", round });
      emitEvent(dir, "step-stop", { id, step: "file-findings", page: "/", outcome: "ok" });
    }
    const v = await runVerification({ dir }, deps({ run: () => report([vitals()]) }).d);
    expect(v.budget).toEqual({ fixRounds: 3, left: false });
  });

  it("does not loop past the fix-round budget: a person decides", async () => {
    put("migration.json", { ...state(), round: 3 });
    for (const round of [0, 1, 2])
      emitEvent(dir, "verify-end", { key: `r${round}:m1`, round, milestone: "m1", status: "failed" });
    const v = await runVerification({ dir }, deps({ run: () => report([vitals()]) }).d);
    expect(v.budget).toEqual({ fixRounds: 3, left: false });
    expect(nextAfterVerification(v)).toMatchObject({
      do: "ask",
      reason: expect.stringContaining("budget (3) is spent"),
    });
  });
});

describe("the round's hunt and its summary", () => {
  const draft = (over: object = {}) => ({
    ...{ id: "hunt:c:filter:dead", severity: "high", category: "functional", page: "/c" },
    ...{ check: "filter", summary: "Filtro não filtra", verify: "parity probe --cand x" },
    ...over,
  });
  /** A hunter that writes `issues` where the prompt says and answers `result`. */
  function hunter(issues: object[] | null, result: object = { verdict: "findings", tested: 12 }) {
    const prompts: string[] = [];
    const dispatch = async (i: DispatchInput) => {
      prompts.push(i.prompt);
      const at = /issues_path \(.*\): (.*)$/m.exec(i.prompt)?.[1] as string;
      if (issues) writeFileSync(at, JSON.stringify({ issues }));
      return {
        ...{
          status: "done" as const,
          dispatchId: "d-1",
          sessionId: null,
          costUsd: null,
          stepsLost: 0,
        },
        text: `Done.\nPARITY_RESULT: ${JSON.stringify({ ...result, issues_path: ".parity/qa/hunt-round-2.json" })}`,
      };
    };
    return { dispatch, prompts };
  }

  it("dispatches the hunter once, with its deadline, and files its drafts as cards on their pages", async () => {
    const h = hunter([draft(), draft({ id: "hunt:x", page: "/nowhere" })]);
    const x = deps();
    const out = await verifyRound(
      { dir },
      { ...x.d, dispatch: h.dispatch, now: () => Date.parse("2026-12-30T10:00:00Z") },
    );
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("2026-12-30T10:30:00.000Z");
    expect(h.prompts[0]).toContain("plan-audit-round-2.json");
    expect(out.hunt).toMatchObject({
      status: "ran",
      verdict: "findings",
      tested: 12,
      found: 2,
      cards: ["hunt:c:filter:dead"],
    });
    expect(out.hunt?.unfiled).toEqual([{ what: "hunt:x", reason: "on no plan page (/nowhere)" }]);
    expect(state().queue).toMatchObject([{ id: "hunt:c:filter:dead", page: "/c", from: "hunt" }]);
    expect(x.called.find((a) => a[0] === "qa")).toEqual(
      expect.arrayContaining(["--source", "hunt"]),
    );
    // The measured part passed; the hunt's card sends its page back.
    expect(out.verification.status).toBe("passed");
    expect(out.next).toMatchObject({ do: "round", round: 3, pages: ["/c"] });

    // Called again: no hunt twice, no card twice, no second summary.
    const again = await verifyRound({ dir }, { ...deps().d, dispatch: h.dispatch });
    expect(h.prompts).toHaveLength(1);
    expect(again.hunt).toEqual(out.hunt);
    expect(state().queue).toHaveLength(1);
    expect(readEvents(dir).filter((e) => e.type === "round-summary")).toHaveLength(1);
  });

  it("writes one round summary the hub's screens read, from the records", async () => {
    await verifyRound({ dir }, { ...deps().d, dispatch: hunter([draft()]).dispatch });
    const [sum] = roundSummaries(dir);
    expect(sum).toMatchObject({
      ...{ round: 2, from: "event", score: 98, cardsOpened: 1 },
      hunt: { tested: 12, found: 1, filed: 1 },
    });
    expect(sum?.sources).toEqual([
      { id: "measure", ran: true, found: 0 },
      { id: "hunt", ran: true, found: 1 },
      { id: "performance", ran: true, found: 0 },
      { id: "benchmark", ran: false },
      { id: "qa-sweep", ran: false },
      { id: "drift", ran: false },
    ]);
    expect(sum?.text).toContain("Round 2 verified milestone m1 (2 pages): passed.");
  });

  it("is off at huntMinutes 0, and the summary says so instead of zero findings", async () => {
    put("migration.json", { ...state(), autonomy: { contract: { huntMinutes: 0 } } });
    const h = hunter([]);
    const out = await verifyRound({ dir }, { ...deps().d, dispatch: h.dispatch });
    expect(h.prompts).toHaveLength(0);
    expect(out.hunt).toMatchObject({ status: "off", reason: "autonomy.contract.huntMinutes is 0" });
    const [sum] = roundSummaries(dir);
    expect(sum?.hunt).toBeUndefined();
    expect(sum?.sources?.find((x) => x.id === "hunt")).toEqual({ id: "hunt", ran: false });
    expect(sum?.deferred).toContainEqual({
      item: "hunt",
      reason: "off: autonomy.contract.huntMinutes is 0",
    });
  });

  it.each([
    ["clean having tested nothing", [], { verdict: "clean", tested: 0 }],
    ["findings with no draft written", [], { verdict: "findings", tested: 4 }],
    ["its own inconclusive", null, { verdict: "inconclusive", tested: 3 }],
  ])("reads %s as inconclusive, never as no findings", async (_, issues, result) => {
    const out = await verifyRound(
      { dir },
      { ...deps().d, dispatch: hunter(issues, result).dispatch },
    );
    expect(out.hunt?.status).toBe("inconclusive");
    expect(
      readEvents(dir).filter((e) => e.type === "source-run" && e.source === "hunt"),
    ).toHaveLength(0);
  });

  it("killed after the hunter started, never dispatches it again in that round", async () => {
    await runVerification({ dir }, deps().d);
    emitEvent(dir, "hunt-start", { key: "r2", round: 2 });
    const h = hunter([draft()]);
    const out = await runHunt({ dir }, { ...deps().d, dispatch: h.dispatch });
    expect(h.prompts).toHaveLength(0);
    expect(out).toMatchObject({
      status: "inconclusive",
      reason: expect.stringContaining("not run twice"),
    });
    expect(lastHunt(readEvents(dir), "r2")).toEqual(out);
  });

  it("findings that could not be filed are filed on the next call, never dispatched again, and never advance", async () => {
    const h = hunter([draft()]);
    const first = await verifyRound({ dir }, { ...deps({ file: 1 }).d, dispatch: h.dispatch });
    expect(first.next.do).toBe("ask");
    expect(first.hunt).toMatchObject({ pending: expect.stringContaining("qa file") });
    // No final record: the run router reads this round as not ended, and calls it again.
    expect(lastHunt(readEvents(dir), "r2")).toBeNull();
    expect(readEvents(dir).filter((e) => e.type === "round-summary")).toHaveLength(0);
    expect(state().queue).toHaveLength(0);

    const x = deps();
    const second = await verifyRound({ dir }, { ...x.d, dispatch: h.dispatch });
    expect(h.prompts).toHaveLength(1);
    expect(x.verbs()).toEqual(["qa file"]);
    expect(second.hunt).toMatchObject({
      status: "ran",
      verdict: "findings",
      tested: 12,
      cards: ["hunt:c:filter:dead"],
    });
    expect(state().queue).toMatchObject([{ id: "hunt:c:filter:dead", from: "hunt" }]);
    expect(second.next).toMatchObject({ do: "round", pages: ["/c"] });
    expect(readEvents(dir).filter((e) => e.type === "round-summary")).toHaveLength(1);
  });

  it("stopped between the measurement and the hunt, hunts on the resume", async () => {
    const stop = new AbortController();
    const x = deps();
    const parity = x.d.parity;
    x.d.parity = async (args, signal) => {
      const r = await parity(args, signal);
      if (args[0] === "plan") stop.abort();
      return r;
    };
    const h = hunter([draft()]);
    const first = await verifyRound({ dir, signal: stop.signal }, { ...x.d, dispatch: h.dispatch });
    expect(first.verification.status).toBe("passed");
    expect(h.prompts).toHaveLength(0);
    expect(first.next.do).not.toBe("advance");
    expect(readEvents(dir).filter((e) => e.type.startsWith("hunt-"))).toHaveLength(0);

    const out = await verifyRound({ dir }, { ...deps().d, dispatch: h.dispatch });
    expect(h.prompts).toHaveLength(1);
    expect(out.hunt).toMatchObject({ status: "ran", cards: ["hunt:c:filter:dead"] });
  });

  it("does not hunt a round whose measurement is inconclusive", async () => {
    const h = hunter([draft()]);
    const out = await verifyRound(
      { dir },
      { ...deps({ run: () => report([], ["/"]) }).d, dispatch: h.dispatch },
    );
    expect(h.prompts).toHaveLength(0);
    expect(out).toMatchObject({ hunt: null, next: { do: "ask" } });
    expect(readEvents(dir).filter((e) => e.type === "round-summary")).toHaveLength(0);
  });
});

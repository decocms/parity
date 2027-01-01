import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readinessCommand } from "../../src/commands/readiness.ts";
import { loadMilestones } from "../../src/commands/milestones.ts";
import { milestonesReport } from "../../src/hub/milestones.ts";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import { initChecklist, recordItem } from "../../src/qa/checklist.ts";
import { standaloneGate } from "../../src/qa/readiness.ts";
import { ITEM_IDS, PROFILES, type QaProfileId } from "../../src/qa/profiles.ts";
import { JUDGED } from "../helpers/page-groups.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
const STEP = (flow: string, name: string, status = "ok") => ({
  flow,
  side: "cand",
  steps: [{ name, status }],
});
const both = (path: string, prod = "prod.example", cand = "cand.example") =>
  [
    ["prod", prod],
    ["cand", cand],
  ].map(([side, host]) => ({
    flow: "pages",
    side,
    viewport: "desktop",
    pages: [{ url: `https://${host}${path}`, status: 200 }],
  }));
const ALL_FLOWS = [
  STEP("login", "verify-account-area"),
  STEP("checkout", "select-payment"),
  STEP("purchase-journey", "add-to-cart"),
  ...both("/"),
];
const NOW = new Date("2026-12-17T00:00:00Z");

describe("standalone readiness (qa.json)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const get = (r: ReturnType<typeof readiness>, id: string) => r.items.find((i) => i.id === id);
  const qa = (over: Record<string, unknown> = {}) =>
    json(join(dir, "qa.json"), {
      version: 1,
      profile: "fresh-to-tanstack",
      prodUrl: "https://prod.example",
      candUrl: "https://cand.example",
      site: { kind: "commerce", evidence: "stated by the owner (--site)" },
      pages: ["/"],
      target: 90,
      createdAt: "2026-12-01T00:00:00Z",
      ...over,
    });
  /**
   * A paired report, as `parity run` writes it WITHOUT `--pages`: the flows' captures and no
   * `pagePairs` (run.ts writes those only for explicit pages). Pass `pagePairs` to model a `--pages`
   * run. (This fixture used to derive `pagePairs` from the captures, a shape no plain `parity run`
   * writes, and hid that readiness ignored every run without `--pages`.)
   */
  const report = (
    id: string,
    over: Record<string, unknown> = {},
    out = join(dir, "parity-output"),
  ) => {
    const r: Record<string, unknown> = {
      timestamp: id,
      prodUrl: "https://prod.example",
      candUrl: "https://cand.example",
      flows: ["login"],
      viewports: ["desktop"],
      verdict: { status: "pass", score: 95 },
      issues: [],
      checks: [{ name: "web-vitals", status: "pass", issues: [] }],
      flowCaptures: [STEP("login", "verify-account-area"), ...both("/")],
      ...over,
    };
    json(join(out, "runs", id, "report.json"), r);
  };
  /**
   * A single-site report, exactly as `parity e2e` / `parity sweep` write it: `mode`, `url`, the
   * crawl's `pages`, `allIssues` and `totals` — and NO `verdict`, NO `issues`, NO prodUrl/candUrl.
   * (These fixtures used to extend the paired report, and hid that readiness read `issues`/`verdict`
   * a single-site report never has.) `issues` in `over` is a shorthand for `allIssues`.
   */
  const single = (id: string, over: Record<string, unknown> = {}, out = join(dir, "parity-output")) => {
    const { issues, prodUrl: _p, candUrl: _c, ...rest } = over;
    const url = String(rest.url ?? "https://cand.example");
    const allIssues = "allIssues" in rest ? rest.allIssues : (issues ?? []);
    json(join(out, "runs", id, "report.json"), {
      runId: id,
      timestamp: id,
      mode: "e2e",
      url,
      flows: [],
      viewports: ["desktop"],
      pages: [{ pageKey: "/::desktop", url: `${url.replace(/\/$/, "")}/`, status: 200, issues: [] }],
      totals: { pages: 1, issues: Array.isArray(allIssues) ? allIssues.length : 0, critical: 0, high: 0, medium: 0, low: 0 },
      flowCaptures: [],
      ...rest,
      allIssues,
    });
  };
  const sweep = (id: string, over: Record<string, unknown> = {}) =>
    single(id, { mode: "sweep", flows: ["adversarial"], ...over });
  const read = (o = {}) => readiness(dir, { now: NOW, ...o });

  beforeEach(() => {
    tmp = makeTmpDir("qa-readiness-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  it("judges from qa.json and the runs alone, with a reason on every item that is not a pass", () => {
    qa();
    report("2026-12-10T00:00:00Z");
    const r = read();
    expect(r.items.length).toBeGreaterThanOrEqual(5); // a floor: the scan must not be empty
    expect(r.standalone).toMatchObject({ profile: "fresh-to-tanstack", site: "commerce" });
    expect(get(r, "score")).toMatchObject({ status: "pass" });
    expect(get(r, "score")?.detail).toContain("95 de meta 90");
    expect(get(r, "cards")).toMatchObject({ status: "pass" });
    expect(get(r, "cards")?.detail).toContain("provisória");
    expect(get(r, "login")).toMatchObject({ status: "pass" });
    expect(get(r, "coverage")).toMatchObject({ status: "pass" });
    expect(get(r, "perf")).toMatchObject({ status: "pass" });
    // never exercised: unknown, not pass
    for (const id of ["checkout", "purchase-journey", "qa-sweep"])
      expect(get(r, id)?.status, id).toBe("unknown");
    for (const i of r.items)
      if (i.status !== "pass") expect(i.detail.length, i.id).toBeGreaterThan(10);
    expect(r.ready).toBe(false);
    expect(readinessExit(r)).toBe(2);
  });

  it("is ready when everything the profile applies to passes, and lists what it left out", () => {
    qa();
    report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
    sweep("2026-12-11T00:00:00Z", { issues: [{ id: "i1", severity: "low", summary: "x" }] });
    const r = read();
    expect(r.items.filter((i) => i.status !== "pass")).toEqual([]);
    expect(r.ready).toBe(true);
    expect(readinessExit(r)).toBe(0);
    // the five items only an orchestrator can feed are listed, with a reason, and are not items
    const ex = r.excluded ?? [];
    expect(ex.map((x) => x.id).sort()).toEqual([
      "components",
      "drift",
      "questions",
      "route-unenforced",
      "site-index",
    ]);
    for (const x of ex) {
      expect(r.items.map((i) => i.id)).not.toContain(x.id);
      expect(x.reason.length).toBeGreaterThan(10);
    }
  });

  describe("only this site's runs count", () => {
    it("FALSE POSITIVE guard: a clean, newer run of another store passes nothing here", () => {
      qa();
      // this site: login fails, a high finding, a sweep with a medium finding
      report("2026-12-10T00:00:00Z", {
        issues: [{ id: "h", severity: "high", summary: "pdp price missing", page: "/" }],
        flowCaptures: [STEP("login", "verify-account-area", "failed"), ...both("/")],
      });
      sweep("2026-12-10T01:00:00Z", {
        issues: [{ id: "m", severity: "medium", summary: "broken filter" }],
      });
      // another store, later, all green: must not be read
      const other = {
        prodUrl: "https://other.example",
        candUrl: "https://other-cand.example",
        flowCaptures: [...ALL_FLOWS, ...both("/", "other.example", "other-cand.example")],
      };
      report("2026-12-11T00:00:00Z", other);
      sweep("2026-12-11T01:00:00Z", { url: "https://other-cand.example" });
      const r = read();
      expect(get(r, "cards")).toMatchObject({ status: "fail" });
      expect(get(r, "login")).toMatchObject({ status: "fail" });
      expect(get(r, "qa-sweep")).toMatchObject({ status: "fail" });
      expect(get(r, "checkout")?.status).toBe("unknown"); // only the other store ran it
      expect(r.ready).toBe(false);
    });

    it("a run against this prod but another candidate is not this QA's when qa.json names the candidate", () => {
      qa();
      report("2026-12-10T00:00:00Z", {
        candUrl: "http://localhost:3000",
        flowCaptures: [...ALL_FLOWS, ...both("/", "prod.example", "localhost:3000")],
      });
      const r = read();
      for (const id of ["score", "cards", "login", "checkout", "perf"])
        expect(get(r, id)?.status, id).toBe("unknown");
      expect(get(r, "cards")?.detail).toContain("1 run(s) de outros sites ignorado(s)");
      expect(get(r, "coverage")?.status).toBe("fail"); // nothing of this site compared
    });

    it("FALSE PASS guard: the same hostname on another port is another site (localhost:4000 is not localhost:5000)", () => {
      qa({ prodUrl: "http://localhost:3000", candUrl: "http://localhost:4000" });
      const local = {
        prodUrl: "http://localhost:3000",
        candUrl: "http://localhost:5000",
        flowCaptures: [...ALL_FLOWS, ...both("/", "localhost:3000", "localhost:5000")],
      };
      report("2026-12-10T00:00:00Z", local);
      sweep("2026-12-11T00:00:00Z", { url: "http://localhost:5000" });
      let r = read();
      for (const id of ["score", "cards", "login", "qa-sweep"])
        expect(get(r, id)?.status, id).toBe("unknown");
      // the same runs on the contract's own port are read
      report("2026-12-12T00:00:00Z", { ...local, candUrl: "http://localhost:4000" });
      sweep("2026-12-13T00:00:00Z", { url: "http://localhost:4000" });
      r = read();
      for (const id of ["score", "cards", "login", "qa-sweep"])
        expect(get(r, id)?.status, id).toBe("pass");
    });

    it("www, case and the default port are not a different site (no false unknown)", () => {
      qa({ prodUrl: "https://WWW.Prod.example:443", candUrl: "http://cand.example:80" });
      report("2026-12-10T00:00:00Z", {
        prodUrl: "https://prod.example/",
        candUrl: "https://www.cand.example",
      });
      sweep("2026-12-11T00:00:00Z", { url: "https://Cand.example:443/" });
      const r = read();
      expect(get(r, "score")).toMatchObject({ status: "pass" });
      expect(get(r, "login")?.status).toBe("pass");
      expect(get(r, "qa-sweep")?.status).toBe("pass");
    });

    it("FALSE PASS guard: a stray events.jsonl naming a partial run does not make its score the record", () => {
      qa({ pages: ["/", "/a", "/b"] }); // the contract lists 3 pages; the run visited 1
      report("2026-12-10T00:00:00Z", { partial: true });
      writeFileSync(
        join(dir, "events.jsonl"),
        `${JSON.stringify({ type: "round-summary", runId: "2026-12-10T00:00:00Z", score: 95, ts: "2026-12-10T01:00:00Z" })}\n`,
      );
      const r = read();
      expect(get(r, "score")?.status).toBe("unknown");
      expect(r.ready).toBe(false);
    });

    it("without a candidate in qa.json, a single-site sweep cannot be tied to it: unknown, with the fix", () => {
      qa({ candUrl: undefined });
      report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
      sweep("2026-12-11T00:00:00Z");
      const r = read();
      expect(get(r, "login")?.status).toBe("pass"); // paired runs of this prod still count
      expect(get(r, "qa-sweep")).toMatchObject({ status: "unknown" });
      expect(get(r, "qa-sweep")?.detail).toContain("--cand");
    });

    it("FALSE PASS guard: a prod-against-prod run (A/A) is nobody's QA, with or without candUrl in qa.json", () => {
      const aa = {
        candUrl: "https://prod.example",
        flowCaptures: [...ALL_FLOWS, ...both("/", "prod.example", "prod.example")],
      };
      for (const cand of [undefined, "https://cand.example"]) {
        qa({ candUrl: cand });
        report("2026-12-10T00:00:00Z", aa);
        const r = read();
        for (const id of ["score", "cards", "login", "perf"])
          expect(get(r, id)?.status, `${id} ${cand}`).toBe("unknown");
        expect(get(r, "coverage")?.status).toBe("fail");
        expect(r.ready).toBe(false);
      }
    });

    it("a single-site sweep with no pair keeps working next to the A/A guard", () => {
      qa();
      sweep("2026-12-11T00:00:00Z");
      expect(get(read(), "qa-sweep")?.status).toBe("pass");
    });

    it("a sweep of the live site is not a sweep of the candidate", () => {
      qa();
      report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
      sweep("2026-12-11T00:00:00Z", { url: "https://prod.example" });
      expect(get(read(), "qa-sweep")?.status).toBe("unknown");
    });

    it("picks the output dir by this site's newest run, not by anybody's", () => {
      qa();
      report("2026-12-10T00:00:00Z", {}, join(dir, "parity-output"));
      // the parity-output next to .parity has a NEWER run, of another store
      report(
        "2026-12-12T00:00:00Z",
        { prodUrl: "https://other.example", candUrl: "https://other-cand.example" },
        join(tmp.path, "parity-output"),
      );
      const r = read();
      expect(r.standalone?.output).toBe(".parity/parity-output");
      expect(r.standalone?.alsoFound).toBeUndefined();
      expect(get(r, "score")?.status).toBe("pass");
    });
  });

  it("reads runs from whichever output holds this site's newest, and says when it found two", () => {
    qa();
    report("2026-12-10T00:00:00Z", {}, join(tmp.path, "parity-output")); // by hand, next to .parity
    let r = read();
    expect(r.standalone?.output).toBe("parity-output");
    expect(get(r, "score")?.status).toBe("pass");
    report("2026-12-12T00:00:00Z", { verdict: { status: "warn", score: 60 } }); // later, inside .parity
    r = read();
    expect(r.standalone?.output).toBe(".parity/parity-output");
    expect(r.standalone?.alsoFound).toBe("parity-output");
    expect(get(r, "score")).toMatchObject({ status: "fail" });
    // an explicit --output wins
    expect(read({ output: join(tmp.path, "parity-output") }).standalone?.output).toBe(
      "parity-output",
    );
  });

  describe("store versus content", () => {
    it("FALSE POSITIVE guard: a detected 'content' suggestion excludes nothing", () => {
      // A headless store whose home showed no commerce signal: qa init records a suggestion, and the
      // store items must stay, or the store would be `ready` on score and sweep alone.
      qa({
        site: undefined,
        siteSuggestion: {
          kind: "content",
          evidence: "detected from prod.example: no commerce signal on the home page",
        },
      });
      report("2026-12-10T00:00:00Z");
      sweep("2026-12-11T00:00:00Z");
      const r = read();
      for (const id of ["login", "checkout", "purchase-journey"])
        expect(
          r.items.map((i) => i.id),
          id,
        ).toContain(id);
      expect(r.excluded?.map((x) => x.id)).not.toContain("checkout");
      expect(r.standalone?.site).toBeUndefined();
      expect(r.ready).toBe(false); // checkout and the journey never ran
    });

    it("the owner's --site content drops the store-only items, with the evidence as the reason", () => {
      qa({
        profile: "io-to-faststore",
        site: { kind: "content", evidence: "stated by the owner (--site)" },
      });
      report("2026-12-10T00:00:00Z");
      const r = read();
      for (const id of ["login", "checkout", "purchase-journey"]) {
        expect(get(r, id), id).toBeUndefined();
        expect(r.excluded?.find((x) => x.id === id)?.reason).toBe(
          "site de conteúdo: stated by the owner (--site)",
        );
      }
      expect(get(r, "coverage")?.status).toBe("pass");
    });
  });

  it("a sweep or a questions file never passes for being absent", () => {
    qa();
    report("2026-12-10T00:00:00Z");
    // no sweep ran: unknown. (A migration with an empty queue reads "0 findings" here: no queue exists.)
    expect(get(read(), "qa-sweep")).toMatchObject({ status: "unknown" });
    // a sweep that never judged anything is not a clean one either
    // (a sweep killed before its first capture: no page, so its empty list means "saw nothing")
    sweep("2026-12-11T00:00:00Z", { pages: [] });
    expect(get(read(), "qa-sweep")?.status).toBe("unknown");
    sweep("2026-12-12T00:00:00Z", { allIssues: undefined });
    expect(get(read(), "qa-sweep")?.status).toBe("unknown");
    // a sweep with a live finding fails; an inconclusive or accepted one does not count
    sweep("2026-12-13T00:00:00Z", {
      issues: [
        { id: "a", severity: "high", summary: "broken search" },
        { id: "b", severity: "high", summary: "maybe", inconclusive: true },
        { id: "c", severity: "high", summary: "ok", accepted: { note: "n" } },
      ],
    });
    expect(get(read(), "qa-sweep")).toMatchObject({ status: "fail" });
    expect(get(read(), "qa-sweep")?.detail).toContain("1 achado(s)");
    // questions: no profile reads it; it is excluded for all of them, never an item
    expect(PROFILES.length).toBe(5);
    for (const p of PROFILES) {
      qa({ profile: p.id, ...(p.needsProd ? {} : { prodUrl: undefined }) });
      const r = read();
      expect(
        r.items.map((i) => i.id),
        p.id,
      ).not.toContain("questions");
      expect(
        r.excluded?.map((x) => x.id),
        p.id,
      ).toContain("questions");
    }
  });

  describe("cards", () => {
    it("reads the newest run's own findings and treats an unjudged run as unknown", () => {
      qa({ pages: ["/", "/p/x"] });
      report("2026-12-10T00:00:00Z", {
        issues: [{ id: "h", severity: "high", summary: "pdp price missing", page: "/p/x" }],
        flowCaptures: [...both("/"), ...both("/p/x")],
      });
      expect(get(read(), "cards")).toMatchObject({ status: "fail" });
      expect(get(read(), "cards")?.detail).toContain("pdp price missing");
      // scoped to a milestone's pages, a finding elsewhere does not count
      expect(get(read({ pages: ["/"] }), "cards")?.status).toBe("pass");
      report("2026-12-11T00:00:00Z", {
        verdict: undefined,
        flowCaptures: [...both("/"), ...both("/p/x")],
      });
      expect(get(read(), "cards")?.status).toBe("unknown");
    });

    it("a finding with no page is counted in a milestone, never dropped as off-scope", () => {
      qa({ pages: ["/", "/p/x"] });
      report("2026-12-10T00:00:00Z", {
        issues: [
          { id: "h", severity: "critical", summary: "checkout blocked, no page" },
          { id: "l", severity: "high", summary: "pdp price missing", page: "/p/x" },
        ],
        flowCaptures: [...both("/"), ...both("/p/x")],
      });
      const c = get(read({ pages: ["/"] }), "cards");
      expect(c?.status).toBe("fail");
      expect(c?.detail).toContain("1 achado(s)");
      expect(c?.detail).toContain("sem página");
      // an unplaced finding is not the milestone's only blocker either way: with none, it passes
      report("2026-12-11T00:00:00Z", {
        issues: [{ id: "l", severity: "high", summary: "pdp price missing", page: "/p/x" }],
        flowCaptures: [...both("/"), ...both("/p/x")],
      });
      expect(get(read({ pages: ["/"] }), "cards")?.status).toBe("pass");
    });

    it("milestone entries that resolve to no qa.json page are never a pass", () => {
      qa({ pages: ["/"] });
      report("2026-12-10T00:00:00Z", { flowCaptures: both("/") });
      expect(get(read({ pages: ["/"] }), "cards")?.status).toBe("pass");
      expect(get(read({ pages: ["/"] }), "coverage")?.status).toBe("pass");
      const scoped = read({ pages: ["/"], unresolvedPages: ["/cart", "checkout"] });
      const cov = get(scoped, "coverage");
      expect(cov?.status).toBe("fail");
      expect(cov?.detail).toContain("/cart");
      expect(cov?.detail).toContain("checkout");
      expect(get(scoped, "cards")?.status).toBe("unknown");
      expect(scoped.ready).toBe(false);
      // a milestone page that qa.json does not list, passed as a page, is named too
      const cov2 = get(read({ pages: ["/", "/cart"] }), "coverage");
      expect(cov2?.status).toBe("fail");
      expect(cov2?.detail).toContain("/cart");
    });

    it("FALSE POSITIVE guard: a clean newer run of other pages is not the reading of these", () => {
      qa({ pages: ["/", "/p/x"] });
      report("2026-12-10T00:00:00Z", {
        issues: [{ id: "h", severity: "high", summary: "pdp price missing", page: "/p/x" }],
        flowCaptures: [...both("/"), ...both("/p/x")],
      });
      // later spot check of the home only: clean, but it never looked at /p/x
      report("2026-12-11T00:00:00Z", { flowCaptures: both("/") });
      expect(get(read(), "cards")).toMatchObject({ status: "fail" });
      // with only the spot check, there is no reading of the listed pages at all
      qa({ pages: ["/", "/cart"] });
      const c = get(read(), "cards");
      expect(c?.status).toBe("unknown");
      expect(c?.detail).toContain("/cart");
    });
  });

  it("an item the profile turns off is excluded with its reason, and a good run cannot bring it back", () => {
    qa({ profile: "cms-upgrade" });
    report("2026-12-10T00:00:00Z", { flows: ["adversarial"], flowCaptures: ALL_FLOWS });
    const r = read();
    for (const id of ["login", "checkout", "purchase-journey", "qa-sweep"]) {
      expect(get(r, id), id).toBeUndefined();
      expect(r.excluded?.find((x) => x.id === id)?.reason, id).toContain("cms-upgrade");
    }
    expect(get(r, "coverage")?.status).toBe("pass");
    expect(r.ready).toBe(true);
  });

  it("new-site has no score: the item is excluded, not unknown and not pass", () => {
    qa({
      profile: "new-site",
      prodUrl: undefined,
      candUrl: "https://new.example",
      pages: undefined,
    });
    single("2026-12-10T00:00:00Z", {
      url: "https://new.example",
      flowCaptures: [STEP("login", "verify-account-area")],
    });
    const r = read();
    expect(get(r, "score")).toBeUndefined();
    expect(r.excluded?.map((x) => x.id)).toEqual(expect.arrayContaining(["score", "coverage"]));
    expect(get(r, "login")?.status).toBe("pass"); // the single-site run of the candidate is read
    expect(get(r, "perf")?.detail).toContain("critério absoluto");
  });

  it("new-site with no pages in qa.json: a run of any page is not a verdict (cards unknown, never ready)", () => {
    qa({
      profile: "new-site",
      prodUrl: undefined,
      candUrl: "https://new.example",
      pages: undefined,
    });
    const e2e = {
      prodUrl: undefined,
      candUrl: undefined,
      url: "https://new.example",
      mode: "e2e",
      flowCaptures: ALL_FLOWS.slice(0, 3),
    };
    single("2026-12-10T00:00:00Z", {
      ...e2e,
      pages: [{ url: "https://new.example/obscure", status: 200 }],
    });
    sweep("2026-12-11T00:00:00Z", { url: "https://new.example" });
    const r = read();
    expect(get(r, "cards")).toMatchObject({ status: "unknown" });
    expect(get(r, "cards")?.detail).toContain("não lista páginas");
    expect(r.ready).toBe(false);
  });

  it("new-site cards read a single-site run's crawled pages as the pages it visited", () => {
    qa({
      profile: "new-site",
      prodUrl: undefined,
      candUrl: "https://new.example",
      pages: ["/", "/sobre"],
    });
    const e2e = {
      prodUrl: undefined,
      candUrl: undefined,
      url: "https://new.example",
      mode: "e2e",
      flowCaptures: [],
    };
    single("2026-12-10T00:00:00Z", {
      ...e2e,
      pages: [{ url: "https://new.example/", status: 200 }],
    });
    expect(get(read(), "cards")?.status).toBe("unknown"); // /sobre never visited
    single("2026-12-11T00:00:00Z", {
      ...e2e,
      pages: [
        { url: "https://new.example/", status: 200 },
        { url: "https://new.example/sobre/", status: 200 },
      ],
    });
    expect(get(read(), "cards")?.status).toBe("pass");
  });

  describe("platform-change checkout: a human attestation, never a run", () => {
    it("stays unknown whatever the run says, until attested; then the profile can be ready", () => {
      qa({ profile: "platform-change" });
      report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
      sweep("2026-12-11T00:00:00Z");
      let r = read();
      expect(get(r, "checkout")).toMatchObject({ status: "unknown" });
      expect(get(r, "checkout")?.detail).toContain("parity qa attest checkout");
      expect(r.ready).toBe(false);
      expect(readinessExit(r)).toBe(2);
      qa({
        profile: "platform-change",
        attestations: {
          checkout: {
            by: "qa owner",
            at: "2026-12-12T10:00:00Z",
            note: "order placed with Pix on cand.example",
            cand: "cand.example",
          },
        },
      });
      r = read();
      expect(get(r, "checkout")).toMatchObject({ status: "pass", evidence: ".parity/qa.json" });
      expect(get(r, "checkout")?.detail).toContain("qa owner");
      expect(get(r, "checkout")?.detail).toContain("atestado humano");
      expect(r.ready).toBe(true);
    });

    it("an attestation of another candidate, or with none recorded, is unknown, never a pass", () => {
      const att = (over: Record<string, unknown>) => ({
        checkout: {
          by: "qa owner",
          at: "2026-12-12T10:00:00Z",
          note: "order placed with Pix on cand.example",
          ...over,
        },
      });
      report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
      sweep("2026-12-11T00:00:00Z");
      // same candidate (www and the default port do not make another host): honoured
      qa({ profile: "platform-change", attestations: att({ cand: "cand.example" }) });
      expect(get(read(), "checkout")?.status).toBe("pass");
      expect(read().ready).toBe(true);
      // candUrl moved on: the old attestation vouches for a site no longer under test
      qa({
        profile: "platform-change",
        candUrl: "https://other.example",
        attestations: att({ cand: "cand.example" }),
      });
      let r = read();
      expect(get(r, "checkout")?.status).toBe("unknown");
      expect(get(r, "checkout")?.detail).toContain("atestado de outro candidato; refaça qa attest");
      expect(r.ready).toBe(false);
      // another port is another site
      qa({
        profile: "platform-change",
        candUrl: "http://localhost:4000",
        attestations: att({ cand: "localhost:3000" }),
      });
      expect(get(read(), "checkout")?.status).toBe("unknown");
      // no candidate recorded (older file): not valid either
      qa({ profile: "platform-change", attestations: att({}) });
      r = read();
      expect(get(r, "checkout")?.status).toBe("unknown");
      expect(get(r, "checkout")?.detail).toContain("atestado de outro candidato");
      expect(r.ready).toBe(false);
    });

    it("a done checklist item that attests checkout is the same human record", () => {
      qa({ profile: "platform-change" });
      report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
      expect(get(read(), "checkout")?.status).toBe("unknown");
      initChecklist(dir, { sections: ["features"] });
      recordItem(dir, "feature-checkout", { status: "done", by: "qa owner", note: "order placed with Pix on cand.example" });
      const c = get(read(), "checkout");
      expect(c).toMatchObject({ status: "pass", evidence: ".parity/qa/checklist.json" });
      expect(c?.detail).toContain("qa owner");
      // The rest of the checklist is still open: its own item keeps the gate shut.
      expect(get(read(), "qa-checklist")?.status).toBe("unknown");
      // recorded against another candidate: the same rule as `qa attest`, never a pass
      qa({ profile: "platform-change", candUrl: "https://other.example" });
      const moved = get(read(), "checkout");
      expect(moved?.status).toBe("unknown");
      expect(moved?.detail).toContain("atestado de outro candidato");
    });

    it("an attestation for an item a run judges makes qa.json invalid, not a pass", () => {
      qa({ attestations: { login: { by: "xyz", at: "2026-12-12T10:00:00Z", note: "looked fine" } } });
      report("2026-12-10T00:00:00Z", {
        flowCaptures: [STEP("login", "verify-account-area", "failed"), ...both("/")],
      });
      const r = read();
      expect(r.items.map((i) => i.id)).toEqual(["qa.json"]);
      expect(r.items[0]?.detail).toContain("attestations.login");
    });

    it("io-to-faststore judges checkout from the run, with the preview caveat", () => {
      qa({ profile: "io-to-faststore" });
      report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
      expect(get(read(), "checkout")).toMatchObject({ status: "pass" });
      expect(get(read(), "checkout")?.detail).toContain("só no host real");
    });
  });

  describe("score", () => {
    it("has no hidden target and counts only runs against qa.json's prod", () => {
      qa({ target: undefined });
      report("2026-12-10T00:00:00Z");
      expect(get(read(), "score")).toMatchObject({ status: "unknown" });
      expect(get(read(), "score")?.detail).toContain("--target");
      qa();
      // a diagnostic run against some other store, newer: not the score of this site
      report("2026-12-11T00:00:00Z", {
        prodUrl: "https://other.example",
        verdict: { status: "fail", score: 12 },
      });
      expect(get(read(), "score")?.detail).toContain("95 de meta 90");
      // below target fails with the number
      report("2026-12-12T00:00:00Z", { verdict: { status: "warn", score: 70 } });
      expect(get(read(), "score")).toMatchObject({ status: "fail" });
    });

    it("a run that did not compare every listed page is not the score of record", () => {
      qa({ pages: ["/", "/a", "/b"] });
      report("2026-12-10T00:00:00Z", {
        pagePairs: [
          { requested: { prod: "/" } },
          { requested: { prod: "/x" } },
          { requested: { prod: "/y" } },
        ],
        flowCaptures: [],
      });
      expect(get(read(), "score")?.status).toBe("unknown"); // three pages, but not these three
    });

    it("a hand-edited duplicate page (/a and /a/) does not keep the score unknown forever", () => {
      qa({ pages: ["/", "/a", "/a/"] });
      report("2026-12-10T00:00:00Z", {
        pagePairs: [
          { viewport: "desktop", requested: { prod: "/", cand: "/" }, measured: { prod: "/", cand: "/" }, match: true },
          { viewport: "desktop", requested: { prod: "/a", cand: "/a" }, measured: { prod: "/a", cand: "/a" }, match: true },
        ],
        flowCaptures: [...both("/"), ...both("/a")],
      });
      const r = read();
      expect(get(r, "score")).toMatchObject({ status: "pass" });
      expect(get(r, "coverage")).toMatchObject({ status: "pass" });
      expect(get(r, "coverage")?.detail).toContain("2 de 2 páginas"); // two pages, not three
    });
  });

  describe("review findings (real report shapes)", () => {
    it("the only run of the site was cut short: the items say so, not 'no run of this site'", () => {
      qa();
      report("2026-12-10T00:00:00Z", { partial: true, verdict: { status: "inconclusive", score: 0 } });
      const login = get(read(), "login");
      expect(login?.status).toBe("unknown");
      expect(login?.detail).toContain("1 run(s) parcial(is) ignorado(s)");
      expect(login?.detail).not.toContain("nenhum run deste site");
    });

    it("a checkout that ran with every step skipped says what it skipped, not 'never ran' (still unknown)", () => {
      qa();
      report("2026-12-10T00:00:00Z");
      sweep("2026-12-11T00:00:00Z", {
        flowCaptures: [{ flow: "checkout", side: "cand", viewport: "desktop", steps: [
          { name: "seed-cart", status: "skipped", note: "no product in stock" },
          { name: "select-payment", status: "skipped" },
        ] }],
      });
      const c = get(read(), "checkout");
      expect(c?.status).toBe("unknown");
      expect(c?.detail).toContain("todos os passos foram pulados");
      expect(c?.detail).toContain("seed-cart: no product in stock");
      expect(c?.detail).not.toContain("nunca rodou");
    });

    describe("qa-sweep: a sweep that did not finish never reads clean", () => {
      // exactly what engine/flows/index.ts seals a flow with when it hits its deadline
      const TIMED_OUT = { flow: "adversarial", side: "cand", viewport: "desktop", pages: [], steps: [{ step: 0, name: "flow-timeout", status: "failed" }] };

      it("FALSE PASS guard: a flow cut by its timeout and no finding is unknown, naming the flow", () => {
        qa();
        report("2026-12-10T00:00:00Z");
        sweep("2026-12-11T00:00:00Z", { flowCaptures: [TIMED_OUT] });
        const s = get(read(), "qa-sweep");
        expect(s?.status).toBe("unknown");
        expect(s?.detail).toContain("adversarial");
      });

      it("FALSE PASS guard: a post-report probe that ran out its deadline leaves the sweep unfinished", () => {
        qa();
        report("2026-12-10T00:00:00Z");
        sweep("2026-12-11T00:00:00Z", { probesUnfinished: [{ probe: "menuLinks", why: "timeout" }] });
        const s = get(read(), "qa-sweep");
        expect(s?.status).toBe("unknown");
        expect(s?.detail).toContain("sonda menuLinks (timeout)");
      });

      it("a finding still fails a sweep that did not finish: what it found is real", () => {
        qa();
        report("2026-12-10T00:00:00Z");
        sweep("2026-12-11T00:00:00Z", { flowCaptures: [TIMED_OUT], allIssues: [{ id: "s", severity: "critical", summary: "section crashed" }] });
        expect(get(read(), "qa-sweep")).toMatchObject({ status: "fail" });
      });

      it("FALSE PASS guard: a newer sweep the watchdog cut is read as unfinished, not skipped for an older clean one", () => {
        qa();
        report("2026-12-10T00:00:00Z");
        sweep("2026-12-11T00:00:00Z"); // clean and complete
        expect(get(read(), "qa-sweep")?.status).toBe("pass");
        // what e2e.ts writes when its watchdog fires
        sweep("2026-12-12T00:00:00Z", { interrupted: "watchdog: cap de 2400s atingido" });
        const s = get(read(), "qa-sweep");
        expect(s?.status).toBe("unknown");
        expect(s?.detail).toContain("2026-12-12");
        expect(s?.detail).toContain("watchdog");
      });

      it("FALSE PASS guard: a checkout that failed in a sweep the watchdog cut keeps failing (no fallback to an older ok)", () => {
        qa();
        report("2026-12-10T00:00:00Z");
        sweep("2026-12-11T00:00:00Z", { flowCaptures: [STEP("checkout", "select-payment", "ok")] });
        expect(get(read(), "checkout")?.status).toBe("pass");
        sweep("2026-12-12T00:00:00Z", { interrupted: "watchdog: cap de 2400s atingido", flowCaptures: [STEP("checkout", "select-payment", "failed")] });
        expect(get(read(), "checkout")).toMatchObject({ status: "fail" });
        expect(get(read(), "checkout")?.detail).toContain("2026-12-12");
      });
    });

    it("a real single-site sweep (allIssues, no verdict, no issues) is judged: clean passes, a finding fails", () => {
      qa();
      report("2026-12-10T00:00:00Z");
      sweep("2026-12-11T00:00:00Z");
      expect(get(read(), "qa-sweep")).toMatchObject({ status: "pass" });
      sweep("2026-12-12T00:00:00Z", { allIssues: [{ id: "s", severity: "medium", summary: "search returns 500" }] });
      expect(get(read(), "qa-sweep")).toMatchObject({ status: "fail" });
      expect(get(read(), "qa-sweep")?.detail).toContain("search returns 500");
    });

    it("new-site cards read a real e2e report's allIssues", () => {
      qa({ profile: "new-site", prodUrl: undefined, candUrl: "https://new.example", pages: ["/"] });
      single("2026-12-10T00:00:00Z", { url: "https://new.example" });
      expect(get(read(), "cards")?.status).toBe("pass");
      single("2026-12-11T00:00:00Z", { url: "https://new.example", allIssues: [{ id: "x", severity: "high", summary: "checkout button missing" }] });
      expect(get(read(), "cards")).toMatchObject({ status: "fail" });
    });

    it("a plain `parity run` (no --pages, so no pagePairs) is read by score and cards as coverage reads it", () => {
      qa({ pages: ["/"] });
      // exactly what `parity run --prod --cand` writes: homepage captured on both sides, no pagePairs
      report("2026-12-10T00:00:00Z", {
        flows: ["homepage"],
        issues: [{ id: "h", severity: "high", summary: "hero missing on cand", page: "/" }],
        flowCaptures: both("/").map((c) => ({ ...c, flow: "homepage" })),
      });
      const r = read();
      expect(get(r, "coverage")?.status).toBe("pass");
      // the same run: measured, so the score is the run's, and the high finding fails cards
      expect(get(r, "score")).toMatchObject({ status: "pass" });
      expect(get(r, "score")?.detail).toContain("95 de meta 90");
      expect(get(r, "cards")).toMatchObject({ status: "fail" });
      expect(get(r, "cards")?.detail).toContain("hero missing on cand");
      expect(readinessExit(r)).toBe(1);
    });

    it("a page captured on every side but not on every viewport of the run is not compared", () => {
      qa({ pages: ["/"] });
      report("2026-12-10T00:00:00Z", { viewports: ["desktop", "mobile"], flowCaptures: both("/") });
      expect(get(read(), "score")?.status).toBe("unknown");
      expect(get(read(), "cards")?.status).toBe("unknown");
    });

    describe("new-site perf: judged from the single-site report's own Web Vitals", () => {
      const vitals = { lcp: 1800, fcp: 900, cls: 0.02, inp: null, ttfb: 300 };
      const flowsWith = (v: unknown) => [
        { ...STEP("login", "verify-account-area"), viewport: "desktop", pages: [{ url: "https://new.example/", status: 200, vitals: v }] },
        { ...STEP("checkout", "select-payment"), viewport: "desktop", pages: [] },
        { ...STEP("purchase-journey", "add-to-cart"), viewport: "desktop", pages: [] },
      ];
      const newSite = () => qa({ profile: "new-site", prodUrl: undefined, candUrl: "https://new.example", pages: ["/"] });

      it("clean vitals pass, and the profile can be ready", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", { url: "https://new.example", flowCaptures: flowsWith(vitals) });
        const r = read();
        expect(get(r, "perf")).toMatchObject({ status: "pass" });
        expect(r.items.filter((i) => i.status !== "pass")).toEqual([]);
        expect(r.ready).toBe(true);
      });

      it("an audit-vitals finding fails; an inconclusive one does not", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", {
          url: "https://new.example",
          flowCaptures: flowsWith({ ...vitals, lcp: 5200 }),
          allIssues: [
            { id: "v", severity: "high", check: "audit-vitals", category: "performance", summary: "LCP poor em /: 5.2s" },
            { id: "w", severity: "medium", check: "audit-vitals", category: "performance", summary: "maybe", inconclusive: true },
          ],
        });
        expect(get(read(), "perf")).toMatchObject({ status: "fail" });
        expect(get(read(), "perf")?.detail).toContain("LCP poor");
      });

      it("EMPTY READ guard: the collector's seed (cls: 0, nothing else) is no measurement, never a pass", () => {
        newSite();
        // exactly what engine/collect.ts leaves when no load metric fired: cls is seeded to 0
        sweep("2026-12-10T00:00:00Z", { url: "https://new.example", flowCaptures: flowsWith({ lcp: null, fcp: null, cls: 0, inp: null, ttfb: null }) });
        expect(get(read(), "perf")?.status).toBe("unknown");
        expect(get(read(), "perf")?.detail).toContain("LCP");
      });

      it("EMPTY READ guard: an older clean run never stands in for a newer one that measured nothing", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", { url: "https://new.example", flowCaptures: flowsWith(vitals) });
        expect(get(read(), "perf")?.status).toBe("pass");
        sweep("2026-12-11T00:00:00Z", { url: "https://new.example", flowCaptures: flowsWith({ lcp: null, fcp: null, cls: 0, inp: null, ttfb: null }) });
        expect(get(read(), "perf")?.status).toBe("unknown");
        expect(get(read(), "perf")?.detail).toContain("2026-12-11");
      });

      it("EMPTY READ guard: a report with no finding list, or vitals of an error page, is unknown", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", { url: "https://new.example", flowCaptures: flowsWith(vitals), allIssues: undefined });
        expect(get(read(), "perf")?.status).toBe("unknown");
        // what e2e writes for a page that answered 500: the capture, the page, and the navigation finding
        sweep("2026-12-11T00:00:00Z", {
          url: "https://new.example",
          pages: [{ pageKey: "/::desktop", url: "https://new.example/", status: 500, issues: [] }],
          allIssues: [{ id: "n", severity: "critical", check: "audit-navigation", category: "functional", summary: "Navigation respondeu HTTP 500" }],
          flowCaptures: [{ ...STEP("login", "verify-account-area"), viewport: "desktop", pages: [{ url: "https://new.example/", status: 500, vitals }] }],
        });
        expect(get(read(), "perf")?.status).toBe("unknown");
        expect(get(read(), "perf")?.detail).toContain("não registrou LCP");
      });

      it("FALSE PASS guard: another host's LCP (a flow's login on the platform) never stands for the candidate", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", {
          url: "https://new.example",
          flowCaptures: [
            { ...STEP("login", "verify-account-area"), viewport: "desktop", pages: [
              { url: "https://new.example/", status: 200, vitals: { lcp: null, fcp: null, cls: 0, inp: null, ttfb: null } },
              { url: "https://new.example/login", finalUrl: "https://accounts.platform.example/login", status: 200, vitals },
            ] },
          ],
        });
        expect(get(read(), "perf")?.status).toBe("unknown");
        expect(get(read(), "perf")?.detail).toContain("não registrou LCP");
      });

      it("a candidate page with no LCP keeps perf unknown: the count decides, it is not decoration", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", {
          url: "https://new.example",
          flowCaptures: [
            { ...STEP("login", "verify-account-area"), viewport: "desktop", pages: [
              { url: "https://new.example/", status: 200, vitals },
              { url: "https://new.example/p/x", status: 200, vitals: { lcp: null, fcp: null, cls: 0, inp: null, ttfb: null } },
            ] },
          ],
        });
        expect(get(read(), "perf")).toMatchObject({ status: "unknown" });
        expect(get(read(), "perf")?.detail).toContain("1 de 2 página(s)");
        expect(get(read(), "perf")?.detail).toContain("/p/x");
      });

      it("an apex candidate that redirects to www is one site: its pages count", () => {
        newSite();
        sweep("2026-12-10T00:00:00Z", {
          url: "https://new.example",
          flowCaptures: [
            { ...STEP("login", "verify-account-area"), viewport: "desktop", pages: [
              { url: "https://new.example/", finalUrl: "https://www.new.example/", status: 200, vitals },
            ] },
          ],
        });
        expect(get(read(), "perf")).toMatchObject({ status: "pass" });
        expect(get(read(), "perf")?.detail).toContain("1 de 1 página(s)");
      });

      it("vitals measured on a dev server or a LAN host are unknown, never a pass", () => {
        for (const cand of ["http://localhost:3000", "http://192.168.0.12:3000", "http://store.localhost:3000", "http://mybox.local:3000", "http://[fd12::1]:3000"]) {
          qa({ profile: "new-site", prodUrl: undefined, candUrl: cand, pages: ["/"] });
          sweep("2026-12-11T00:00:00Z", {
            url: cand,
            pages: [{ pageKey: "/::desktop", url: `${cand}/`, status: 200, issues: [] }],
            flowCaptures: flowsWith(vitals),
          });
          expect(get(read(), "perf")?.status, cand).toBe("unknown");
          expect(get(read(), "perf")?.detail, cand).toContain("host local");
        }
      });
    });

    it("every profile can reach ready on report shapes its commands really write", () => {
      expect(PROFILES.length).toBe(5); // a floor: the loop must check something
      for (const p of PROFILES) {
        tmp.cleanup();
        tmp = makeTmpDir("qa-readiness-");
        dir = join(tmp.path, ".parity");
        mkdirSync(dir, { recursive: true });
        const attest = { checkout: { by: "qa owner", at: "2026-12-12T10:00:00Z", note: "order placed with Pix on the candidate", cand: "new.example" } };
        if (p.needsProd) {
          qa({ profile: p.id, candUrl: "https://new.example", ...(p.readiness.checkout && typeof p.readiness.checkout === "object" && "attest" in p.readiness.checkout ? { attestations: attest } : {}) });
          report("2026-12-10T00:00:00Z", { candUrl: "https://new.example", flowCaptures: [...ALL_FLOWS.slice(0, 3), ...both("/", "prod.example", "new.example")] });
        } else {
          qa({ profile: p.id, prodUrl: undefined, candUrl: "https://new.example" });
        }
        const flows = [
          { ...STEP("login", "verify-account-area"), viewport: "desktop", pages: [{ url: "https://new.example/", status: 200, vitals: { lcp: 1800, fcp: 900, cls: 0.02, inp: null, ttfb: 300 } }] },
          { ...STEP("checkout", "select-payment"), viewport: "desktop", pages: [] },
          { ...STEP("purchase-journey", "add-to-cart"), viewport: "desktop", pages: [] },
        ];
        sweep("2026-12-11T00:00:00Z", { url: "https://new.example", flowCaptures: flows });
        const r = read();
        expect(r.items.filter((i) => i.status !== "pass"), p.id).toEqual([]);
        expect(r.ready, p.id).toBe(true);
      }
    });

    it("FALSE PASS guard: a paired profile's cards never judge a candidate sweep, however recent", () => {
      qa();
      report("2026-12-10T00:00:00Z", { issues: [{ id: "h", severity: "high", summary: "header missing", page: "/::desktop" }] });
      sweep("2026-12-11T00:00:00Z"); // clean, newer, crawled "/"
      const c = get(read(), "cards");
      expect(c?.status).toBe("fail");
      expect(c?.detail).toContain("header missing");
    });

    it("FALSE PASS guard: a page only one side's flow opened was never compared (score and cards stay unknown)", () => {
      qa({ pages: ["/", "/p/x"] });
      report("2026-12-10T00:00:00Z", {
        flowCaptures: [
          ...both("/"),
          { flow: "purchase-journey", side: "cand", viewport: "desktop", pages: [{ url: "https://cand.example/p/x", status: 200 }] },
        ],
      });
      const r = read();
      expect(get(r, "score")?.status).toBe("unknown");
      expect(get(r, "cards")?.status).toBe("unknown");
      // a pair requested but not measured on both sides (match: false) does not count either
      report("2026-12-11T00:00:00Z", {
        pagePairs: [
          { viewport: "desktop", requested: { prod: "/", cand: "/" }, measured: { prod: "/", cand: "/" }, match: true },
          { viewport: "desktop", requested: { prod: "/p/x", cand: "/p/x" }, measured: { prod: "/p/x", cand: null }, match: false },
        ],
      });
      expect(get(read(), "score")?.status).toBe("unknown");
    });

    it("the hub's defaulted output does not hide this site's runs that live in the other dir", () => {
      qa();
      report("2026-12-10T00:00:00Z", {}, join(dir, "parity-output"));
      // ../parity-output exists (another store's run): the hub's default would read it
      report("2026-12-11T00:00:00Z", { prodUrl: "https://other.example", candUrl: "https://other-cand.example" }, join(tmp.path, "parity-output"));
      const beside = join(tmp.path, "parity-output");
      expect(get(read({ output: beside }), "score")?.status).toBe("unknown"); // the user chose it: honoured
      const hub = read({ output: beside, outputIsDefault: true });
      expect(get(hub, "score")?.status).toBe("pass");
      expect(hub.standalone?.output).toContain(".parity");
    });

    it("www.store.com prod with a store.com candidate is a real pair, and its runs count", () => {
      qa({ prodUrl: "https://www.store.example", candUrl: "https://store.example" });
      report("2026-12-10T00:00:00Z", { prodUrl: "https://www.store.example", candUrl: "https://store.example" });
      expect(get(read(), "score")?.status).toBe("pass");
      // a run of the apex against itself is still prod against prod: read by nothing
      report("2026-12-11T00:00:00Z", { prodUrl: "https://store.example", candUrl: "https://store.example", verdict: { status: "pass", score: 10 } });
      expect(get(read(), "score")?.detail).toContain("95");
    });

    it("the standalone score does not carry the 'not a declared closing measurement' caveat", () => {
      qa();
      report("2026-12-10T00:00:00Z");
      expect(get(read(), "score")?.detail).not.toContain("declarada");
    });
  });

  it("coverage fails (not passes) when qa.json lists no pages", () => {
    qa({ pages: undefined });
    report("2026-12-10T00:00:00Z");
    expect(get(read(), "coverage")).toMatchObject({ status: "fail" });
    expect(get(read(), "coverage")?.detail).toContain("nada comparado");
  });

  describe("an invalid qa.json is reported, never skipped", () => {
    const cases: Array<[string, unknown]> = [
      ["not JSON", "{ nope"],
      [
        "unknown profile",
        {
          version: 1,
          profile: "bogus",
          prodUrl: "https://prod.example",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      [
        "intake-style kind next to the profile",
        {
          version: 1,
          profile: "fresh-to-tanstack",
          kind: "new-site",
          prodUrl: "https://prod.example",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      [
        "a prod profile with no prod",
        { version: 1, profile: "fresh-to-tanstack", createdAt: "2026-12-01T00:00:00Z" },
      ],
      [
        "new-site with a prod",
        {
          version: 1,
          profile: "new-site",
          prodUrl: "https://prod.example",
          candUrl: "https://new.example",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      [
        "cand the same site as prod",
        {
          version: 1,
          profile: "fresh-to-tanstack",
          prodUrl: "https://prod.example",
          candUrl: "https://prod.example/other",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      [
        "cand the same site as prod, spelled with case and a default port",
        {
          version: 1,
          profile: "fresh-to-tanstack",
          prodUrl: "https://prod.example",
          candUrl: "https://Prod.example:443/",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      [
        "a target out of range",
        {
          version: 1,
          profile: "fresh-to-tanstack",
          prodUrl: "https://prod.example",
          target: 140,
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
    ];
    it.each(cases)(
      "%s: one unknown item naming the error, exit 2, not the migration reader",
      (_name, body) => {
        if (typeof body === "string") writeFileSync(join(dir, "qa.json"), body);
        else json(join(dir, "qa.json"), body);
        report("2026-12-10T00:00:00Z", { flowCaptures: ALL_FLOWS });
        const r = read();
        expect(r.items).toHaveLength(1);
        expect(r.items[0]).toMatchObject({
          id: "qa.json",
          status: "unknown",
          evidence: ".parity/qa.json",
        });
        expect(r.items[0]?.detail).toContain("qa.json inválido");
        expect(r.standalone?.error).toBeDefined();
        expect(r.ready).toBe(false);
        expect(readinessExit(r)).toBe(2);
      },
    );
    it("covers the cases listed (a floor)", () => expect(cases.length).toBe(8));
  });

  it("an intake.json is never a QA contract: without qa.json, the migration reader runs as before", () => {
    json(join(dir, "intake.json"), {
      kind: "framework",
      site: { prodUrl: "https://prod.example" },
      qa: { profile: "fresh-to-tanstack" },
    });
    const r = read();
    expect(r.standalone).toBeUndefined();
    expect(r.excluded).toBeUndefined();
  });

  it("an empty reading is never ready", () => {
    qa();
    const r = read();
    expect(r.ready).toBe(false);
    expect(readinessExit(r)).toBe(1); // coverage: nothing compared
    expect(standaloneGate([])).toBe(false);
    expect(standaloneGate([{ id: "score", status: "pass" }])).toBe(false); // no flow judged
    expect(standaloneGate([{ id: "coverage", status: "pass" }])).toBe(false); // no result judged
    expect(
      standaloneGate([
        { id: "score", status: "pass" },
        { id: "coverage", status: "pass" },
      ]),
    ).toBe(true);
    expect(
      standaloneGate([
        { id: "score", status: "pass" },
        { id: "coverage", status: "unknown" },
      ]),
    ).toBe(false);
  });

  it("every profile decides every item: each id is either read or excluded, none vanishes", () => {
    expect(PROFILES.length).toBe(5);
    for (const p of PROFILES) {
      qa({ profile: p.id as QaProfileId, ...(p.needsProd ? {} : { prodUrl: undefined }) });
      const r = read();
      const seen = [...r.items.map((i) => i.id), ...(r.excluded ?? []).map((x) => x.id)];
      expect(new Set(seen).size, p.id).toBe(seen.length);
      expect(seen.sort(), p.id).toEqual([...ITEM_IDS].sort());
    }
  });

  it("a migration.json next to qa.json keeps the migration reader", () => {
    qa();
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const r = read();
    expect(r.standalone).toBeUndefined();
    expect(r.excluded).toBeUndefined();
  });

  it("`readiness --milestone` carries the milestone entries qa.json cannot resolve into the reading", () => {
    qa({ pages: ["/"] });
    report("2026-12-10T00:00:00Z", { flowCaptures: both("/") });
    json(join(dir, "intake.json"), {
      site: { prodUrl: "https://prod.example" },
      scope: { milestones: [{ id: "m1", name: "cart", pages: ["/", "/cart"], flows: ["login"] }] },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = readinessCommand({ dir, json: true, milestone: "m1" });
      const r = JSON.parse(String(log.mock.calls[0]?.[0]));
      const cov = r.items.find((i: { id: string }) => i.id === "coverage");
      expect(cov.status).toBe("fail");
      expect(cov.detail).toContain("/cart");
      expect(r.ready).toBe(false);
      expect(code).not.toBe(0);
    } finally {
      log.mockRestore();
    }
  });

  it("FALSE PASS guard: a milestone target is never met with another store's runs", () => {
    qa({ pages: ["/"] });
    json(join(dir, "intake.json"), {
      site: { prodUrl: "https://prod.example" },
      scope: { milestones: [{ id: "m1", name: "home", pages: ["/"], flows: [], target: 90 }] },
    });
    // the shared output holds only another store's run, which compared "/" cleanly
    report("2026-12-10T00:00:00Z", { checks: JUDGED, prodUrl: "https://other.example", candUrl: "https://other-cand.example" });
    const m = loadMilestones(dir).milestones[0];
    expect(m?.attainment?.complete.measured).toBe(0);
    expect(m?.attainment?.together.runId).toBeNull();
    // this store's own run does count
    report("2026-12-11T00:00:00Z", { checks: JUDGED });
    expect(loadMilestones(dir).milestones[0]?.attainment?.complete.measured).toBe(1);
  });

  it("the hub's milestone reading fails over pages it could not resolve, as the CLI does", () => {
    qa({ pages: ["/"] });
    report("2026-12-10T00:00:00Z", { flowCaptures: both("/") });
    json(join(dir, "intake.json"), {
      site: { prodUrl: "https://prod.example" },
      scope: { milestones: [{ id: "m1", name: "cart", pages: ["/", "/cart"], flows: [] }] },
    });
    const m = milestonesReport(dir).milestones[0];
    expect(m?.missing).toContain("/cart");
    expect(m?.readiness.fail).toBeGreaterThan(0); // coverage names /cart, never a clean subset
    expect(m?.readiness.ready).toBe(false);
  });

  it("milestone entries are normalised like qa.json's pages (/sobre/ is /sobre)", () => {
    qa({ pages: ["/sobre"] });
    json(join(dir, "intake.json"), {
      site: { prodUrl: "https://prod.example" },
      scope: { milestones: [{ id: "m1", name: "sobre", pages: ["/sobre/"], flows: [] }] },
    });
    const r = loadMilestones(dir);
    expect(r.milestones[0]?.resolved).toEqual(["/sobre"]);
    expect(r.milestones[0]?.missing).toEqual([]);
    expect(r.qaPages).toBe(1); // the CLI says what it resolved against, not "nothing resolves"
  });

  it("milestones resolve against qa.json's pages when there is no plan", () => {
    qa({ pages: ["/", "/cart"] });
    json(join(dir, "intake.json"), {
      site: { prodUrl: "https://prod.example" },
      scope: {
        milestones: [{ id: "m1", name: "cart", pages: ["/cart", "checkout"], flows: ["login"] }],
      },
    });
    const m = loadMilestones(dir).milestones[0];
    expect(m?.resolved).toEqual(["/cart"]);
    expect(m?.missing).toEqual(["checkout"]); // a kind needs a plan: reported, not dropped
  });

  describe("real report.json shape: score stability and perf checks", () => {
    // `tests/fixtures/qa/paired-run.report.json` is a report written by the real `parity run`.
    const real = (over: Record<string, unknown> = {}) => ({
      ...JSON.parse(readFileSync(join(__dirname, "../fixtures/qa/paired-run.report.json"), "utf8")),
      ...over,
    });
    const put = (id: string, r: Record<string, unknown>) =>
      json(join(dir, "parity-output", "runs", id, "report.json"), { ...r, id, timestamp: id });
    const verdict = (score: number) => ({ ...real().verdict, status: "pass", score });
    const flipping = [{ name: "http-status-parity", statuses: ["fail", "pass"] }];

    it("score: the run's band is shown, never a verdict (an old report's band inflated by a 0 does not block a 93)", () => {
      qa({ target: 80 });
      put("2026-12-10T00:00:00Z", real({
        verdict: verdict(93),
        scoreBand: { scores: [93, 0], spread: 93, priorRuns: 1, flipping, worthShowing: true },
      }));
      const item = get(read(), "score");
      expect(item?.status).toBe("pass");
      expect(item?.detail).toContain("spread 93");
      expect(item?.detail).toContain("93 de meta 80");
      expect(item?.detail).toContain("http-status-parity");
    });

    it("FALSE BLOCK guard: a migration converging (80, 86, 91 -> 97 vs 95, a check fixed fail -> pass) closes as a pass", () => {
      qa({ target: 95 });
      put("2026-12-10T00:00:00Z", real({
        verdict: verdict(97),
        scoreBand: { scores: [97, 91, 86, 80], spread: 17, priorRuns: 3, flipping: [{ name: "dom-structure", statuses: ["fail", "pass"] }], worthShowing: true },
      }));
      expect(get(read(), "score")).toMatchObject({ status: "pass" });
    });

    it("score: an unstable band that stays above the target is a pass that says so in the detail", () => {
      qa({ target: 80 });
      put("2026-12-10T00:00:00Z", real({
        verdict: verdict(93),
        scoreBand: { scores: [93, 88], spread: 5, priorRuns: 1, flipping, worthShowing: true },
      }));
      const item = get(read(), "score");
      expect(item?.status).toBe("pass");
      expect(item?.detail).toContain("spread 5");
    });

    it("score: a below-target score with a band still fails, band in the detail", () => {
      qa({ target: 95 });
      put("2026-12-10T00:00:00Z", real({
        verdict: verdict(93),
        scoreBand: { scores: [93, 0], spread: 93, priorRuns: 1, flipping, worthShowing: true },
      }));
      expect(get(read(), "score")).toMatchObject({ status: "fail" });
    });

    it("score: a spread with no flipping check (real progress) is shown but does not block", () => {
      qa({ target: 80 });
      put("2026-12-10T00:00:00Z", real({
        verdict: verdict(93),
        scoreBand: { scores: [93, 60], spread: 33, priorRuns: 1, flipping: [], worthShowing: true },
      }));
      const item = get(read(), "score");
      expect(item?.status).toBe("pass");
      expect(item?.detail).toContain("33");
    });

    it("perf: a run whose only vitals check was skipped ('nothing compared') is unknown, never a pass", () => {
      qa();
      put("2026-12-10T00:00:00Z", real()); // web-vitals-mobile skipped; network-summary-delta + cache-coverage pass
      const item = get(read(), "perf");
      expect(item?.status).toBe("unknown");
      expect(item?.detail).toContain("web-vitals-mobile");
      expect(item?.detail).toContain("nothing compared");
      expect(item?.detail).toContain("network-summary-delta");
      expect(item?.detail).toContain("cache-coverage");
      expect(item?.detail).not.toContain("0 regress");
    });

    it("perf: a real vitals check (web-vitals-mobile) that judged pages passes and is named", () => {
      qa();
      const r = real();
      const checks = (r.checks as Array<Record<string, unknown>>).map((c) =>
        c.name === "web-vitals-mobile"
          ? { ...c, status: "pass", summary: "1 página(s) mobile, 0 regressão(ões)", compared: 1, passed: 1 }
          : c.name === "cache-coverage"
            ? { ...c, status: "skipped", summary: "Nenhum dado de network em cand" }
            : c,
      );
      put("2026-12-10T00:00:00Z", { ...r, checks });
      const item = get(read(), "perf");
      expect(item?.status).toBe("pass");
      expect(item?.detail).toContain("julgados: network-summary-delta, web-vitals-mobile");
      expect(item?.detail).toContain("não julgados: cache-coverage");
    });

    it("perf: a newer run that judged only requests/cache does not hide an older clean vitals reading", () => {
      qa();
      const vitalsOk = { name: "web-vitals-mobile", status: "pass", compared: 3, passed: 3, issues: [] };
      const base = real();
      put("2026-12-09T00:00:00Z", real({ checks: [...base.checks.filter((c: { name: string }) => !c.name.startsWith("web-vitals")), vitalsOk] }));
      put("2026-12-10T00:00:00Z", real()); // vitals skipped here; network + cache judged
      const item = get(read(), "perf");
      expect(item?.status).toBe("pass");
      expect(item?.detail).toContain("Web Vitals do run 2026-12-09T00:00:00Z");
    });

    it("perf: vitals measured on a local candidate are not the site that ships: unknown", () => {
      qa({ candUrl: "http://localhost:3000" });
      const vitalsOk = { name: "web-vitals-mobile", status: "pass", compared: 3, passed: 3, issues: [] };
      const base = real();
      put("2026-12-10T00:00:00Z", real({
        candUrl: "http://localhost:3000",
        checks: [...base.checks.filter((c: { name: string }) => !c.name.startsWith("web-vitals")), vitalsOk],
      }));
      const item = get(read(), "perf");
      expect(item?.status).toBe("unknown");
      expect(item?.detail).toContain("candidata local");
    });

    it("perf: a vitals regression still fails", () => {
      qa();
      const r = real();
      const checks = (r.checks as Array<Record<string, unknown>>).map((c) =>
        c.name === "web-vitals-mobile"
          ? { ...c, status: "fail", compared: 1, passed: 0, issues: [{ id: "vitals:/", severity: "high", category: "performance", summary: "LCP" }] }
          : c,
      );
      put("2026-12-10T00:00:00Z", { ...r, checks });
      expect(get(read(), "perf")?.status).toBe("fail");
    });

    it("perf: a non-skipped check with compared 0 is not judged either", () => {
      qa();
      const r = real();
      const checks = (r.checks as Array<Record<string, unknown>>).map((c) =>
        c.name === "network-summary-delta" ? { ...c, compared: 0, passed: 0 } : c.name === "cache-coverage" ? { ...c, status: "skipped" } : c,
      );
      put("2026-12-10T00:00:00Z", { ...r, checks });
      expect(get(read(), "perf")?.status).toBe("unknown");
    });
  });
});

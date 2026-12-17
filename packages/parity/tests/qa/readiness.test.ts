import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMilestones } from "../../src/commands/milestones.ts";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import { standaloneGate } from "../../src/qa/readiness.ts";
import { ITEM_IDS, PROFILES, type QaProfileId } from "../../src/qa/profiles.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
const STEP = (flow: string, name: string, status = "ok") => ({ flow, side: "cand", steps: [{ name, status }] });
const both = (path: string) =>
  ["prod", "cand"].map((side) => ({ flow: "pages", side, viewport: "desktop", pages: [{ url: `https://${side}.example${path}`, status: 200 }] }));
const NOW = new Date("2026-12-17T00:00:00Z");

describe("standalone readiness", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const get = (r: ReturnType<typeof readiness>, id: string) => r.items.find((i) => i.id === id);
  const intake = (qa: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    json(join(dir, "intake.json"), {
      kind: "framework",
      site: { prodUrl: "https://prod.example" },
      scope: { pages: ["/"] },
      qa: { profile: "fresh-to-tanstack", target: 90, createdAt: "2026-12-01T00:00:00Z", ...qa },
      ...over,
    });
  const report = (id: string, over: Record<string, unknown> = {}, out = join(dir, "parity-output")) =>
    json(join(out, "runs", id, "report.json"), {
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
    });
  const read = (o = {}) => readiness(dir, { now: NOW, ...o });

  beforeEach(() => {
    tmp = makeTmpDir("qa-readiness-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  it("judges from the intake and the runs alone, with a reason on every item that is not a pass", () => {
    intake();
    report("2026-12-10T00:00:00Z");
    const r = read();
    expect(r.items.length).toBeGreaterThanOrEqual(5); // a floor: the scan must not be empty
    expect(r.standalone).toMatchObject({ profile: "fresh-to-tanstack" });
    expect(get(r, "score")).toMatchObject({ status: "pass" });
    expect(get(r, "score")?.detail).toContain("95 de meta 90");
    expect(get(r, "cards")).toMatchObject({ status: "pass" });
    expect(get(r, "login")).toMatchObject({ status: "pass" });
    expect(get(r, "coverage")).toMatchObject({ status: "pass" });
    expect(get(r, "perf")).toMatchObject({ status: "pass" });
    // never exercised: unknown, not pass
    for (const id of ["checkout", "purchase-journey", "qa-sweep"]) expect(get(r, id)?.status, id).toBe("unknown");
    for (const i of r.items) if (i.status !== "pass") expect(i.detail.length, i.id).toBeGreaterThan(10);
    expect(r.ready).toBe(false);
    expect(readinessExit(r)).toBe(2);
  });

  it("is ready when everything the profile applies to passes, and lists what it left out", () => {
    intake();
    report("2026-12-10T00:00:00Z", { flowCaptures: [STEP("login", "verify-account-area"), STEP("checkout", "select-payment"), STEP("purchase-journey", "add-to-cart"), ...both("/")] });
    report("2026-12-11T00:00:00Z", { flows: ["adversarial"], mode: "sweep", flowCaptures: [], issues: [{ id: "i1", severity: "low", summary: "x" }] });
    const r = read();
    expect(r.items.filter((i) => i.status !== "pass")).toEqual([]);
    expect(r.ready).toBe(true);
    expect(readinessExit(r)).toBe(0);
    // the five items only an orchestrator can feed are listed, with a reason, and are not items
    const ex = r.excluded ?? [];
    expect(ex.map((x) => x.id).sort()).toEqual(["drift", "questions", "route-unenforced"].concat(["components", "site-index"]).sort());
    for (const x of ex) {
      expect(r.items.map((i) => i.id)).not.toContain(x.id);
      expect(x.reason.length).toBeGreaterThan(10);
    }
  });

  it("a sweep or a questions file never passes for being absent", () => {
    intake();
    report("2026-12-10T00:00:00Z");
    // no sweep ran: unknown. (A migration with an empty queue reads "0 findings" here: no queue exists.)
    expect(get(read(), "qa-sweep")).toMatchObject({ status: "unknown" });
    // a sweep that never judged anything is not a clean one either
    report("2026-12-11T00:00:00Z", { flows: ["adversarial"], verdict: { status: "inconclusive", score: 0 } });
    expect(get(read(), "qa-sweep")?.status).toBe("unknown");
    report("2026-12-12T00:00:00Z", { flows: ["adversarial"], issues: undefined });
    expect(get(read(), "qa-sweep")?.status).toBe("unknown");
    // a sweep with a live finding fails; an inconclusive or accepted one does not count
    report("2026-12-13T00:00:00Z", { flows: ["adversarial"], issues: [{ id: "a", severity: "high", summary: "broken search" }, { id: "b", severity: "high", summary: "maybe", inconclusive: true }, { id: "c", severity: "high", summary: "ok", accepted: { note: "n" } }] });
    expect(get(read(), "qa-sweep")).toMatchObject({ status: "fail" });
    expect(get(read(), "qa-sweep")?.detail).toContain("1 achado(s)");
    // questions: no profile reads it; it is excluded for all of them, never an item
    for (const p of PROFILES) {
      intake({ profile: p.id }, p.needsProd ? {} : { site: {} });
      const r = read();
      expect(r.items.map((i) => i.id), p.id).not.toContain("questions");
      expect(r.excluded?.map((x) => x.id), p.id).toContain("questions");
    }
  });

  it("cards read the newest run's own findings and treat an unjudged run as unknown", () => {
    intake();
    report("2026-12-10T00:00:00Z", { issues: [{ id: "h", severity: "high", summary: "pdp price missing", page: "/p/x" }] });
    expect(get(read(), "cards")).toMatchObject({ status: "fail" });
    expect(get(read(), "cards")?.detail).toContain("pdp price missing");
    // scoped to a milestone's pages, a finding elsewhere does not count
    expect(get(read({ pages: ["/"] }), "cards")?.status).toBe("pass");
    report("2026-12-11T00:00:00Z", { verdict: undefined });
    expect(get(read(), "cards")?.status).toBe("unknown");
  });

  it("an item the profile turns off is excluded with its reason, and a good run cannot bring it back", () => {
    intake({ profile: "cms-upgrade" }, { kind: "framework-upgrade" });
    report("2026-12-10T00:00:00Z", { flows: ["adversarial"], flowCaptures: [STEP("login", "verify-account-area"), STEP("checkout", "select-payment"), STEP("purchase-journey", "add-to-cart"), ...both("/")] });
    const r = read();
    for (const id of ["login", "checkout", "purchase-journey", "qa-sweep"]) {
      expect(get(r, id), id).toBeUndefined();
      expect(r.excluded?.find((x) => x.id === id)?.reason, id).toContain("cms-upgrade");
    }
    expect(get(r, "coverage")?.status).toBe("pass");
    expect(r.ready).toBe(true);
  });

  it("new-site has no score: the item is excluded, not unknown and not pass", () => {
    intake({ profile: "new-site", candUrl: "https://new.example" }, { kind: "new-site", site: {}, scope: {} });
    report("2026-12-10T00:00:00Z", { prodUrl: undefined, candUrl: "https://new.example", flowCaptures: [STEP("login", "verify-account-area")] });
    const r = read();
    expect(get(r, "score")).toBeUndefined();
    expect(r.excluded?.map((x) => x.id)).toEqual(expect.arrayContaining(["score", "coverage"]));
    expect(get(r, "perf")?.detail).toContain("critério absoluto");
  });

  it("a content site drops the store-only items, with the evidence as the reason", () => {
    intake({ profile: "io-to-faststore", site: { kind: "content", evidence: "no commerce signal on the home page" } });
    report("2026-12-10T00:00:00Z", { flowCaptures: [STEP("login", "verify-account-area"), ...both("/")] });
    const r = read();
    for (const id of ["login", "checkout", "purchase-journey"]) {
      expect(get(r, id), id).toBeUndefined();
      expect(r.excluded?.find((x) => x.id === id)?.reason).toBe("site de conteúdo: no commerce signal on the home page");
    }
    expect(get(r, "coverage")?.status).toBe("pass");
  });

  it("platform-change keeps checkout unknown whatever the run says; io-to-faststore flags the preview caveat", () => {
    intake({ profile: "platform-change" }, { kind: "commerce-backend-swap" });
    report("2026-12-10T00:00:00Z", { flowCaptures: [STEP("checkout", "select-payment"), ...both("/")] });
    expect(get(read(), "checkout")).toMatchObject({ status: "unknown" });
    intake({ profile: "io-to-faststore" }, { kind: "storefront-replatform" });
    expect(get(read(), "checkout")).toMatchObject({ status: "pass" });
    expect(get(read(), "checkout")?.detail).toContain("só no host real");
  });

  it("the score has no hidden target and counts only runs against the intake's prod", () => {
    intake({ target: undefined });
    report("2026-12-10T00:00:00Z");
    expect(get(read(), "score")).toMatchObject({ status: "unknown" });
    expect(get(read(), "score")?.detail).toContain("--target");
    intake();
    // a diagnostic run against some other store, newer: not the score of this site
    report("2026-12-11T00:00:00Z", { prodUrl: "https://other.example", verdict: { status: "fail", score: 12 } });
    expect(get(read(), "score")?.detail).toContain("95 de meta 90");
    // below target fails with the number
    report("2026-12-12T00:00:00Z", { verdict: { status: "warn", score: 70 } });
    expect(get(read(), "score")).toMatchObject({ status: "fail" });
  });

  it("a run that compared fewer pages than the intake lists is not the score of record", () => {
    intake({}, { scope: { pages: ["/", "/a", "/b"] } });
    report("2026-12-10T00:00:00Z", { pagePairs: [{ requested: { prod: "/" } }] });
    expect(get(read(), "score")?.status).toBe("unknown");
  });

  it("coverage fails (not passes) when the intake lists no pages", () => {
    intake({}, { scope: {} });
    report("2026-12-10T00:00:00Z");
    expect(get(read(), "coverage")).toMatchObject({ status: "fail" });
    expect(get(read(), "coverage")?.detail).toContain("nada comparado");
  });

  it("reads runs from whichever output holds the newest, and says when it found two", () => {
    intake();
    report("2026-12-10T00:00:00Z", {}, join(tmp.path, "parity-output")); // by hand, from the repo root
    let r = read();
    expect(r.standalone?.output).toBe("parity-output");
    expect(get(r, "score")?.status).toBe("pass");
    report("2026-12-12T00:00:00Z", { verdict: { status: "warn", score: 60 } }); // later, inside .parity
    r = read();
    expect(r.standalone?.output).toBe(".parity/parity-output");
    expect(r.standalone?.alsoFound).toBe("parity-output");
    expect(get(r, "score")).toMatchObject({ status: "fail" });
    // an explicit --output wins
    expect(read({ output: join(tmp.path, "parity-output") }).standalone?.output).toBe("parity-output");
  });

  it("an empty reading is never ready", () => {
    intake();
    const r = read();
    expect(r.ready).toBe(false);
    expect(readinessExit(r)).toBe(1); // coverage: nothing compared
    expect(standaloneGate([])).toBe(false);
    expect(standaloneGate([{ id: "score", status: "pass" }])).toBe(false); // no flow judged
    expect(standaloneGate([{ id: "coverage", status: "pass" }])).toBe(false); // no result judged
    expect(standaloneGate([{ id: "score", status: "pass" }, { id: "coverage", status: "pass" }])).toBe(true);
    expect(standaloneGate([{ id: "score", status: "pass" }, { id: "coverage", status: "unknown" }])).toBe(false);
  });

  it("every profile decides every item: each id is either read or excluded, none vanishes", () => {
    for (const p of PROFILES) {
      intake({ profile: p.id as QaProfileId }, p.needsProd ? {} : { site: {} });
      const r = read();
      const seen = [...r.items.map((i) => i.id), ...(r.excluded ?? []).map((x) => x.id)];
      expect(new Set(seen).size, p.id).toBe(seen.length);
      expect(seen.sort(), p.id).toEqual([...ITEM_IDS].sort());
    }
  });

  it("a migration.json next to the intake keeps the migration reader", () => {
    intake();
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const r = read();
    expect(r.standalone).toBeUndefined();
    expect(r.excluded).toBeUndefined();
  });

  it("milestones resolve against the intake's pages when there is no plan", () => {
    intake({}, { scope: { pages: ["/", "/cart"], milestones: [{ id: "m1", name: "cart", pages: ["/cart", "checkout"], flows: ["login"] }] } });
    const m = loadMilestones(dir).milestones[0];
    expect(m?.resolved).toEqual(["/cart"]);
    expect(m?.missing).toEqual(["checkout"]); // a kind needs a plan: reported, not dropped
  });
});

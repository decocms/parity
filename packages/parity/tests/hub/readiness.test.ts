import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import { coverageWaivers, loadCoverage, waiveCoverage } from "../../src/migrate/coverage.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { requestBudget } from "../../src/hub/data.ts";
import { JUDGED } from "../helpers/page-groups.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
const status = (r: ReturnType<typeof readiness>, id: string) => r.items.find((i) => i.id === id)?.status;

const LOGIN_OK = [
  { flow: "login", side: "cand", steps: [{ name: "verify-account-area", status: "ok" }] },
  { flow: "checkout", side: "cand", steps: [{ name: "select-payment", status: "ok" }] },
];
/** A page captured on `sides` at one viewport: what coverage reads. */
const both = (path: string, sides = ["prod", "cand"]) =>
  sides.map((side) => ({ flow: "pages", side, viewport: "desktop", pages: [{ url: `https://${side}.example${path}`, status: 200 }] }));

/** One run report with the shapes the readiness items read. */
const run = (dir: string, id: string, over: Record<string, unknown> = {}) =>
  json(join(dir, "parity-output", "runs", id, "report.json"), {
    timestamp: id,
    flows: ["login"],
    viewports: ["desktop"],
    verdict: { status: "pass", score: 98 },
    checks: [...JUDGED, { name: "web-vitals", status: "pass", issues: [] }],
    flowCaptures: LOGIN_OK,
    ...over,
  });

describe("readiness", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("readiness-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  it("FALSE PASS guard: a checkout that failed in a sweep its watchdog cut keeps failing (no fallback to an older ok run)", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const sweepReport = (id: string, status: string, over: Record<string, unknown> = {}) =>
      json(join(dir, "parity-output", "runs", id, "report.json"), {
        runId: id,
        timestamp: id,
        mode: "sweep",
        url: "https://cand.example",
        flows: ["checkout", "adversarial"],
        pages: [{ url: "https://cand.example/", status: 200, issues: [] }],
        allIssues: [],
        flowCaptures: [{ flow: "checkout", side: "cand", steps: [{ name: "select-payment", status }] }],
        ...over,
      });
    sweepReport("2026-01-01T00-00-00-000Z", "ok");
    expect(status(readiness(dir), "checkout")).toBe("pass");
    // e2e.ts marks a watchdog cut as `interrupted`, never `partial`: the report stays readable
    sweepReport("2026-01-02T00-00-00-000Z", "failed", { interrupted: "watchdog: cap de 2400s atingido" });
    expect(status(readiness(dir), "checkout")).toBe("fail");
  });

  it("FALSE PASS guard: in a migration, a sweep that did not finish with no open card is unknown, not pass", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const sweepRun = (id: string, over: Record<string, unknown>) =>
      json(join(dir, "parity-output", "runs", id, "report.json"), {
        runId: id,
        timestamp: id,
        mode: "sweep",
        url: "https://cand.example",
        flows: ["adversarial"],
        pages: [{ url: "https://cand.example/", status: 200, issues: [] }],
        allIssues: [],
        flowCaptures: [],
        ...over,
      });
    sweepRun("2026-01-01T00-00-00-000Z", {});
    expect(status(readiness(dir), "qa-sweep")).toBe("pass"); // a finished sweep, empty queue: as before
    sweepRun("2026-01-02T00-00-00-000Z", { probesUnfinished: [{ probe: "menuLinks", why: "timeout" }] });
    const item = readiness(dir).items.find((i) => i.id === "qa-sweep");
    expect(item?.status).toBe("unknown");
    expect(item?.detail).toContain("sonda menuLinks (timeout)");
    // an open sweep card still fails it, finished or not
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [{ id: "c", title: "sweep: footer", status: "todo", severity: "medium", from: "sweep" }] });
    expect(status(readiness(dir), "qa-sweep")).toBe("fail");
  });

  it("in a migration, a checkout that ran with every step skipped says so; still unknown (only the detail changed)", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    run(dir, "2026-01-01T00-00-00-000Z", {
      flowCaptures: [{ flow: "checkout", side: "cand", steps: [{ name: "seed-cart", status: "skipped", note: "no product in stock" }] }],
    });
    const c = readiness(dir).items.find((i) => i.id === "checkout");
    expect(c?.status).toBe("unknown");
    expect(c?.detail).toContain("todos os passos foram pulados");
  });

  it("migration perf with the real check names: a run judging only requests/cache is unknown; a judged web-vitals-mobile passes", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const checks = (vitals: Record<string, unknown>) => [
      { name: "network-summary-delta", status: "pass", compared: 2, passed: 2, issues: [] },
      { name: "cache-coverage", status: "pass", issues: [] },
      { name: "web-vitals-mobile", ...vitals, issues: [] },
    ];
    run(dir, "2026-01-01T00-00-00-000Z", { checks: checks({ status: "skipped", summary: "nothing compared" }) });
    expect(status(readiness(dir), "perf")).toBe("unknown");
    run(dir, "2026-01-02T00-00-00-000Z", { checks: checks({ status: "pass", compared: 2, passed: 2 }) });
    expect(status(readiness(dir), "perf")).toBe("pass");
  });

  it("FALSE PASS guard: in a migration, clean vitals from another candidate or an A/A run do not vouch for the current pair", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const checks = (vitals: Record<string, unknown>) => [
      { name: "network-summary-delta", status: "pass", compared: 2, passed: 2, issues: [] },
      { name: "web-vitals-mobile", ...vitals, issues: [] },
    ];
    const ok = { status: "pass", compared: 2, passed: 2 };
    const skipped = { status: "skipped", summary: "nothing compared" };
    run(dir, "2026-01-01T00-00-00-000Z", { prodUrl: "https://prod.example", candUrl: "https://old-preview.example", checks: checks(ok) });
    run(dir, "2026-01-02T00-00-00-000Z", { prodUrl: "https://prod.example", candUrl: "https://prod.example", checks: checks(ok) });
    run(dir, "2026-01-03T00-00-00-000Z", { prodUrl: "https://prod.example", candUrl: "https://cand.example", checks: checks(skipped) });
    expect(status(readiness(dir), "perf")).toBe("unknown");
    // the same pair judging vitals is what passes
    run(dir, "2026-01-04T00-00-00-000Z", { prodUrl: "https://prod.example", candUrl: "https://cand.example", checks: checks(ok) });
    expect(status(readiness(dir), "perf")).toBe("pass");
  });

  it("a merge the route policy never judged shows as a failing item with the real note, and only then", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const log = (...e: object[]) => writeFileSync(join(dir, "events.jsonl"), e.map((x) => `${JSON.stringify({ ts: "2026-11-18T12:00:00Z", ...x })}\n`).join(""));
    const item = () => readiness(dir).items.find((i) => i.id === "route-unenforced");
    expect(item()).toBeUndefined();
    const un = { type: "route-check-unenforced", pr: 117, note: "no diff to read" };
    log(un); // attempted, not merged: nothing entered yet
    expect(item()).toBeUndefined();
    log(un, { type: "pr-merged", pr: 117 });
    expect(item()?.status).toBe("fail");
    expect(item()?.detail).toContain("#117 (no diff to read)");
    // a later ok route-check for the same PR clears it; one for another PR does not
    log(un, { type: "pr-merged", pr: 117 }, { type: "route-check", pr: "118", verdict: "ok" });
    expect(item()).toBeDefined();
    log(un, { type: "pr-merged", pr: 117 }, { type: "route-check", pr: "117", verdict: "ok" });
    expect(item()).toBeUndefined();
  });

  it("empty queue and no measurement is NOT ready, and never reads as a pass", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const r = readiness(dir);
    expect(r.ready).toBe(false);
    expect(r.items.length).toBeGreaterThanOrEqual(10); // a floor: the scan must not be empty
    expect(status(r, "score")).toBe("unknown");
    expect(status(r, "login")).toBe("unknown");
    expect(status(r, "checkout")).toBe("unknown");
    expect(status(r, "site-index")).toBe("unknown");
    // No plan pages is "nothing compared", which the coverage rule makes a failure (#810), so the
    // empty store now exits 1 (not ready) rather than 2: still never a pass.
    expect(status(r, "coverage")).toBe("fail");
    expect(readinessExit(r)).toBe(1);
  });

  it("a loop run that never exercised login leaves login unknown, not ok", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    run(dir, "2026-01-02", { flowCaptures: [] });
    expect(status(readiness(dir), "login")).toBe("unknown");
  });

  it("a failing score or open high card fails with the number and a link", () => {
    json(join(dir, "migration.json"), {
      parity: { target: 97 },
      queue: [{ id: "c1", title: "cart broken", status: "todo", severity: "high" }, { id: "c2", title: "x", status: "done", severity: "critical" }],
    });
    run(dir, "2026-01-02", { verdict: { status: "warn", score: 90 } });
    const r = readiness(dir);
    expect(status(r, "score")).toBe("fail");
    expect(r.items.find((i) => i.id === "score")?.detail).toContain("90 de meta 97");
    expect(r.items.find((i) => i.id === "cards")).toMatchObject({ status: "fail", link: "card:c1" });
    expect(readinessExit(r)).toBe(1);
  });

  it("a newest run that died before writing its verdict reads as unknown, not a crash", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 } });
    run(dir, "2026-01-01", { verdict: { status: "pass", score: 99 } });
    // Real migrations leave these behind: report.json written, process killed before the verdict.
    run(dir, "2026-01-02", { verdict: undefined, prodUrl: "https://prod.example.com", candUrl: "http://localhost:3000" });
    const r = readiness(dir);
    const score = r.items.find((i) => i.id === "score");
    expect(score?.status).toBe("unknown");
    expect(score?.detail).toContain("não tem veredito");
    // and the older run's 99 does not stand in for a measurement that never finished
    expect(score?.detail).not.toContain("99");
  });

  it("all green is ready", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, source: { kind: "repo" }, queue: [{ id: "c1", title: "t", status: "done", severity: "high" }] });
    run(dir, "2026-01-02", { flowCaptures: [...LOGIN_OK, ...both("/")] });
    run(dir, "2026-01-03", { flows: ["adversarial"], flowCaptures: [] });
    // A plan with no pages used to pass here; an empty inventory is "nothing compared" now (#810).
    json(join(dir, "migration-plan.json"), {
      components: [{ name: "Header", scope: "global", status: "done", verified: { verdict: "pass", page: "/" } }],
      pages: [{ path: "/", kind: "home" }],
    });
    json(join(dir, "site-index.json"), { version: 1, prod: "x", queue: ["/"], pages: { "/": { sections: [] } }, unreadable: {}, complete: true, legacyCandidates: [], components: {} });
    writeFileSync(join(dir, "source-drift-abc1234.md"), "# drift\n");
    const r = readiness(dir);
    expect(r.items.filter((i) => i.status !== "pass")).toEqual([]);
    expect(r.ready).toBe(true);
    expect(readinessExit(r)).toBe(0);

    // From a store that is otherwise ready, so only the cutover reading can move the exit code.
    const gate = readiness(dir, { cutover: true });
    expect([readinessExit(gate), typeof gate.cutoverNote]).toEqual([0, "string"]);
    json(join(dir, "migration.json"), { ...JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")), goLiveNotes: ["check the tag"] });
    expect(readinessExit(readiness(dir))).toBe(0);
    expect(readinessExit(readiness(dir, { cutover: true }))).toBe(2);
  });

  it("a page with a group under its target fails the score item, whatever the site's own number is", () => {
    // An old state: only the one number, which is the visual target.
    json(join(dir, "migration.json"), { parity: { target: 95 }, queue: [] });
    json(join(dir, "migration-plan.json"), { components: [], pages: [{ path: "/", kind: "home" }] });
    const score = () => readiness(dir).items.find((i) => i.id === "score");
    run(dir, "2026-01-02", { flowCaptures: both("/") });
    expect(score()).toMatchObject({ status: "pass" });
    const seo = { id: "m", page: "/::desktop", severity: "low", category: "seo", check: "meta-seo-parity", summary: "x" };
    run(dir, "2026-01-03", { flowCaptures: both("/"), issues: [seo] });
    expect(score()).toMatchObject({ status: "fail" });
    expect(score()?.detail).toMatch(/1 página\(s\) abaixo da meta: \/ \(Visual 100 · Funcionamento 100 · SEO 9\d de 100\)/);
  });

  it("undecided legacy candidates and open questions fail", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    json(join(dir, "migration-plan.json"), { components: [{ name: "Old", status: "pending" }], pages: [] });
    json(join(dir, "site-index.json"), { version: 1, prod: "x", queue: ["/"], pages: { "/": { sections: [] } }, unreadable: {}, complete: true, legacyCandidates: ["Old"], components: {} });
    writeFileSync(join(dir, "questions.jsonl"), `${JSON.stringify({ id: "q1", status: "open", question: "?" })}\n`);
    const r = readiness(dir);
    expect(status(r, "site-index")).toBe("fail");
    expect(status(r, "questions")).toBe("fail");
  });
});

describe("readiness: coverage (#810)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const PAGES = ["/", "/c/shoes", "/p/sku", "/about"];
  const item = () => readiness(dir).items.find((i) => i.id === "coverage");
  const plan = (pages = PAGES) => json(join(dir, "migration-plan.json"), { components: [], pages: pages.map((path) => ({ path, kind: "other" })) });
  const state = (over: Record<string, unknown> = {}) => json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [], ...over });
  beforeEach(() => {
    tmp = makeTmpDir("readiness-cov-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    state();
  });
  afterEach(() => tmp.cleanup());

  it("an empty inventory fails as nothing compared, never passes", () => {
    plan([]);
    expect(item()).toMatchObject({ status: "fail" });
    expect(item()?.detail).toContain("nada comparado");
  });

  it("no run report read fails as nothing compared and names where it looked", () => {
    plan();
    expect(item()?.status).toBe("fail");
    expect(item()?.detail).toMatch(/^nada comparado: nenhum relatório de run desta prod foi lido \(0 em \S*parity-output\/runs, 0 em \S*\.parity\/runs\)$/);
    // The screen says it in words by this code; the sentence with the paths stays behind "Ver o motivo técnico".
    expect(item()?.code).toBe("no-runs");
  });

  it("runs under .parity/runs count, and the score reads the newest run with a verdict wherever it is", () => {
    plan();
    run(dir, "2026-01-01T00-00-00-000Z", { timestamp: "2026-01-01T00:00:00.000Z", verdict: { status: "pass", score: 80 }, flowCaptures: PAGES.flatMap((p) => both(p)) });
    const nested = (id: string, ts: string, over: Record<string, unknown>) =>
      json(join(dir, "runs", "round-2", "runs", id, "report.json"), { timestamp: ts, viewports: ["desktop"], ...over });
    nested("2026-01-02T00-00-00-000Z", "2026-01-02T00:00:00.000Z", { verdict: { status: "pass", score: 98 }, flowCaptures: [] });
    // newer still, but a sweep: no verdict, so never "the last measurement"
    nested("2026-01-03T00-00-00-000Z", "2026-01-03T00:00:00.000Z", { runId: "s", mode: "sweep", url: "https://prod.example", pages: [] });
    const score = readiness(dir).items.find((i) => i.id === "score");
    expect(score).toMatchObject({ status: "pass", link: "run:2026-01-02T00-00-00-000Z" });
    expect(item()?.detail).toMatch(/de 3 relatório\(s\) de run \(1 em \S*parity-output\/runs, 2 em \S*\.parity\/runs\)$/);
  });

  it("a partial page fails with why; all covered passes with the count it judged", () => {
    plan();
    run(dir, "r1", { flowCaptures: [...both("/"), ...both("/c/shoes"), ...both("/p/sku", ["prod"]), ...both("/about")] });
    expect(item()?.status).toBe("fail");
    expect(item()?.detail).toContain("1 de 4 página(s) sem cobertura: /p/sku (só prod)");
    expect(item()?.link).toBe("page:/p/sku");
    run(dir, "r2", { flowCaptures: PAGES.flatMap((p) => both(p)) });
    expect(item()?.status).toBe("pass");
    // the count it judged, and where it read it: two reports, both under <output>/runs
    expect(item()?.detail).toMatch(/^4 de 4 páginas cobertas nos dois lados · de 2 relatório\(s\) de run \(2 em \S*parity-output\/runs\)$/);
  });

  it("a waived page unblocks, is listed as waived and never counted as covered", () => {
    plan();
    run(dir, "r1", { flowCaptures: ["/", "/c/shoes", "/about"].flatMap((p) => both(p)) });
    expect(item()?.detail).toContain("/p/sku (nunca comparada)");
    waiveCoverage(dir, "/p/sku/", { why: "retired on prod next week", delegated: false, by: "cli" });
    expect(item()?.status).toBe("pass");
    expect(item()?.detail).toMatch(/^3 de 4 páginas cobertas nos dois lados · 1 dispensada\(s\) pelo dono · de 1 relatório/);
    const c = loadCoverage(dir);
    expect(c.pages).toMatchObject({ total: 4, covered: 3, partial: 0, unseen: 0, waived: 1 });
    expect(c.pages.rows.find((r) => r.path === "/p/sku")).toMatchObject({ state: "unseen", waived: { why: "retired on prod next week", delegated: false } });
    // recorded both ways, and the event alone is enough: the orchestrator rewrites migration.json whole
    const st = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    expect(st.decisions).toEqual([expect.objectContaining({ surface: "coverage", decision: "waive", page: "/p/sku", delegated: false })]);
    state();
    expect(item()?.status).toBe("pass");
  });

  it("an agent may waive only under a delegated contract, and is then recorded delegated", () => {
    plan();
    expect(() => waiveCoverage(dir, "/about", { why: "x", delegated: true, by: "orchestrator" })).toThrow(/refused/);
    expect(coverageWaivers(dir).size).toBe(0);
    expect(() => waiveCoverage(dir, "/about", { why: " ", delegated: false, by: "cli" })).toThrow(/reason/);
    expect(() => waiveCoverage(dir, "/nope", { why: "x", delegated: false, by: "cli" })).toThrow(/no plan page/);
    state({ autonomy: { decisions: "delegated" } });
    waiveCoverage(dir, "/about", { why: "prod 404s it", delegated: true, by: "orchestrator" });
    expect(coverageWaivers(dir).get("/about")).toMatchObject({ delegated: true, by: "orchestrator" });
  });

  it("route coverage is shown, and blocks only when coverage.minRoutes is set and unmet", () => {
    plan(["/"]);
    json(join(dir, "site-index.json"), { version: 1, prod: "x", queue: ["/", "/p/1", "/p/2", "/p/3"], pages: {}, unreadable: {}, complete: true, legacyCandidates: [], components: {} });
    run(dir, "r1", { flowCaptures: both("/") });
    expect(item()).toMatchObject({ status: "pass" });
    expect(item()?.detail).toContain("rotas do mapa: 1 de 4 comparadas");
    state({ coverage: { minRoutes: 0.5 } });
    expect(item()?.status).toBe("fail");
    expect(item()?.detail).toContain("(mínimo 50%)");
    state({ coverage: { minRoutes: 0.25 } });
    expect(item()?.status).toBe("pass");
  });
});

describe("budget request", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("budget-");
    dir = join(tmp.path, ".parity");
    json(join(dir, "migration.json"), { budget: { fixRounds: 10, used: 10 } });
  });
  afterEach(() => tmp.cleanup());

  it("applies the new total at once, and writes the contract's inbox line and the event", () => {
    const r = requestBudget(dir, 14, "mais dois ciclos de perf", "hub");
    expect(r.ok).toBe(true);
    const line = JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim());
    expect(line).toMatchObject({ kind: "budget", fixRounds: 14, reason: "mais dois ciclos de perf", from: "owner", via: "hub" });
    expect(typeof line.text).toBe("string"); // inbox readers drop a line with no text
    const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events).toMatchObject([
      { type: "budget-request", fixRounds: 14, from: "owner", via: "hub" },
      { type: "state-set", key: "budget", by: "owner" },
    ]);
    expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).budget).toEqual({ fixRounds: 14, used: 10 });
  });

  it("refuses a total that is not above the current budget", () => {
    for (const n of [10, 9, 11.5, "12", undefined]) expect(requestBudget(dir, n, "").ok).toBe(false);
  });

  it("no agent-facing tool writes the budget", () => {
    const tools = hubTools({ planDir: dir, output: join(dir, "out") }, "mcp").map((t) => t.name);
    expect(tools).toContain("READINESS");
    expect(tools.filter((n) => /budget/i.test(n))).toEqual([]);
  });
});

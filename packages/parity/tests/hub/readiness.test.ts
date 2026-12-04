import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { requestBudget } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
const status = (r: ReturnType<typeof readiness>, id: string) => r.items.find((i) => i.id === id)?.status;

/** One run report with the shapes the readiness items read. */
const run = (dir: string, id: string, over: Record<string, unknown> = {}) =>
  json(join(dir, "parity-output", "runs", id, "report.json"), {
    timestamp: id,
    flows: ["login"],
    verdict: { status: "pass", score: 98 },
    checks: [{ name: "web-vitals", status: "pass", issues: [] }],
    flowCaptures: [
      { flow: "login", side: "cand", steps: [{ name: "verify-account-area", status: "ok" }] },
      { flow: "checkout", side: "cand", steps: [{ name: "select-payment", status: "ok" }] },
    ],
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
    expect(readinessExit(r)).toBe(2);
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
    run(dir, "2026-01-02", { verdict: undefined });
    const r = readiness(dir);
    const score = r.items.find((i) => i.id === "score");
    expect(score?.status).toBe("unknown");
    expect(score?.detail).toContain("não tem veredito");
    // and the older run's 99 does not stand in for a measurement that never finished
    expect(score?.detail).not.toContain("99");
  });

  it("all green is ready", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, source: { kind: "repo" }, queue: [{ id: "c1", title: "t", status: "done", severity: "high" }] });
    run(dir, "2026-01-02");
    run(dir, "2026-01-03", { flows: ["adversarial"], flowCaptures: [] });
    json(join(dir, "migration-plan.json"), {
      components: [{ name: "Header", scope: "global", status: "done", verified: { verdict: "pass" } }],
      pages: [],
    });
    json(join(dir, "site-index.json"), { version: 1, prod: "x", queue: ["/"], pages: { "/": { sections: [] } }, unreadable: {}, complete: true, legacyCandidates: [], components: {} });
    writeFileSync(join(dir, "source-drift-abc1234.md"), "# drift\n");
    const r = readiness(dir);
    expect(r.items.filter((i) => i.status !== "pass")).toEqual([]);
    expect(r.ready).toBe(true);
    expect(readinessExit(r)).toBe(0);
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

describe("budget request", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("budget-");
    dir = join(tmp.path, ".parity");
    json(join(dir, "migration.json"), { budget: { fixRounds: 10, used: 10 } });
  });
  afterEach(() => tmp.cleanup());

  it("writes the contract's inbox line and the event", () => {
    const r = requestBudget(dir, 14, "mais dois ciclos de perf", "hub");
    expect(r.ok).toBe(true);
    const line = JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim());
    expect(line).toMatchObject({ kind: "budget", fixRounds: 14, reason: "mais dois ciclos de perf", from: "owner", via: "hub" });
    expect(typeof line.text).toBe("string"); // inbox readers drop a line with no text
    const ev = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim());
    expect(ev).toMatchObject({ type: "budget-request", fixRounds: 14, from: "owner", via: "hub" });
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

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readiness } from "../../src/hub/readiness.ts";
import { JUDGED } from "../helpers/page-groups.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * Standalone QA (src/qa/) shares helpers with the migration reader, and a qa.json may sit next to a
 * migration.json. These snapshots were taken from the reader as it was
 * BEFORE `qa/` existed: a migration's items must stay byte-identical, whatever else is on disk.
 */
const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
/** The coverage detail names the temp dir it searched: make it stable. */
const stable = (r: unknown, root: string) => JSON.parse(JSON.stringify(r).replaceAll(root, "<tmp>"));
const NOW = new Date("2026-01-05T00:00:00Z");
const STEPS = (flow: string, name: string, status = "ok") => ({ flow, side: "cand", steps: [{ name, status }] });
const pageBoth = (path: string) =>
  ["prod", "cand"].map((side) => ({ flow: "pages", side, viewport: "desktop", pages: [{ url: `https://${side}.example${path}`, status: 200 }] }));

describe("readiness: a migration is judged exactly as before", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("readiness-unchanged-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  const report = (id: string, over: Record<string, unknown> = {}) =>
    json(join(dir, "parity-output", "runs", id, "report.json"), {
      timestamp: id,
      prodUrl: "https://prod.example",
      candUrl: "https://cand.example",
      flows: ["login"],
      viewports: ["desktop"],
      verdict: { status: "pass", score: 98 },
      checks: [...JUDGED, { name: "web-vitals", status: "pass", issues: [] }],
      flowCaptures: [STEPS("login", "verify-account-area"), STEPS("checkout", "select-payment"), STEPS("purchase-journey", "add-to-cart"), ...pageBoth("/")],
      ...over,
    });

  it("a busy migration (cards, sweep, perf, questions, plan, index, drift)", () => {
    json(join(dir, "migration.json"), {
      parity: { target: 97 },
      source: { kind: "repo" },
      queue: [
        { id: "c1", title: "cart broken", status: "todo", severity: "high", page: "/" },
        { id: "c2", title: "sweep: footer link", status: "todo", severity: "low", from: "sweep" },
        { id: "c3", title: "lcp regression", status: "in_review", severity: "medium", kind: "perf" },
      ],
    });
    report("2026-01-02T00:00:00Z", { verdict: { status: "warn", score: 90 } });
    report("2026-01-03T00:00:00Z", { flows: ["adversarial"], flowCaptures: [] });
    json(join(dir, "migration-plan.json"), {
      url: "https://prod.example",
      components: [{ name: "Header", scope: "global", status: "done", verified: { verdict: "pass", page: "/" } }, { name: "Old", status: "pending" }],
      pages: [{ path: "/", kind: "home", components: ["Header"] }, { path: "/about", kind: "other" }],
    });
    json(join(dir, "site-index.json"), { version: 1, prod: "https://prod.example", queue: ["/", "/about"], pages: { "/": { sections: [] } }, unreadable: {}, complete: true, legacyCandidates: ["Old"], components: {} });
    writeFileSync(join(dir, "questions.jsonl"), `${JSON.stringify({ id: "q1", status: "open", question: "?" })}\n`);
    writeFileSync(join(dir, "source-drift-abc1234.md"), "# drift\n");
    expect(stable(readiness(dir, { now: NOW }), tmp.path)).toMatchSnapshot();
  });

  it("a milestone-scoped reading", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [{ id: "c1", title: "t", status: "todo", severity: "high", page: "/cart" }] });
    report("2026-01-02T00:00:00Z");
    json(join(dir, "migration-plan.json"), { url: "https://prod.example", components: [], pages: [{ path: "/", kind: "home" }, { path: "/cart", kind: "cart" }] });
    expect(stable(readiness(dir, { now: NOW, pages: ["/", "/cart"], flows: ["purchase-journey", "checkout"] }), tmp.path)).toMatchSnapshot();
  });

  it("an empty migration", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    expect(stable(readiness(dir, { now: NOW }), tmp.path)).toMatchSnapshot();
  });

  it("a qa.json, valid or not, does not move a migration to standalone mode", () => {
    json(join(dir, "migration.json"), { parity: { target: 97 }, queue: [] });
    const before = stable(readiness(dir, { now: NOW }), tmp.path);
    for (const qa of [
      { version: 1, profile: "cms-upgrade", prodUrl: "https://prod.example", createdAt: "2026-01-01T00:00:00Z" },
      { profile: "nope" },
    ]) {
      json(join(dir, "qa.json"), qa);
      const r = readiness(dir, { now: NOW });
      expect(r.excluded).toBeUndefined();
      expect(r.standalone).toBeUndefined();
      expect(stable(r, tmp.path)).toEqual(before);
    }
  });
});

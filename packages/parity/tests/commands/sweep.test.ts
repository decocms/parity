import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  annotateTrend,
  buildScheduleJob,
  diffIssues,
  mergeIssues,
  missedFloors,
  selectSweepFlows,
} from "../../src/commands/sweep.ts";
import type { Issue } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const issue = (id: string, over: Partial<Issue> = {}): Issue => ({
  id,
  severity: "medium",
  category: "functional",
  check: "sweep-flows",
  summary: id,
  ...over,
});

describe("selectSweepFlows", () => {
  const creds = { PARITY_LOGIN_EMAIL: "a@b.c", PARITY_LOGIN_PASSWORD: "x" };

  it("base flows + adversarial without credentials; login/account only with them; checkout only when enabled", () => {
    const none = selectSweepFlows({}, {});
    expect(none).not.toContain("login");
    expect(none).not.toContain("account-area");
    expect(none).toContain("adversarial");
    expect(none).not.toContain("checkout");

    const withCreds = selectSweepFlows({}, creds);
    expect(withCreds.indexOf("login")).toBe(withCreds.indexOf("account-area") - 1);

    expect(selectSweepFlows({ checkout: { enabled: true } }, creds)).toContain("checkout");
    expect(selectSweepFlows({ login: { enabled: false } }, creds)).not.toContain("login");
    expect(selectSweepFlows({}, creds, { skipAdversarial: true })).not.toContain("adversarial");
  });
});

describe("diffIssues / mergeIssues", () => {
  it("splits current issues into recurring and new, counts resolved", () => {
    const d = diffIssues([issue("a"), issue("b")], [issue("a"), issue("c")]);
    expect([...d.recurringIds]).toEqual(["a"]);
    expect(d.new).toBe(1);
    expect(d.resolved).toBe(1);
  });

  it("agent issues win on id, dropped ids disappear, new agent issues are added", () => {
    const merged = mergeIssues(
      [issue("a", { severity: "low" }), issue("b")],
      [issue("a", { severity: "high", suggestedFix: "fix it" }), issue("z")],
      new Set(["b"]),
    );
    expect(merged.map((i) => i.id).sort()).toEqual(["a", "z"]);
    expect(merged.find((i) => i.id === "a")).toMatchObject({
      severity: "high",
      suggestedFix: "fix it",
    });
  });
});

describe("annotateTrend", () => {
  function writeRun(out: string, runId: string, report: Record<string, unknown>) {
    const dir = join(out, "runs", runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.json"), JSON.stringify(report));
    return join(dir, "report.json");
  }

  it("marks recurring issues against the previous sweep of the same host only", () => {
    const out = makeTmpDir("sweep-trend-").path;
    writeRun(out, "2026-09-01T06-00-00-000Z", {
      runId: "old",
      mode: "sweep",
      url: "https://shop.example/",
      timestamp: "2026-09-01T06:00:00.000Z",
      allIssues: [issue("a"), issue("gone")],
    });
    // Same host, but an e2e run — must not be the baseline.
    writeRun(out, "2026-09-15T06-00-00-000Z", {
      runId: "e2e",
      mode: "e2e",
      url: "https://shop.example/",
      timestamp: "2026-09-15T06:00:00.000Z",
      allIssues: [issue("x")],
    });
    // Other host — ignored.
    writeRun(out, "2026-09-20T06-00-00-000Z", {
      runId: "other",
      mode: "sweep",
      url: "https://other.example/",
      timestamp: "2026-09-20T06:00:00.000Z",
      allIssues: [issue("a")],
    });
    const current = writeRun(out, "2026-10-01T06-00-00-000Z", {
      runId: "new",
      mode: "sweep",
      url: "https://shop.example/",
      timestamp: "2026-10-01T06:00:00.000Z",
      allIssues: [issue("a"), issue("b")],
    });
    const trend = annotateTrend(out, "2026-10-01T06-00-00-000Z");
    expect(trend).toEqual({
      previousRunId: "2026-09-01T06-00-00-000Z",
      recurring: 1,
      resolved: 1,
      new: 1,
    });
    const written = JSON.parse(readFileSync(current, "utf8")) as {
      allIssues: Issue[];
      trend: unknown;
    };
    expect(written.allIssues.find((i) => i.id === "a")?.recurring).toBe(true);
    expect(written.allIssues.find((i) => i.id === "b")?.recurring).toBeUndefined();
  });

  it("first sweep of a host has a null trend and still writes the report back", () => {
    const out = makeTmpDir("sweep-trend-first-").path;
    writeRun(out, "2026-10-01T06-00-00-000Z", {
      runId: "n",
      mode: "sweep",
      url: "https://new.example/",
      timestamp: "2026-10-01T06:00:00.000Z",
      allIssues: [],
    });
    expect(annotateTrend(out, "2026-10-01T06-00-00-000Z")).toBeNull();
  });
});

describe("buildScheduleJob", () => {
  it("is a monthly k8s cronjob running `parity sweep --board studio --yes`, secrets by reference only", () => {
    const job = buildScheduleJob({
      url: "https://shop.example/",
      org: "acme",
      cron: "0 6 1 * *",
      image: "ghcr.io/decocms/parity:1.2.3",
      repo: "acme/shop",
    });
    expect(job).toMatchObject({
      kind: "cronjob",
      schedule: "0 6 1 * *",
      org: "acme",
      name: "parity-sweep-shop-example",
    });
    const target = job.target as {
      kind: string;
      image: string;
      args: string[];
      secretRefs: string[];
      env: Record<string, string>;
    };
    expect(target.kind).toBe("k8s-job");
    expect(target.args).toEqual([
      "sweep",
      "--url",
      "https://shop.example/",
      "--board",
      "studio",
      "--yes",
      "--json",
      "--repo",
      "acme/shop",
    ]);
    expect(target.secretRefs).toEqual(["parity-sweep-shop-example"]);
    expect(JSON.stringify(job)).not.toMatch(/PASSWORD=|TOKEN=/);
  });
});

describe("missedFloors", () => {
  const cap = (flow: string, steps: [string, string][]) => ({
    flow,
    viewport: "desktop",
    steps: steps.map(([name, status]) => ({ name, status })),
  });

  it("a run that reached every milestone misses nothing", () => {
    expect(
      missedFloors({
        flowCaptures: [
          cap("purchase-journey", [
            ["add-to-cart", "ok"],
            ["select-variant", "ok"],
            ["go-checkout", "ok"],
          ]),
          cap("search", [["submit-results", "ok"]]),
        ],
        allIssues: [],
      }),
    ).toEqual([]);
  });

  it("an out-of-stock store, an empty search and a checkout that never got to Pix are said out loud", () => {
    const missed = missedFloors({
      flowCaptures: [
        cap("purchase-journey", [
          ["select-variant", "skipped"],
          ["add-to-cart", "failed"],
        ]),
        cap("cart-interactions", [["seed-cart", "skipped"]]),
        cap("search", [["submit-results", "ok"]]),
        cap("checkout", [["select-payment", "skipped"]]),
      ],
      allIssues: [
        {
          id: "s",
          severity: "high",
          category: "functional",
          check: "search-results",
          summary: "0",
        },
      ],
    });
    expect(missed).toEqual([
      "adicionar ao carrinho",
      "escolher uma variante",
      "busca com resultado",
      "chegar ao checkout",
      "selecionar Pix",
    ]);
  });

  it("an empty report misses every base floor — nothing tried is not everything passed", () => {
    expect(missedFloors({ flowCaptures: [] })).toHaveLength(4);
  });
});

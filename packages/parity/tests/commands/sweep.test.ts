import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { STORE_PROBES, probeNames } from "../../src/engine/flows/adversarial.ts";
import {
  addProbeFindings,
  annotateTrend,
  applyCardReview,
  buildScheduleJob,
  diffIssues,
  mergeIssues,
  missedFloors,
  normalizeAgentIssue,
  planSweepFlows,
  selectSweepFlows,
  splitFlowsByProfile,
  interruptionOf,
  sweepExitCode,
  withDeadline,
} from "../../src/commands/sweep.ts";
import { watchdogFields } from "../../src/commands/e2e.ts";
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

  it("login/account run by default (the flow brings an account); opt-outs; checkout only when enabled", () => {
    const none = selectSweepFlows({}, {});
    expect(none.indexOf("login")).toBe(none.indexOf("account-area") - 1);
    expect(none).toContain("adversarial");
    expect(selectSweepFlows({ login: { autoAccount: false } }, {})).not.toContain("login");
    expect(selectSweepFlows({ login: { autoAccount: false } }, creds)).toContain("login");
    expect(none).not.toContain("checkout");

    const withCreds = selectSweepFlows({}, creds);
    expect(withCreds.indexOf("login")).toBe(withCreds.indexOf("account-area") - 1);

    expect(selectSweepFlows({ checkout: { enabled: true } }, creds)).toContain("checkout");
    expect(selectSweepFlows({ login: { enabled: false } }, creds)).not.toContain("login");
    expect(selectSweepFlows({}, creds, { skipAdversarial: true })).not.toContain("adversarial");
  });
});

describe("STORE_PROBES", () => {
  it("every name exists in PROBES (a renamed probe would silently stop being filtered)", () => {
    const names = probeNames();
    expect(names.length).toBeGreaterThan(10); // floor: the probe list was actually read
    expect(STORE_PROBES.size).toBeGreaterThan(5);
    for (const p of STORE_PROBES) expect(names, `unknown store probe ${p}`).toContain(p);
  });
});

describe("splitFlowsByProfile", () => {
  const all = selectSweepFlows({ checkout: { enabled: true } }, {});

  it("content site: store flows are skipped WITH a reason, the rest still runs", () => {
    const { run, skipped } = splitFlowsByProfile(all, "content");
    expect(skipped.length).toBeGreaterThan(0); // floor: something was actually skipped
    for (const f of ["plp", "pdp", "purchase-journey", "search", "checkout", "login", "account-area"]) {
      expect(run).not.toContain(f);
      expect(skipped.find((s) => s.flow === f)?.reason).toMatch(/content/);
    }
    expect(run).toEqual(expect.arrayContaining(["homepage", "spa-navigation", "adversarial"]));
    // nothing vanishes unaccounted (adversarial/<probe> entries are probes inside a flow that ran)
    expect(run.length + skipped.filter((s) => !s.flow.includes("/")).length).toBe(all.length);
  });

  it("content site: the adversarial flow stays but its store probes are listed as skipped", () => {
    expect(STORE_PROBES.size).toBeGreaterThan(5); // floor: the set is not empty
    const { skipped } = splitFlowsByProfile(all, "content", "recorded");
    for (const p of STORE_PROBES) {
      expect(skipped.find((s) => s.flow === `adversarial/${p}`)?.reason).toMatch(/recorded/);
    }
    // the probes that apply anywhere are NOT listed
    for (const p of ["path-null-byte", "newsletter-invalid-email", "search-xss"])
      expect(skipped.some((s) => s.flow === `adversarial/${p}`)).toBe(false);
  });

  it("FALSE POSITIVE: a store keeps every flow and reports no skip", () => {
    expect(splitFlowsByProfile(all, "commerce")).toEqual({ run: all, skipped: [] });
  });
});

describe("planSweepFlows: the site kind decides the menu audit and the probes, --flows or not", () => {
  const all = () => selectSweepFlows({ checkout: { enabled: true } }, {});
  const content = { kind: "content", source: "qa.json", evidence: "qa.json site: owner" } as const;
  const store = { kind: "commerce", source: "detected", evidence: "vtexassets" } as const;

  it("explicit --flows on a content site: runs as given, but the menu audit is not a store's and the store probes are listed", () => {
    const p = planSweepFlows("homepage,adversarial", content, all);
    expect(p.flows).toBe("homepage,adversarial");
    // Was `true` whenever --flows was given: a portal's specialty lists were filed as empty categories.
    expect(p.store).toBe(false);
    expect(STORE_PROBES.size).toBeGreaterThan(5);
    for (const probe of STORE_PROBES)
      expect(p.skipped.find((s) => s.flow === `adversarial/${probe}`)?.reason).toMatch(/content \(qa\.json: /);
    // The store halves of the menu and drawer probes are listed too, not silently missing.
    for (const half of ["menu-links/empty-category", "overlays/minicart"])
      expect(p.skipped.some((s) => s.flow === half), half).toBe(true);
  });

  it("default flows on a content site: store flows skipped with the deciding source in the reason", () => {
    const p = planSweepFlows(undefined, content, all);
    expect(p.store).toBe(false);
    expect(p.flows.split(",")).not.toContain("checkout");
    expect(p.skipped.find((s) => s.flow === "checkout")?.reason).toMatch(/qa\.json/);
  });

  it("FALSE POSITIVE: a store runs every flow, keeps every probe and judges the menu as a store's", () => {
    expect(planSweepFlows(undefined, store, all)).toEqual({ flows: all().join(","), skipped: [], store: true });
    expect(planSweepFlows("homepage,adversarial", store, all)).toEqual({ flows: "homepage,adversarial", skipped: [], store: true });
  });

  it("the capability registry narrows a store and beats the kind on a content site", () => {
    const off = { "purchase-journey": { reason: "later milestone", source: "file" as const } };
    const p = planSweepFlows(undefined, store, all, { off, turnedOn: new Set() });
    expect(p.flows.split(",")).toEqual(all().filter((f) => !["purchase-journey", "cart-interactions", "checkout"].includes(f)));
    expect(p.store).toBe(false);
    // Three flows and the two store halves of the probes, all with the capability as the reason.
    expect(p.skipped).toHaveLength(5);
    for (const s of p.skipped) expect(s.reason).toBe("capability purchase-journey is off (later milestone)");
    const on = planSweepFlows(undefined, content, all, { off: {}, turnedOn: new Set(["plp", "pdp"]) });
    expect(on.flows.split(",")).toEqual(expect.arrayContaining(["plp", "pdp"]));
    expect(on.flows.split(",")).not.toContain("purchase-journey");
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
  it("forwards the owner's --profile to the job's sweep, and leaves it out when not given", () => {
    const base = { url: "https://portal.example/", org: "acme", cron: "0 6 1 * *", image: "ghcr.io/decocms/parity:1" };
    const args = (o: object) => (buildScheduleJob({ ...base, ...o }).target as { args: string[] }).args;
    expect(args({ profile: "content" }).join(" ")).toMatch(/--profile content/);
    expect(args({})).not.toContain("--profile");
  });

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

describe("missedFloors on a content site", () => {
  it("floors of skipped store flows are not listed as missed (they were not attempted on purpose)", () => {
    const { skipped } = splitFlowsByProfile(selectSweepFlows({}, {}), "content");
    expect(skipped.length).toBeGreaterThan(0);
    expect(missedFloors({ flowCaptures: [], allIssues: [], flowsSkipped: skipped })).toEqual([]);
  });

  it("FALSE NEGATIVE guard: a store whose cart never filled still lists its floors", () => {
    expect(missedFloors({ flowCaptures: [], allIssues: [], flowsSkipped: [] })).toContain(
      "adicionar ao carrinho",
    );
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

describe("applyCardReview", () => {
  const i = (id: string, summary = id): Issue => ({
    id,
    severity: "high",
    category: "functional",
    check: "c",
    summary,
  });
  it("held cards are said out loud and left for selectIssues to drop; rewrites replace the card", () => {
    const r = applyCardReview([i("a"), i("b"), i("c", "old")], {
      hold: new Map([["b", "sem URL do request que falha"]]),
      issues: [{ ...i("c", "new"), details: "Esperado: 200" }],
    });
    // b stays listed: selectIssues drops its whole card group (see its hold test).
    expect(r.issues.map((x) => [x.id, x.summary])).toEqual([
      ["a", "a"],
      ["b", "b"],
      ["c", "new"],
    ]);
    expect(r.held).toEqual(["retido pela revisão: b — sem URL do request que falha"]);
  });
  it("no review file changes nothing", () => {
    expect(applyCardReview([i("a")], { issues: [], hold: new Map() }).issues).toHaveLength(1);
  });
});

describe("normalizeAgentIssue", () => {
  it("an evidence kind of the agent's own does not cost the file: the path says it, the word stays as label", () => {
    const evidence = [
      { kind: "log", path: "/r/report.json" },
      { kind: "image", path: "/r/home.png", label: "Home" },
      { kind: "trace", path: "/r/t.zip" },
    ];
    expect(normalizeAgentIssue({ evidence })).toEqual({
      evidence: [
        { kind: "console", path: "/r/report.json", label: "log" },
        { kind: "screenshot", path: "/r/home.png", label: "Home" },
        { kind: "trace", path: "/r/t.zip" },
      ],
    });
    // Evidence with no path is still not evidence.
    expect(normalizeAgentIssue({ evidence: [{ kind: "log" }] })).toEqual({
      evidence: [{ kind: "log" }],
    });
  });

  it("accepts the shapes agents actually write: bare evidence paths, steps as an array", () => {
    const n = normalizeAgentIssue({
      id: "x",
      reproduction: ["Open the PDP", "2. Click Lilac"],
      evidence: [
        "screenshots/a.png",
        "specs/b.spec.ts",
        "videos/c.webm",
        { kind: "har", path: "h.har" },
      ],
    }) as { reproduction: string; evidence: { kind: string; path: string }[] };
    expect(n.reproduction).toBe("1. Open the PDP\n2. Click Lilac");
    expect(n.evidence.map((e) => e.kind)).toEqual(["screenshot", "spec", "video", "har"]);
  });
});

describe("mergeIssues with repeated report ids", () => {
  it("keeps the most severe copy, then the first seen — not whichever came last", () => {
    const at = (severity: Issue["severity"], summary: string): Issue => ({
      id: "audit:network:bloat:/::desktop",
      severity,
      category: "performance",
      check: "audit-network",
      summary,
    });
    const merged = mergeIssues(
      [at("medium", "18.9MB"), at("high", "31.9MB"), at("medium", "12MB")],
      [],
      new Set(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.summary).toBe("31.9MB");
  });
});

describe("post-report probes have an end (the sweep that never exited)", () => {
  const never = <T,>() => new Promise<T>(() => {});

  it("withDeadline returns the value, and clears its timer so a finished probe holds nothing open", async () => {
    vi.useFakeTimers();
    try {
      const r = await withDeadline(Promise.resolve([1]), 60_000, [] as number[]);
      expect(r).toEqual({ value: [1], status: "ok" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("withDeadline: a probe that never answers is late; one that throws is failed, never ok", async () => {
    expect(await withDeadline(never<number[]>(), 20, [])).toEqual({ value: [], status: "late" });
    expect(await withDeadline(Promise.reject(new Error("browser closed")), 1_000, [])).toEqual({ value: [], status: "failed" });
  });

  it("a probe stuck forever no longer keeps the sweep from returning: it is named in probesUnfinished", async () => {
    const tmp = makeTmpDir("sweep-probes-");
    try {
      const runDir = join(tmp.path, "run");
      mkdirSync(join(runDir, "screenshots"), { recursive: true });
      const reportJson = join(runDir, "report.json");
      writeFileSync(reportJson, JSON.stringify({ runId: "r", mode: "sweep", url: "https://shop.example", timestamp: "t", allIssues: [], totals: { issues: 0 } }));
      const unfinished = await addProbeFindings("https://shop.example", runDir, reportJson, {} as never, true, undefined, true, null, {
        probes: {
          overlays: async () => [],
          menuLinks: never,
          a11y: async () => {
            throw new Error("browser closed");
          },
        },
        deadlines: { menuLinks: 30 },
      });
      const report = JSON.parse(readFileSync(reportJson, "utf8"));
      const expected = [
        { probe: "menuLinks", why: "timeout" },
        { probe: "a11y", why: "error" },
      ];
      expect(report.probesUnfinished).toEqual(expected);
      expect(unfinished).toEqual(expected);
      // the evidence file is still written (empty), so the sweeper is not left reading a stale one
      expect(JSON.parse(readFileSync(join(runDir, "menu-links.json"), "utf8"))).toEqual([]);
    } finally {
      tmp.cleanup();
    }
  });

  it("FALSE POSITIVE guard: probes that finish leave the report without probesUnfinished", async () => {
    const tmp = makeTmpDir("sweep-probes-");
    try {
      const runDir = join(tmp.path, "run");
      mkdirSync(join(runDir, "screenshots"), { recursive: true });
      const reportJson = join(runDir, "report.json");
      writeFileSync(reportJson, JSON.stringify({ runId: "r", mode: "sweep", url: "https://shop.example", timestamp: "t", allIssues: [] }));
      await addProbeFindings("https://shop.example", runDir, reportJson, {} as never, true, undefined, true, null, {
        probes: { overlays: async () => [], menuLinks: async () => [], a11y: async () => [] },
      });
      expect(JSON.parse(readFileSync(reportJson, "utf8")).probesUnfinished).toBeUndefined();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("an unfinished sweep is said everywhere it is read", () => {
  it("a run its watchdog cut skips the probes, and says so, instead of spending more time", async () => {
    const tmp = makeTmpDir("sweep-probes-");
    try {
      const runDir = join(tmp.path, "run");
      mkdirSync(join(runDir, "screenshots"), { recursive: true });
      const reportJson = join(runDir, "report.json");
      writeFileSync(reportJson, JSON.stringify({ runId: "r", mode: "sweep", url: "https://shop.example", timestamp: "t", allIssues: [], interrupted: "watchdog" }));
      let called = 0;
      const probe = async () => {
        called++;
        return [];
      };
      const unfinished = await addProbeFindings("https://shop.example", runDir, reportJson, {} as never, true, undefined, true, null, {
        probes: { overlays: probe, menuLinks: probe, a11y: probe },
        skip: true,
      });
      expect(called).toBe(0);
      expect(unfinished.map((u) => u.why)).toEqual(["skipped", "skipped", "skipped"]);
    } finally {
      tmp.cleanup();
    }
  });

  it("the trend does not call last sweep's findings 'resolved' when the probe that files them did not finish", () => {
    const tmp = makeTmpDir("sweep-trend-");
    try {
      const write = (id: string, r: Record<string, unknown>) => {
        const d = join(tmp.path, "runs", id);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "report.json"), JSON.stringify({ runId: id, mode: "sweep", url: "https://shop.example", timestamp: id, ...r }));
      };
      write("2026-12-01T00-00-00-000Z", {
        allIssues: [issue("sweep:menu:/x:broken", { check: "menu-links" }), issue("other", { check: "seo" })],
      });
      write("2026-12-02T00-00-00-000Z", { allIssues: [], probesUnfinished: [{ probe: "menuLinks", why: "timeout" }] });
      const t = annotateTrend(tmp.path, "2026-12-02T00-00-00-000Z");
      // `other` was looked for and is gone: resolved. The menu finding was not looked for: not counted.
      expect(t?.resolved).toBe(1);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("sweepExitCode", () => {
  const TIMED_OUT = { flow: "adversarial", side: "cand", viewport: "desktop", pages: [], steps: [{ step: 0, name: "flow-timeout", status: "failed" }] };
  it("an unfinished sweep with nothing failing exits 2, never 0; a failing code stands; a finished clean one is 0", () => {
    expect(sweepExitCode(0, { flowCaptures: [] })).toBe(0);
    expect(sweepExitCode(0, null)).toBe(0);
    expect(sweepExitCode(0, { interrupted: "watchdog" })).toBe(2);
    expect(sweepExitCode(0, { probesUnfinished: [{ probe: "menuLinks", why: "timeout" }] })).toBe(2);
    expect(sweepExitCode(1, { interrupted: "watchdog", probesUnfinished: [{ probe: "a11y", why: "error" }] })).toBe(1);
  });

  it("a flow sealed by its own flow-timeout exits 2 too: the exit code and readiness read one rule", () => {
    expect(sweepExitCode(0, { flowCaptures: [TIMED_OUT] })).toBe(2);
  });
});

describe("trend of a sweep that did not finish", () => {
  const writeRun = (root: string, id: string, r: Record<string, unknown>) => {
    const d = join(root, "runs", id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "report.json"), JSON.stringify({ runId: id, mode: "sweep", url: "https://shop.example", timestamp: id, ...r }));
  };

  it("a cut run counts nothing as resolved, and says why (resolved 0, never an overclaim)", () => {
    const tmp = makeTmpDir("sweep-trend-");
    try {
      writeRun(tmp.path, "2026-12-01T00-00-00-000Z", { allIssues: [issue("crawl-a", { check: "seo" }), issue("crawl-b", { check: "seo" })] });
      writeRun(tmp.path, "2026-12-02T00-00-00-000Z", { allIssues: [], interrupted: "watchdog: cap de 2400s atingido" });
      const t = annotateTrend(tmp.path, "2026-12-02T00-00-00-000Z");
      expect(t?.resolved).toBe(0);
      expect(t?.incomplete).toContain("watchdog");
    } finally {
      tmp.cleanup();
    }
  });

  it("FALSE POSITIVE guard: a sweep that finished still counts what it resolved, with no `incomplete`", () => {
    const tmp = makeTmpDir("sweep-trend-");
    try {
      writeRun(tmp.path, "2026-12-01T00-00-00-000Z", { allIssues: [issue("crawl-a", { check: "seo" })] });
      writeRun(tmp.path, "2026-12-02T00-00-00-000Z", { allIssues: [] });
      const t = annotateTrend(tmp.path, "2026-12-02T00-00-00-000Z");
      expect(t?.resolved).toBe(1);
      expect(t?.incomplete).toBeUndefined();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("the watchdog's mark", () => {
  it("e2e marks a cut run `interrupted`, never `partial` (which would drop its finished flows from every reader)", () => {
    expect(watchdogFields(false, 2_400_000)).toEqual({});
    const f = watchdogFields(true, 2_400_000);
    expect(f).toEqual({ interrupted: "watchdog: cap de 2400s atingido" });
    expect(f).not.toHaveProperty("partial");
  });

  it("the sweep reads that mark back to skip its probes and exit 2", () => {
    expect(interruptionOf({ ...watchdogFields(true, 60_000) })).toBe("watchdog: cap de 60s atingido");
    expect(interruptionOf({ ...watchdogFields(false, 60_000) })).toBeUndefined();
    expect(interruptionOf(null)).toBeUndefined();
    expect(sweepExitCode(0, { ...watchdogFields(true, 60_000) })).toBe(2);
  });
});

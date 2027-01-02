import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planSetPageStatusCommand } from "../../src/commands/plan.ts";
import { watchStep } from "../../src/commands/watch.ts";
import { startOf } from "../../src/hub/dir-lock.ts";
import {
  CLAIM_TTL_MS,
  type MigrationPlan,
  claimRow,
  heartbeat,
  loadPlan,
  mergePlanDecisions,
  releaseRow,
  savePlan,
} from "../../src/migrate/plan.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const T0 = Date.parse("2026-12-01T12:00:00Z");

const makePlan = (): MigrationPlan =>
  ({
    url: "https://shop.example",
    pages: [
      { path: "/", kind: "home", status: "done" },
      { path: "/a", kind: "plp", status: "pending" },
      { path: "/b", kind: "pdp", status: "code" },
    ],
    components: [],
  }) as unknown as MigrationPlan;

const token = (r: ReturnType<typeof claimRow>) => {
  if (!r || r === "held") throw new Error(`expected a claim, got ${r}`);
  return r.token;
};

describe("plan row lease", () => {
  it("a second claim on a live row is held; on an expired row it takes over", () => {
    const plan = makePlan();
    const first = token(claimRow(plan, "/a", "w1", T0));
    expect(claimRow(plan, "/a", "w2", T0 + CLAIM_TTL_MS - 1)).toBe("held");
    const second = token(claimRow(plan, "/a", "w2", T0 + CLAIM_TTL_MS));
    expect(second).not.toBe(first);
    expect(plan.pages[1]?.claim?.by).toBe("w2");
  });

  it("a heartbeat keeps the row live past the original TTL", () => {
    const plan = makePlan();
    const t = token(claimRow(plan, "/a", "w1", T0));
    expect(heartbeat(plan, "/a", t, T0 + 60_000)).toBe("ok");
    expect(claimRow(plan, "/a", "w2", T0 + CLAIM_TTL_MS + 1)).toBe("held");
  });

  it("a heartbeat or release with a stale token is claim-lost and changes nothing", () => {
    const plan = makePlan();
    const stale = token(claimRow(plan, "/a", "w1", T0));
    const fresh = token(claimRow(plan, "/a", "w2", T0 + CLAIM_TTL_MS));
    expect(heartbeat(plan, "/a", stale, T0 + CLAIM_TTL_MS + 5)).toBe("claim-lost");
    expect(releaseRow(plan, "/a", stale)).toBe("claim-lost");
    expect(plan.pages[1]?.claim?.token).toBe(fresh);
    expect(releaseRow(plan, "/a", fresh)).toBe("ok");
    expect(plan.pages[1]?.claim).toBeUndefined();
    expect(heartbeat(plan, "/a", fresh, T0)).toBe("claim-lost");
  });

  it("no path takes the next free pending page, then code, never a settled one", () => {
    const plan = makePlan();
    const a = claimRow(plan, undefined, "w1", T0);
    const b = claimRow(plan, undefined, "w2", T0);
    expect([a, b].map((r) => (r && r !== "held" ? r.page.path : r))).toEqual(["/a", "/b"]);
    expect(claimRow(plan, undefined, "w3", T0)).toBeNull();
  });

  it("merge keeps a claim on a page the fresh capture still has, and on one it dropped", () => {
    const prev = makePlan();
    token(claimRow(prev, "/a", "w1", T0));
    token(claimRow(prev, "/b", "w2", T0));
    const fresh = {
      ...makePlan(),
      pages: [{ path: "/a", kind: "plp" }], // re-captured: no status, no claim
    } as unknown as MigrationPlan;
    const { plan } = mergePlanDecisions(fresh, prev);
    expect(plan.pages.find((p) => p.path === "/a")?.claim?.by).toBe("w1");
    expect(plan.pages.find((p) => p.path === "/b")?.claim?.by).toBe("w2");
  });

  it("a re-capture keeps how a page is navigated and what closed it, so its done stays the run loop's and can be reopened", () => {
    const prev = makePlan();
    const closed = {
      ...{ score: 97, target: 95, run: "r-1", measuredAt: "2026-12-01T12:00:00.000Z" },
      ...{ loop: "loop-1", by: "run-1", at: "2026-12-01T12:01:00.000Z", from: "code" as const },
    };
    const navigation = { mode: "reload" as const, reason: "fresh SSR" };
    Object.assign(prev.pages[0] as object, { closed, navigation });
    const fresh = makePlan();
    for (const p of fresh.pages) p.status = "pending";
    const { plan } = mergePlanDecisions(fresh, prev);
    expect(plan.pages[0]).toMatchObject({ path: "/", status: "done", closed, navigation });
  });
});

describe("lease on the CLI write path", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());

  it("set-page-status --token refuses a write after the claim was taken over", () => {
    tmp = makeTmpDir();
    const plan = makePlan();
    const stale = token(claimRow(plan, "/a", "w1", Date.now() - CLAIM_TTL_MS));
    token(claimRow(plan, "/a", "w2", Date.now()));
    savePlan(tmp.path, plan);
    expect(planSetPageStatusCommand(tmp.path, "/a", "done", { token: stale })).toBe(2);
    expect(loadPlan(tmp.path)?.pages[1]?.status).toBe("pending");
    // without a token the write is the orchestrator's, unfenced, as before
    expect(planSetPageStatusCommand(tmp.path, "/a", "code")).toBe(0);
  });

  it("watch reports an expired claim and leaves a live one alone", () => {
    tmp = makeTmpDir();
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix" }));
    const plan = makePlan();
    token(claimRow(plan, "/a", "dead-worker", T0));
    token(claimRow(plan, "/b", "live-worker", T0 + CLAIM_TTL_MS));
    savePlan(dir, plan);
    const r = watchStep(
      { dir, target: tmp.path },
      { live: () => null, pane: () => null, uptimeMs: () => 1e9, now: () => T0 + CLAIM_TTL_MS + 1 },
    );
    const claims = r.notes.filter((n) => n.startsWith("expired claim"));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toContain("/a");
    expect(claims[0]).toContain("dead-worker");
    expect(readFileSync(join(dir, "migration-plan.json"), "utf8")).toContain("live-worker");
  });
});

describe("a lease whose holder said its process", () => {
  const here = hostname();
  // A process that ran and is gone: its pid is free, or another process's with another start.
  const dead = (() => {
    const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    return Number(r.stdout);
  })();

  it("on this machine, is free the moment that process is dead, whatever the clock", () => {
    const plan = makePlan();
    token(claimRow(plan, "/a", "hub-1", T0, { host: here, pid: dead, pst: "" }));
    expect(claimRow(plan, "/a", "hub-2", T0 + 1)).not.toBe("held");
    expect(plan.pages[1]?.claim?.by).toBe("hub-2");
  });

  it("on this machine, is held while it lives, after any sleep: the laptop slept, the hub did not die", () => {
    const plan = makePlan();
    const self = { host: here, pid: process.pid, pst: startOf(process.pid) };
    const t = token(claimRow(plan, "/a", "hub-1", T0, self));
    const tenHours = T0 + 10 * 3600_000;
    expect(claimRow(plan, "/a", "hub-2", tenHours)).toBe("held");
    expect(heartbeat(plan, "/a", t, tenHours)).toBe("ok");
    // A live pid with another start time is another process: the holder is gone.
    plan.pages[1] = {
      ...plan.pages[1],
      claim: { ...plan.pages[1]?.claim, pst: "Thu Jan  1 00:00:00 1970" },
    } as never;
    expect(claimRow(plan, "/a", "hub-2", T0 + 1)).not.toBe("held");
  });

  it("on another machine, is judged by the clock as before", () => {
    const plan = makePlan();
    token(claimRow(plan, "/a", "w1", T0, { host: `not-${here}`, pid: dead }));
    expect(claimRow(plan, "/a", "w2", T0 + CLAIM_TTL_MS - 1)).toBe("held");
    expect(claimRow(plan, "/a", "w2", T0 + CLAIM_TTL_MS)).not.toBe("held");
  });
});

describe("savePlan", () => {
  it("leaves the plan it replaces whole when the write does not finish", () => {
    const tmp = makeTmpDir("plan-atomic-");
    try {
      savePlan(tmp.path, makePlan());
      const before = readFileSync(join(tmp.path, "migration-plan.json"), "utf8");
      // The temporary name taken by a directory: the write fails where a kill would cut it.
      mkdirSync(join(tmp.path, `migration-plan.json.${process.pid}.tmp`));
      const next = makePlan();
      next.pages.pop();
      expect(() => savePlan(tmp.path, next)).toThrow();
      expect(readFileSync(join(tmp.path, "migration-plan.json"), "utf8")).toBe(before);
      expect(loadPlan(tmp.path)?.pages).toHaveLength(3);
    } finally {
      tmp.cleanup();
    }
  });
});

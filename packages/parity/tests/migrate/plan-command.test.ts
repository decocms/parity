import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planSetReferenceCommand, planSetStatusCommand, planStatusCommand } from "../../src/commands/plan.ts";
import { type MigrationPlan, loadPlan, savePlan } from "../../src/migrate/plan.ts";

function planWith(): MigrationPlan {
  return {
    url: "https://shop.example",
    timestamp: "2026-08-19T00:00:00.000Z",
    source: { kind: "deco-fresh", label: "Deco/Fresh", dir: "/repo", notes: [] },
    target: { name: "faststore" },
    pages: [{ path: "/", kind: "home" }],
    components: [
      {
        name: "ProductShelf",
        role: "shelf",
        scope: "page",
        origin: "both",
        status: "pending",
        file: null,
      },
    ],
  };
}

describe("parity plan set-status", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-plan-cmd-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("flips status and persists (case/separator-insensitive match)", () => {
    savePlan(dir, planWith());
    // "product-shelf" must match "ProductShelf".
    expect(planSetStatusCommand(dir, "product-shelf", "done")).toBe(0);
    expect(loadPlan(dir)?.components[0]?.status).toBe("done");
  });

  it("`done` with no measured verdict says the hub will count it as unmeasured; a `pass` stays quiet", () => {
    const log = vi.mocked(console.log);
    savePlan(dir, planWith());
    expect(planSetStatusCommand(dir, "ProductShelf", "done")).toBe(0);
    const warned = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("no measured verdict"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("parity plan audit");

    log.mockClear();
    const verified = planWith();
    verified.components[0]!.verified = { at: "2026-12-16T00:00:00Z", verdict: "pass", against: "prod" };
    savePlan(dir, verified);
    expect(planSetStatusCommand(dir, "ProductShelf", "done")).toBe(0);
    expect(log.mock.calls.length).toBeGreaterThan(0);
    expect(log.mock.calls.some((c) => String(c[0]).includes("verdict"))).toBe(false);
  });

  it("rejects an invalid status without touching the file", () => {
    savePlan(dir, planWith());
    expect(planSetStatusCommand(dir, "ProductShelf", "porting")).toBe(1);
    expect(loadPlan(dir)?.components[0]?.status).toBe("pending");
  });

  it("errors when the component is not found", () => {
    savePlan(dir, planWith());
    expect(planSetStatusCommand(dir, "Nonexistent", "done")).toBe(1);
  });

  it("errors when no plan exists in the dir", () => {
    expect(planSetStatusCommand(dir, "ProductShelf", "done")).toBe(1);
  });

  it("refuses `vanished` without --note and leaves the file untouched", () => {
    savePlan(dir, planWith());
    expect(planSetStatusCommand(dir, "ProductShelf", "vanished")).toBe(1);
    expect(loadPlan(dir)?.components[0]?.status).toBe("pending");
  });

  it("records `vanished` with its note as the row's reference note", () => {
    savePlan(dir, planWith());
    const note = "2026-10-01: promo ended";
    expect(planSetStatusCommand(dir, "ProductShelf", "vanished", { note })).toBe(0);
    expect(loadPlan(dir)?.components[0]).toMatchObject({ status: "vanished", reference: { note } });
  });
});

describe("parity plan status", () => {
  let dir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-plan-status-"));
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("does not call a `done` component 'no work needed' — that's the skipped ones", () => {
    const plan = planWith();
    plan.components[0]!.status = "done";
    plan.components.push({
      name: "Footer",
      role: "footer",
      scope: "page",
      origin: "both",
      status: "skipped",
      file: null,
    });
    savePlan(dir, plan);

    expect(planStatusCommand(dir, false)).toBe(0);
    const lines = logSpy.mock.calls.map((c) => String(c[0]));

    expect(lines.some((l) => l.includes("no work needed"))).toBe(false);
    expect(lines.some((l) => l.includes("ProductShelf") && l.includes("ported and validated"))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes("Footer") && l.includes("skipped"))).toBe(true);
  });
});

describe("parity plan set-reference --design-node", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "plan-ref-"));
    savePlan(dir, planWith());
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const ref = () => loadPlan(dir)?.components[0]?.reference;

  it("records the node, with no reference site, its file relative to the plan's dir", () => {
    mkdirSync(join(dir, "design"));
    const fig = join(dir, "design", "source.fig");
    writeFileSync(fig, "x");
    expect(planSetReferenceCommand(dir, "ProductShelf", { note: "from the design", designNode: `${fig}#12:34`, selector: "#shelf" })).toBe(0);
    // The plan is committed: this machine's absolute path must not be in it.
    expect(ref()).toEqual({
      url: "",
      selector: "#shelf",
      note: "from the design",
      designNode: { file: join("design", "source.fig"), nodeId: "12:34" },
    });
  });

  it("a relative --design-node from the target repo is stored relative to the .parity dir", () => {
    const repo = mkdtempSync(join(tmpdir(), "plan-ref-repo-"));
    const cwd = process.cwd();
    try {
      const parityDir = join(repo, ".parity");
      mkdirSync(join(parityDir, "design"), { recursive: true });
      savePlan(parityDir, planWith());
      writeFileSync(join(parityDir, "design", "source.fig"), "x");
      process.chdir(repo);
      expect(planSetReferenceCommand(".parity", "ProductShelf", { note: "n", designNode: ".parity/design/source.fig#1:2", selector: "#shelf" })).toBe(0);
      expect(loadPlan(parityDir)?.components[0]?.reference?.designNode).toEqual({ file: join("design", "source.fig"), nodeId: "1:2" });
    } finally {
      process.chdir(cwd);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses a malformed value or a missing file, and writes nothing", () => {
    expect(planSetReferenceCommand(dir, "ProductShelf", { note: "n", designNode: "no-hash" })).toBe(1);
    expect(planSetReferenceCommand(dir, "ProductShelf", { note: "n", designNode: "/nope/x.fig#1:2", selector: "#s" })).toBe(1);
    // A design plan's rows have no selector: without --selector the row could never be judged.
    const fig = join(dir, "source.fig");
    writeFileSync(fig, "x");
    const err: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(m));
    expect(planSetReferenceCommand(dir, "ProductShelf", { note: "n", designNode: `${fig}#1:2` })).toBe(1);
    expect(err.join(" ")).toContain("--selector");
    expect(ref()).toBeUndefined();
  });

  it("without --design-node the reference is the prod url, as before", () => {
    expect(planSetReferenceCommand(dir, "ProductShelf", { note: "n" })).toBe(0);
    expect(ref()).toEqual({ url: "https://shop.example", selector: null, note: "n" });
  });
});

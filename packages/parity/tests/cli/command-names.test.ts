import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Issue #415: four commands lied about what they did, and an agent picking
 * a command reads only the name. The fix renames the CLI surface (`migrate`
 * → `capture`, `fix` → `section --all`, `compare` → `baseline diff`,
 * `cache-gap` → `cache probe`) while keeping every old name registered as a
 * working, deprecated alias — no removals.
 *
 * These tests drive `program` (exported from `src/cli.ts`, guarded behind
 * `import.meta.main` so importing it here doesn't itself run a CLI pass)
 * through `parseAsync`, with every underlying command handler mocked so we
 * assert routing + deprecation notices, not business logic (that's covered
 * by each command's own tests).
 */

vi.mock("../../src/commands/migrate.ts", () => ({ migrateCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/cache-gap.ts", () => ({ cacheGapCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/cache.ts", () => ({ cacheCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/compare.ts", () => ({ compareCommand: vi.fn(() => 0) }));
vi.mock("../../src/commands/section.ts", () => ({ sectionCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/fix.ts", () => ({ fixCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/gate.ts", () => ({ gateCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/probe.ts", () => ({ probeCommand: vi.fn(async () => 0) }));
vi.mock("../../src/commands/heatmap.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/commands/heatmap.ts")>()),
  heatmapCommand: vi.fn(async () => 0),
}));

// Commander's Command instances carry option state across repeated
// `parseAsync` calls on the same object (a boolean flag left unset in a
// later call keeps the previous call's value). That's a non-issue for a
// real CLI invocation (one process, one parse), but it would make these
// tests order-dependent if they all shared the module-level `program`
// singleton — so every test gets a fresh module graph instead.
async function loadProgram() {
  vi.resetModules();
  const { migrateCommand } = await import("../../src/commands/migrate.ts");
  const { cacheGapCommand } = await import("../../src/commands/cache-gap.ts");
  const { cacheCommand } = await import("../../src/commands/cache.ts");
  const { compareCommand } = await import("../../src/commands/compare.ts");
  const { sectionCommand } = await import("../../src/commands/section.ts");
  const { fixCommand } = await import("../../src/commands/fix.ts");
  const { heatmapCommand, DEFAULT_VIEWPORTS } = await import("../../src/commands/heatmap.ts");
  const { program } = await import("../../src/cli.ts");
  return { migrateCommand, cacheGapCommand, cacheCommand, compareCommand, sectionCommand, fixCommand, heatmapCommand, DEFAULT_VIEWPORTS, program };
}

async function run(program: Awaited<ReturnType<typeof loadProgram>>["program"], args: string[]) {
  await program.parseAsync(args, { from: "user" });
}

describe("command names that do not lie (#415)", () => {
  let exitSpy: { mockRestore: () => void };
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  function notices() {
    return errSpy.mock.calls.map((c) => String(c[0])).join("\n");
  }

  describe("migrate -> capture", () => {
    it("`capture` resolves to the migrate handler, no deprecation notice", async () => {
      const { program, migrateCommand } = await loadProgram();
      await run(program, ["capture", "--url", "https://example.com"]);
      expect(migrateCommand).toHaveBeenCalledTimes(1);
      expect(notices()).not.toMatch(/deprecated/);
    });

    it("`migrate` still works and prints a deprecation notice naming `capture`", async () => {
      const { program, migrateCommand } = await loadProgram();
      await run(program, ["migrate", "--url", "https://example.com"]);
      expect(migrateCommand).toHaveBeenCalledTimes(1);
      expect(notices()).toMatch(/`parity migrate` is deprecated.*`parity capture`/);
    });

    it("downloads component images only with --download-component-assets (#466)", async () => {
      const off = await loadProgram();
      await run(off.program, ["capture", "--url", "https://example.com"]);
      expect(off.migrateCommand).toHaveBeenCalledWith(
        expect.objectContaining({ downloadComponentAssets: false }),
      );
      const on = await loadProgram();
      await run(on.program, ["capture", "--url", "https://example.com", "--download-component-assets"]);
      expect(on.migrateCommand).toHaveBeenCalledWith(
        expect.objectContaining({ downloadComponentAssets: true }),
      );
    });
  });

  describe("cache-gap -> cache probe", () => {
    it("`cache probe` resolves to the cache-gap handler, no deprecation notice", async () => {
      const { program, cacheGapCommand } = await loadProgram();
      await run(program, ["cache", "probe", "--url", "https://cand.example.com"]);
      expect(cacheGapCommand).toHaveBeenCalledTimes(1);
      expect(notices()).not.toMatch(/deprecated/);
    });

    it("`cache-gap` still works and prints a deprecation notice naming `cache probe`", async () => {
      const { program, cacheGapCommand } = await loadProgram();
      await run(program, ["cache-gap", "--url", "https://cand.example.com"]);
      expect(cacheGapCommand).toHaveBeenCalledTimes(1);
      expect(notices()).toMatch(/`parity cache-gap` is deprecated.*`parity cache probe`/);
    });

    it("plain `cache` (the other, unrenamed command) still runs its own handler", async () => {
      const { program, cacheCommand, cacheGapCommand } = await loadProgram();
      await run(program, ["cache", "--cand", "https://cand.example.com"]);
      expect(cacheCommand).toHaveBeenCalledTimes(1);
      expect(cacheGapCommand).not.toHaveBeenCalled();
    });
  });

  describe("compare -> baseline diff", () => {
    it("`baseline diff` resolves to the compare handler, no deprecation notice", async () => {
      const { program, compareCommand } = await loadProgram();
      await run(program, ["baseline", "diff", "run-1", "--against", "b1"]);
      expect(compareCommand).toHaveBeenCalledWith("run-1", "b1", "./parity-output");
      expect(notices()).not.toMatch(/deprecated/);
    });

    it("`compare` still works and prints a deprecation notice naming `baseline diff`", async () => {
      const { program, compareCommand } = await loadProgram();
      await run(program, ["compare", "run-1", "--against", "b1"]);
      expect(compareCommand).toHaveBeenCalledWith("run-1", "b1", "./parity-output");
      expect(notices()).toMatch(/`parity compare` is deprecated.*`parity baseline diff`/);
    });
  });

  describe("fix -> section --all", () => {
    it("`section --all` turns on every diagnostic facet and skips fixCommand entirely", async () => {
      const { program, sectionCommand, fixCommand } = await loadProgram();
      await run(program, [
        "section",
        "--prod",
        "https://prod.example.com",
        "--cand",
        "https://cand.example.com",
        "--selector",
        "header",
        "--all",
      ]);
      expect(fixCommand).not.toHaveBeenCalled();
      expect(sectionCommand).toHaveBeenCalledTimes(1);
      const opts = (sectionCommand as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(opts).toMatchObject({
        outputHtml: true,
        screenshot: true,
        computedStyles: true,
        heatmap: true,
        cssSource: true,
        prompt: true,
        llmSummary: true,
      });
      expect(notices()).not.toMatch(/deprecated/);
    });

    it("`section` without --all leaves the facets off by default (unchanged behavior)", async () => {
      const { program, sectionCommand } = await loadProgram();
      await run(program, [
        "section",
        "--prod",
        "https://prod.example.com",
        "--cand",
        "https://cand.example.com",
        "--selector",
        "header",
      ]);
      const opts = (sectionCommand as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(opts).toMatchObject({ outputHtml: false, screenshot: false, prompt: false });
    });

    it("`fix` still works and prints a deprecation notice naming `section --all`", async () => {
      const { program, fixCommand } = await loadProgram();
      await run(program, [
        "fix",
        "--prod",
        "https://prod.example.com",
        "--cand",
        "https://cand.example.com",
        "--selector",
        "header",
      ]);
      expect(fixCommand).toHaveBeenCalledTimes(1);
      expect(notices()).toMatch(/`parity fix` is deprecated.*`parity section --all`/);
    });
  });
});

/**
 * `heatmap` is its own verb, not a facet of `section`. The two answer different
 * questions — `section` explains a difference, `heatmap` decides whether there
 * is one — and an agent picking a command reads only the name (issue #415).
 */
describe("heatmap is a standalone command", () => {
  let exitSpy: { mockRestore: () => void };

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  });
  afterEach(() => exitSpy.mockRestore());

  it("routes to the heatmap handler with no deprecation notice", async () => {
    const { program, heatmapCommand } = await loadProgram();
    await run(program, ["heatmap", "--prod", "https://prod.example.com", "--cand", "https://cand.example.com"]);
    expect(heatmapCommand).toHaveBeenCalledTimes(1);
  });

  it("sweeps every viewport by default — a single size is how a broken breakpoint passes", async () => {
    const { program, heatmapCommand, DEFAULT_VIEWPORTS } = await loadProgram();
    await run(program, ["heatmap", "--prod", "https://prod.example.com", "--cand", "https://cand.example.com"]);
    const opts = (heatmapCommand as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(opts.viewports).toBe(DEFAULT_VIEWPORTS);
    expect(DEFAULT_VIEWPORTS.split(",").length).toBeGreaterThan(1);
  });

  it("passes --selector through, so section mode is reachable", async () => {
    const { program, heatmapCommand } = await loadProgram();
    await run(program, [
      "heatmap",
      "--prod",
      "https://prod.example.com",
      "--cand",
      "https://cand.example.com",
      "--selector",
      "header",
      "--cand-selector",
      "[data-fs-header]",
    ]);
    const opts = (heatmapCommand as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(opts).toMatchObject({ selector: "header", candSelector: "[data-fs-header]" });
  });

  it("exposes no flag that loosens the tolerance", async () => {
    const { program } = await loadProgram();
    const cmd = program.commands.find((c) => c.name() === "heatmap");
    // Floor first. Without it, deleting or renaming the command leaves `flags`
    // as "" — which matches nothing, and the assertion below goes green having
    // inspected no command at all.
    expect(cmd, "heatmap command is registered").toBeDefined();
    const flags = (cmd?.options ?? []).map((o) => o.long);
    expect(flags.length, "heatmap declares options").toBeGreaterThan(5);
    expect(flags.join(" ")).not.toMatch(/threshold|tolerance|max-pct|min-region/);
  });
});

describe("parity gate is mounted (pre-commit regression gate)", () => {
  it("routes to gateCommand with the documented defaults", async () => {
    vi.resetModules();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const { gateCommand } = await import("../../src/commands/gate.ts");
    const { program } = await import("../../src/cli.ts");
    await program.parseAsync(["gate", "--cand", "http://localhost:3000", "--only", "/a"], {
      from: "user",
    });
    expect(gateCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        cand: "http://localhost:3000",
        only: "/a",
        viewports: "mobile,desktop",
        dir: ".parity",
        updateBaseline: false,
        json: false,
      }),
    );
    exitSpy.mockRestore();
  });
});

describe("parity probe is mounted", () => {
  it("routes to probeCommand with the documented defaults and every flag spelled as documented", async () => {
    vi.resetModules();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const { probeCommand } = await import("../../src/commands/probe.ts");
    const { program } = await import("../../src/cli.ts");
    await program.parseAsync(
      ["probe", "--cand", "http://localhost:3000", "--links", "--console", "--match", "x", "--text-anchor", "Frete", "--allow-missing", "--page", "/", "--page", "/x", "--select", ".a", "--select", ".b"],
      { from: "user" },
    );
    expect(probeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        cand: "http://localhost:3000",
        // Both repeat; with no --page the command itself reads "/".
        pages: ["/", "/x"],
        selects: [".a", ".b"],
        viewports: "mobile,desktop",
        links: true,
        console: true,
        match: "x",
        textAnchor: "Frete",
        allowMissing: true,
        sections: false,
      }),
    );
    exitSpy.mockRestore();
  });
});

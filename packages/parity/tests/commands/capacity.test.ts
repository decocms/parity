import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CapacityInputs,
  type Probe,
  capacityCommand,
  capacityExitCode,
  decideCapacity,
  measure,
  parseMeminfo,
  parseSwapUsage,
  parseVmStat,
  paramsFromFlags,
} from "../../src/commands/capacity.ts";

const GB = 2 ** 30;
const inputs = (o: Partial<CapacityInputs> = {}): CapacityInputs => ({
  cores: 12,
  load1: 0,
  availableGB: 100,
  swapUsedGB: 0,
  swapTotalGB: 4,
  freeDiskGB: 500,
  ...o,
});

describe("decideCapacity: each term binds in turn", () => {
  it("max", () => {
    const r = decideCapacity(inputs());
    expect(r).toMatchObject({ slots: 5, limitedBy: "max", admit: true });
    expect(r.terms.swapCap).toBeNull();
  });
  it("memory", () => {
    // (6 - 2) / 1.5 = 2.67 -> 2
    expect(decideCapacity(inputs({ availableGB: 6 }))).toMatchObject({
      slots: 2,
      limitedBy: "memory",
    });
  });
  it("cpu", () => {
    // (12 - 5 - 0) / 2 = 3.5 -> 3
    expect(decideCapacity(inputs({ load1: 5 }))).toMatchObject({ slots: 3, limitedBy: "cpu" });
  });
  it("swap", () => {
    expect(decideCapacity(inputs({ swapUsedGB: 3.2 }))).toMatchObject({
      slots: 2,
      limitedBy: "swap",
    });
  });
  it("swap at exactly the threshold does not cap", () => {
    expect(decideCapacity(inputs({ swapUsedGB: 3 })).terms.swapCap).toBeNull();
  });
  it("no swap configured is not a cap and not unknown", () => {
    const r = decideCapacity(inputs({ swapUsedGB: 0, swapTotalGB: 0 }));
    expect(r.unknown).toEqual([]);
    expect(r.terms.swapCap).toBeNull();
  });
  it("disk", () => {
    // (6 - 3) / 1 = 3
    expect(decideCapacity(inputs({ freeDiskGB: 6 }))).toMatchObject({
      slots: 3,
      limitedBy: "disk",
    });
  });
  it("honours overridden params", () => {
    const params = paramsFromFlags({ max: "2" });
    expect(decideCapacity(inputs(), params as never)).toMatchObject({ slots: 2, limitedBy: "max" });
  });
});

describe("decideCapacity: measured situations", () => {
  it("swap 90% + 5 GB available -> 2 (memory and swap agree)", () => {
    const r = decideCapacity(inputs({ availableGB: 5, swapUsedGB: 2.7, swapTotalGB: 3 }));
    expect(r.slots).toBe(2);
    expect(r.terms.memSlots).toBe(2);
    expect(r.terms.swapCap).toBe(2);
  });
  it("load 11.8 on 10 cores -> 0 by cpu, exit 1", () => {
    const r = decideCapacity(inputs({ cores: 10, load1: 11.8, availableGB: 8 }));
    expect(r).toMatchObject({ slots: 0, admit: false, limitedBy: "cpu" });
    expect(r.terms.cpuSlots).toBe(-1);
    expect(capacityExitCode(r)).toBe(1);
  });
  it("healthy machine admits at least one", () => {
    const r = decideCapacity(
      inputs({
        cores: 10,
        availableGB: 6.9,
        load1: 5.2,
        swapUsedGB: 2.0,
        swapTotalGB: 3,
        freeDiskGB: 12,
      }),
    );
    expect(r.slots).toBeGreaterThanOrEqual(1);
    expect(capacityExitCode(r)).toBe(0);
  });
  it("negative terms never produce negative slots", () => {
    const r = decideCapacity(inputs({ availableGB: 0.5, load1: 40, freeDiskGB: 0 }));
    expect(r.slots).toBe(0);
    expect(r.terms.memSlots).toBeLessThan(0);
  });
});

describe("decideCapacity: unknown inputs are never headroom", () => {
  it("unknown load caps at 1, says so, exits 2", () => {
    const r = decideCapacity(inputs({ load1: null }));
    expect(r).toMatchObject({ slots: 1, limitedBy: "unknown", unknown: ["load1"] });
    expect(capacityExitCode(r)).toBe(2);
    expect(r.advice).toContain("load1");
  });
  it("unknown disk and swap are named", () => {
    const r = decideCapacity(inputs({ freeDiskGB: null, swapUsedGB: null }));
    expect([...r.unknown].sort()).toEqual(["freeDiskGB", "swapUsedGB"]);
    expect(r.slots).toBe(1);
  });
  it("a known no still wins over an unknown: exit 1, not 2", () => {
    const r = decideCapacity(inputs({ load1: null, availableGB: 1 }));
    expect(r.slots).toBe(0);
    expect(capacityExitCode(r)).toBe(1);
  });
  it("--running is echoed and not subtracted", () => {
    const a = decideCapacity(inputs(), undefined, 3);
    expect(a.running).toBe(3);
    expect(a.slots).toBe(decideCapacity(inputs()).slots);
  });
});

// Real `vm_stat` on an Apple-silicon laptop (16384-byte pages).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   118087.
Pages active:                                 329951.
Pages inactive:                               317119.
Pages speculative:                             12105.
Pages throttled:                                   0.
Pages wired down:                             140365.
Pages purgeable:                               10049.
"Translation faults":                     3181858286.
File-backed pages:                            183633.
Anonymous pages:                              475542.
`;

describe("parsers", () => {
  it("vm_stat: free + file-backed + purgeable at the header's page size", () => {
    expect(parseVmStat(VM_STAT)).toBe((118087 + 183633 + 10049) * 16384);
    // 4096 pages must not be assumed
    expect(parseVmStat(VM_STAT.replace("16384", "4096"))).toBe((118087 + 183633 + 10049) * 4096);
  });
  it("vm_stat without file-backed falls back to speculative + inactive", () => {
    const t = VM_STAT.replace(/File-backed pages:.*\n/, "");
    expect(parseVmStat(t)).toBe((118087 + 12105 + 317119 + 10049) * 16384);
  });
  it("vm_stat garbage is null, not zero", () => {
    expect(parseVmStat("")).toBeNull();
    expect(parseVmStat("Pages free: 12.")).toBeNull();
  });
  it("sysctl vm.swapusage", () => {
    const r = parseSwapUsage(
      "vm.swapusage: total = 3072.00M  used = 2063.81M  free = 1008.19M  (encrypted)",
    );
    expect(r?.totalBytes).toBe(3072 * 1024 ** 2);
    expect(r?.usedBytes).toBeCloseTo(2063.81 * 1024 ** 2, -2);
    expect(parseSwapUsage("total = 2.00G  used = 0.00M")?.totalBytes).toBe(2 * 1024 ** 3);
    expect(parseSwapUsage("nope")).toBeNull();
  });
  const MEMINFO = `MemTotal:       16318412 kB
MemFree:          812344 kB
MemAvailable:    6291456 kB
Buffers:          102400 kB
SwapTotal:       2097152 kB
SwapFree:         524288 kB
`;
  it("/proc/meminfo", () => {
    expect(parseMeminfo(MEMINFO)).toEqual({
      availableBytes: 6291456 * 1024,
      swapTotalBytes: 2097152 * 1024,
      swapUsedBytes: (2097152 - 524288) * 1024,
    });
  });
  it("/proc/meminfo inside a cgroup limit is capped by what the cgroup has left", () => {
    expect(parseMeminfo(MEMINFO, { limit: 4 * GB, current: 3 * GB }).availableBytes).toBe(GB);
  });
  it("/proc/meminfo without MemAvailable is null, not MemFree", () => {
    expect(parseMeminfo("MemFree: 100 kB\n").availableBytes).toBeNull();
  });
});

describe("measure", () => {
  const base: Probe = {
    platform: "linux",
    readFile: () => null,
    run: () => null,
    freeDiskBytes: () => 20 * GB,
    cores: () => 8,
    loadavg: () => [1.5, 0, 0],
    freemem: () => 4 * GB,
  };
  it("windows: load average and swap are unknown, not zero", () => {
    const m = measure(".", { ...base, platform: "win32", loadavg: () => [0, 0, 0] });
    expect(m.load1).toBeNull();
    expect(m.swapTotalGB).toBeNull();
    expect(m.availableGB).toBe(4);
  });
  it("linux with unreadable /proc/meminfo: memory unknown", () => {
    expect(measure(".", base).availableGB).toBeNull();
  });
  it("macOS reads vm_stat and swapusage, not freemem", () => {
    const m = measure(".", {
      ...base,
      platform: "darwin",
      run: (cmd) =>
        cmd === "vm_stat"
          ? VM_STAT
          : "vm.swapusage: total = 3072.00M  used = 1536.00M  free = 1536.00M",
    });
    expect(m.availableGB).toBeCloseTo(((118087 + 183633 + 10049) * 16384) / GB, 5);
    expect(m.swapUsedGB).toBe(1.5);
    expect(m.freeDiskGB).toBe(20);
  });
  it("failing disk read is unknown", () => {
    expect(measure(".", { ...base, freeDiskBytes: () => null }).freeDiskGB).toBeNull();
  });
});

describe("capacityCommand wiring", () => {
  afterEach(() => vi.restoreAllMocks());
  const probeFor = (o: { load: number; avail: number; swapUsed?: number }): Probe => ({
    platform: "darwin",
    readFile: () => null,
    run: (cmd) =>
      cmd === "vm_stat"
        ? `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${Math.round((o.avail * GB) / 16384)}.\n`
        : `vm.swapusage: total = 1000.00M  used = ${o.swapUsed ?? 0}M  free = 0.00M`,
    freeDiskBytes: () => 100 * GB,
    cores: () => 10,
    loadavg: () => [o.load, 0, 0],
    freemem: () => 0,
  });
  const run = (flags: Parameters<typeof capacityCommand>[0], probe: Probe) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = capacityCommand(flags, probe);
    return { code, out: log.mock.calls.map((c) => String(c[0])).join("\n") };
  };

  it("exit 0 with a stable JSON shape", () => {
    const { code, out } = run({ json: true, running: "2" }, probeFor({ load: 1, avail: 16 }));
    expect(code).toBe(0);
    const j = JSON.parse(out);
    expect(Object.keys(j).sort()).toEqual(
      ["admit", "advice", "inputs", "limitedBy", "running", "slots", "terms", "unknown"].sort(),
    );
    expect(Object.keys(j.inputs).sort()).toEqual(
      ["availableGB", "cores", "freeDiskGB", "load1", "swapTotalGB", "swapUsedGB"].sort(),
    );
    expect(j).toMatchObject({ admit: true, running: 2 });
  });
  it("exit 1 when there is no headroom", () => {
    const { code, out } = run({ json: true }, probeFor({ load: 12, avail: 16 }));
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ admit: false, limitedBy: "cpu" });
  });
  it("exit 2 when an input could not be read", () => {
    const p = { ...probeFor({ load: 1, avail: 16 }), freeDiskBytes: () => null };
    const { code, out } = run({ json: true }, p);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ limitedBy: "unknown", unknown: ["freeDiskGB"] });
  });
  it("exit 2 on a bad flag, with the error in JSON", () => {
    const { code, out } = run({ json: true, max: "lots" }, probeFor({ load: 1, avail: 16 }));
    expect(code).toBe(2);
    expect(JSON.parse(out).error.code).toBe("bad_flag");
  });
  it("--max lowers the ceiling", () => {
    const { out } = run({ json: true, max: "1" }, probeFor({ load: 0, avail: 16 }));
    expect(JSON.parse(out)).toMatchObject({ slots: 1, limitedBy: "max" });
  });
  it("text mode prints a summary", () => {
    const { out } = run({}, probeFor({ load: 1, avail: 16 }));
    expect(out).toContain("slots");
  });
});

describe("registration", () => {
  it("is mounted on the program", async () => {
    const { program } = await import("../../src/cli.ts");
    expect(program.commands.map((c) => c.name())).toContain("capacity");
  });
});

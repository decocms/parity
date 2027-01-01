import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findStrays,
  liveAgentsFromLog,
  parseListeners,
  strayReport,
} from "../../src/commands/capacity-strays.ts";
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
    // (8 - 2) / 1.5 = 4 by memory; swap above threshold with too little RAM for 5 caps at 2
    expect(decideCapacity(inputs({ availableGB: 8, swapUsedGB: 3.2 }))).toMatchObject({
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
  it("stale swap with ample RAM is not pressure (sandbox: 12 cores, 12 GB available, swap 72%)", () => {
    const r = decideCapacity(
      inputs({ cores: 12, load1: 1, availableGB: 12, swapUsedGB: 2.9, swapTotalGB: 4 }),
    );
    expect(r.terms.swapCap).toBeNull();
    expect(r.slots).toBe(5);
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
      ["availableGB", "cores", "freeDiskGB", "load1", "swapTotalGB", "swapUsedGB", "totalGB"].sort(),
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

describe("stray listeners", () => {
  // lsof -F shapes, as printed on macOS and Linux.
  const LISTEN = ["p100", "cnode", "n*:3000", "p200", "cnext-server", "n[::1]:5173", "n127.0.0.1:5174", "p300", "cpostgres", "n*:5432"].join("\n");
  const CWD = ["p100", "n/repo/wt/fix-a/app", "p200", "n/repo/wt/fix-b", "p300", "n/var/db"].join("\n");
  const run = (live: boolean) => (cmd: string, args: string[]) =>
    cmd === "git"
      ? "worktree /repo\n\nworktree /repo/wt/fix-a\n\nworktree /repo/wt/fix-b\n"
      : args.includes("-Fpcn")
        ? LISTEN
        : live
          ? CWD
          : CWD;

  it("parses ports and cwds, one entry per pid x port", () => {
    expect(parseListeners(LISTEN, CWD).map((l) => [l.pid, l.port, l.cwd])).toEqual([
      [100, 3000, "/repo/wt/fix-a/app"],
      [200, 5173, "/repo/wt/fix-b"],
      [200, 5174, "/repo/wt/fix-b"],
      [300, 5432, "/var/db"],
    ]);
  });

  it("a listener outside every worktree (database, orchestrator) is never reported", () => {
    const r = findStrays(parseListeners(LISTEN, CWD), ["/repo/wt/fix-a", "/repo/wt/fix-b"], 0);
    expect(r.map((l) => l.pid)).toEqual([100, 200, 200]);
    expect(r.every((l) => l.stray === true)).toBe(true);
  });

  it("a sibling directory with a shared prefix is not inside the worktree", () => {
    expect(findStrays([{ pid: 1, port: 1, cwd: "/repo/wt/fix-a2" }], ["/repo/wt/fix-a"], 0)).toEqual([]);
  });

  it("with live agents the owner is unknown, not stray; with none it is stray", () => {
    expect(findStrays(parseListeners(LISTEN, CWD), ["/repo/wt/fix-a"], 2)[0]?.stray).toBeNull();
    expect(findStrays(parseListeners(LISTEN, CWD), ["/repo/wt/fix-a"], null)[0]?.stray).toBeNull();
  });

  it("unreadable lsof is unknown, never an empty pass", () => {
    const r = strayReport((cmd) => (cmd === "git" ? "worktree /a\n\nworktree /a/w\n" : null), { dir: "/a" });
    expect(r.status).toBe("unknown");
    expect(r.listeners).toEqual([]);
  });

  it("no linked worktree is unknown, not 'none'", () => {
    const r = strayReport((cmd) => (cmd === "git" ? "worktree /a\n" : LISTEN), { dir: "/a" });
    expect(r.status).toBe("unknown");
  });

  it("--under marks everything under the stopped agent's worktree stray, whatever else is live", () => {
    const r = strayReport(run(true), { dir: "/repo", under: "/repo/wt/fix-b" });
    expect(r).toMatchObject({ status: "ok", liveAgents: 0 });
    expect(r.listeners.map((l) => [l.pid, l.port, l.stray])).toEqual([
      [200, 5173, true],
      [200, 5174, true],
    ]);
  });

  it("liveAgentsFromLog ignores a stop-less start older than the window (a killed session)", () => {
    const d = mkdtempSync(join(tmpdir(), "strays-"));
    const now = Date.parse("2026-03-01T12:00:00Z");
    const line = (iso: string, id: string) => JSON.stringify({ ts: iso, type: "agent-start", agent: "fixer", id });
    writeFileSync(join(d, "events.jsonl"), `${line("2026-03-01T11:30:00Z", "a")}\n${line("2026-03-01T06:00:00Z", "b")}\n`);
    expect(liveAgentsFromLog(d, now)).toBe(1);
    expect(liveAgentsFromLog(join(d, "missing"), now)).toBeNull();
  });
});

import { orphanListeners, reapOrphans } from "../../src/commands/capacity-strays.ts";
describe("reap: servers whose worktree was removed", () => {
  const root = "/t/.parity/worktrees";
  const gone = new Set([`${root}/r9-hero`, `${root}/r9-qa`]);
  const exists = (p: string) => !gone.has(p);
  it("only a listener inside a removed worktree is an orphan", () => {
    const o = orphanListeners(
      [
        { pid: 1, port: 3171, cwd: `${root}/r9-hero (deleted)` },
        { pid: 2, port: 3176, cwd: `${root}/r9-qa` },
        { pid: 3, port: 3168, cwd: `${root}/r9-main` }, // live worktree
        { pid: 4, port: 3300, cwd: "/t" }, // main checkout: the orchestrator's server
        { pid: 5, port: 8931, cwd: null },
      ],
      root,
      exists,
    );
    expect(o).toHaveLength(2);
    expect(o.map((l) => l.pid)).toEqual([1, 2]);
  });
  it("signals each orphan pid once and reports it; lsof missing is unknown, not 'none'", () => {
    const killed: number[] = [];
    const run = (_c: string, a: string[]) =>
      a.includes("cwd")
        ? `p1\nn${root}/r9-hero (deleted)\np3\nn${root}/r9-main\n`
        : "p1\ncnext-server\nn*:3171\nn[::]:3171\np3\ncnext-server\nn*:3168\n";
    const r = reapOrphans(run, { dir: "/t", kill: (p) => killed.push(p), exists });
    expect(killed).toEqual([1]);
    expect(r.reaped.map((l) => l.port)).toEqual([3171]);
    expect(reapOrphans(() => null, { dir: "/t", kill: () => {} })).toMatchObject({
      status: "unknown",
      reaped: [],
    });
  });
});

import { mergedListeners } from "../../src/commands/capacity-strays.ts";
describe("reap: servers of a worktree whose PR already merged", () => {
  const root = "/t/.parity/worktrees";
  const branches: Record<string, string | null> = {
    [`${root}/r8-shelf`]: "fix/r8-shelf-pix", // PR merged
    [`${root}/r7-cep`]: "fix/r7-header-cep", // PR open
    [`${root}/r9-main`]: "HEAD", // detached round preview
    [`${root}/r10-wip`]: "fix/r10-wip", // no PR yet
    [`${root}/reused`]: "fix/reused", // merged once, new PR open on the same name
    [`${root}/closed`]: "fix/closed", // closed, never merged
    [`${root}/dflt`]: "main",
  };
  const prs = [
    { headRefName: "fix/r8-shelf-pix", state: "MERGED" },
    { headRefName: "fix/r7-header-cep", state: "OPEN" },
    { headRefName: "fix/reused", state: "MERGED" },
    { headRefName: "fix/reused", state: "OPEN" },
    { headRefName: "fix/closed", state: "CLOSED" },
    { headRefName: "main", state: "MERGED" },
  ];
  const l = (name: string, pid: number, sub = "") => ({
    pid,
    port: 3000 + pid,
    cwd: `${root}/${name}${sub}`,
  });
  const pick = (ls: { pid: number; port: number; cwd: string | null }[], p = prs, b = branches) =>
    mergedListeners(ls, root, (wt) => b[wt] ?? null, p).map((x) => x.pid);

  it("reaps only the merged one — not the open PR, the main preview, a card in progress, a reused name or a closed PR", () => {
    const all = [
      l("r8-shelf", 1),
      l("r7-cep", 2),
      l("r9-main", 3),
      l("r10-wip", 4),
      l("reused", 5),
      l("closed", 6),
      l("dflt", 7),
    ];
    expect(pick(all)).toEqual([1]);
  });
  it("matches a server started from a subdirectory of the merged worktree", () => {
    expect(pick([l("r8-shelf", 1, "/packages/web")])).toEqual([1]);
  });
  it("never touches the main checkout or listeners outside the worktrees root", () => {
    expect(
      pick([
        { pid: 9, port: 3300, cwd: "/t" },
        { pid: 10, port: 1, cwd: null },
        { pid: 11, port: 2, cwd: "/elsewhere/r8-shelf" },
      ]),
    ).toEqual([]);
  });
  it("an empty PR list or an unreadable branch reaps nothing (unknown is never merged)", () => {
    expect(pick([l("r8-shelf", 1)], [])).toEqual([]);
    expect(pick([l("r8-shelf", 1)], prs, {})).toEqual([]);
  });
  it("reapOrphans wires it up: kills the merged worktree's server once, keeps the rest; gh failing reaps nothing", () => {
    const killed: number[] = [];
    const lsofListen =
      "p1\ncnext-server\nn*:3001\np2\ncnext-server\nn*:3002\np3\ncnext-server\nn*:3003\n";
    const lsofCwd = `p1\nn${root}/r8-shelf\np2\nn${root}/r7-cep\np3\nn${root}/r9-main\n`;
    const mk = (gh: string | null) => (c: string, a: string[]) =>
      c === "lsof"
        ? a.includes("cwd")
          ? lsofCwd
          : lsofListen
        : c === "gh"
          ? gh
          : c === "git"
            ? `${branches[a[1] ?? ""] ?? ""}\n`
            : null;
    const exists = () => true;
    const r = reapOrphans(mk(JSON.stringify(prs)), {
      dir: "/t",
      kill: (p) => killed.push(p),
      exists,
    });
    expect(killed).toEqual([1]);
    expect(r.reaped.map((x) => x.port)).toEqual([3001]);
    killed.length = 0;
    expect(
      reapOrphans(mk(null), { dir: "/t", kill: (p) => killed.push(p), exists }).reaped,
    ).toEqual([]);
    expect(
      reapOrphans(mk("not json"), { dir: "/t", kill: (p) => killed.push(p), exists }).reaped,
    ).toEqual([]);
    expect(killed).toEqual([]);
  });
});

import { staleRoundPreviews } from "../../src/commands/capacity-strays.ts";
describe("reap: previews of finished rounds (rN-main)", () => {
  const root = "/t/.parity/worktrees";
  const l = (name: string, pid: number) => ({ pid, port: 3000 + pid, cwd: `${root}/${name}` });
  const detached = (wt: string) => (wt.endsWith("-main") || wt.endsWith("/v8") ? "HEAD" : "fix/x");
  const stale = (ls: ReturnType<typeof l>[], b: (wt: string) => string | null = detached) =>
    staleRoundPreviews(ls, root, b).map((x) => x.pid);

  it("stops older round previews only while a newer one is serving; the newest is never touched", () => {
    expect(stale([l("r4-main", 1), l("r9-main", 2), l("r11-main", 3)])).toEqual([1, 2]); // 11 > 9 > 4, numeric not lexical
  });
  it("a lone preview is kept", () => {
    expect(stale([l("r9-main", 1)])).toEqual([]);
  });
  it("keeps the old preview when the newer round's worktree is not listening yet", () => {
    // r11-main exists on disk but has no listener: it is absent from the listener list.
    expect(stale([l("r9-main", 1), l("r4-main", 2)])).toEqual([2]); // only r4 is older than the newest SERVING one (r9)
    expect(stale([l("r9-main", 1)])).toEqual([]);
  });
  it("ignores detached worktrees that are not round previews, and round-named worktrees on a branch", () => {
    const b = (wt: string) => (wt.endsWith("r3-main") ? "fix/r3-main" : "HEAD");
    expect(stale([l("v8", 1), l("r9-main", 2), l("scaffold", 3)], b)).toEqual([]);
    // r3-main carries a branch (a card in progress named like a round): not a preview.
    expect(stale([l("r3-main", 1), l("r9-main", 2)], b)).toEqual([]);
  });
  it("an unreadable branch never kills", () => {
    expect(stale([l("r4-main", 1), l("r9-main", 2)], () => null)).toEqual([]);
  });
  it("reapOrphans wires it up end to end", () => {
    const killed: number[] = [];
    const run = (c: string, a: string[]) => {
      if (c === "lsof")
        return a.includes("cwd")
          ? `p1\nn${root}/r4-main\np2\nn${root}/r9-main\n`
          : "p1\ncnext-server\nn*:3001\np2\ncnext-server\nn*:3002\n";
      return c === "git" ? "HEAD\n" : null; // gh unavailable: the merged path must not matter
    };
    const r = reapOrphans(run, { dir: "/t", kill: (p) => killed.push(p), exists: () => true });
    expect(killed).toEqual([1]);
    expect(r.reaped.map((x) => x.port)).toEqual([3001]);
  });
});

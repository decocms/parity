import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { type StrayReport, fetchPrs, reapOrphans, strayReport } from "./capacity-strays.ts";
import { CAPACITY_DEFAULTS as D } from "./capacity-tolerances.ts";
import { readRound, reapWorktrees } from "./capacity-worktrees.ts";

/**
 * `parity capacity` — may ONE MORE heavy agent (dev server + headless Chromium
 * + a gate run) start on this machine right now, and how many more?
 *
 * Why a command and not a fixed "5 per round": a number computed once ignores
 * the machine. In the measured case three agents on 10 cores / 16 GB, with swap
 * 90% used, pushed the 1-minute load to 11.8 and made everything slower; on an
 * idle box the same 5 would be too few. The orchestrator therefore ADMITS: it
 * calls this before starting each additional agent and starts it only when
 * there is headroom.
 *
 * READ-ONLY. Exit 0 admit, 1 no headroom, 2 could not measure enough to decide.
 * An input that cannot be read is `null` and contributes a cap of 1, never
 * headroom — the failure to avoid is "unreadable" rendering as "fine".
 */

const GB = 2 ** 30;

export interface CapacityInputs {
  cores: number | null;
  load1: number | null;
  availableGB: number | null;
  swapUsedGB: number | null;
  swapTotalGB: number | null;
  freeDiskGB: number | null;
  /** What the machine has, for a reader to say "15 GB free of 31": no term reads it. Absent from an older reading. */
  totalGB?: number | null;
}

export interface CapacityParams {
  perAgentGB: number;
  reserveGB: number;
  perAgentCores: number;
  reserveCores: number;
  swapThreshold: number;
  swapCap: number;
  perAgentDiskGB: number;
  reserveDiskGB: number;
  maxParallel: number;
}

export const defaultParams = (): CapacityParams => ({
  perAgentGB: D.perAgentGB.value,
  reserveGB: D.reserveGB.value,
  perAgentCores: D.perAgentCores.value,
  reserveCores: D.reserveCores.value,
  swapThreshold: D.swapThreshold.value,
  swapCap: D.swapCap.value,
  perAgentDiskGB: D.perAgentDiskGB.value,
  reserveDiskGB: D.reserveDiskGB.value,
  maxParallel: D.maxParallel.value,
});

type LimitedBy = "memory" | "cpu" | "swap" | "disk" | "max" | "unknown";

export interface CapacityReport {
  slots: number;
  admit: boolean;
  limitedBy: LimitedBy;
  inputs: CapacityInputs;
  /** Raw (possibly negative) per-resource terms; `swapCap` is null when swap is not above the threshold. An unreadable input shows its cap here and is named in `unknown`. */
  terms: { memSlots: number; cpuSlots: number; swapCap: number | null; diskSlots: number };
  /** Names of the inputs that could not be read. Non-empty means exit 2 unless a known term already says no. */
  unknown: Array<keyof CapacityInputs>;
  running?: number;
  /** Only with `--strays`. */
  strays?: StrayReport;
  advice: string;
}

/**
 * Pure. `running` is deliberately NOT an input: the load average and available
 * memory already include the agents that are running, so subtracting it would
 * count them twice. `slots` is "how many more may start now", re-measured
 * before each start.
 */
export function decideCapacity(
  inputs: CapacityInputs,
  params: CapacityParams = defaultParams(),
  running?: number,
): CapacityReport {
  const p = params;
  const unknown: CapacityReport["unknown"] = [];
  const cap = D.unknownCap.value;
  // null -> the conservative cap and a name in `unknown`; a number -> its term.
  const term = (names: Array<keyof CapacityInputs>, f: () => number): number => {
    const missing = names.filter((n) => inputs[n] === null);
    unknown.push(...missing);
    return missing.length ? cap : Math.floor(f());
  };
  const memSlots = term(["availableGB"], () => (inputs.availableGB! - p.reserveGB) / p.perAgentGB);
  const cpuSlots = term(
    ["cores", "load1"],
    () => (inputs.cores! - inputs.load1! - p.reserveCores) / p.perAgentCores,
  );
  const diskSlots = term(
    ["freeDiskGB"],
    () => (inputs.freeDiskGB! - p.reserveDiskGB) / p.perAgentDiskGB,
  );
  // Zero swap total = no swap configured: nothing to be paging into, not unknown.
  let swapCap: number | null = null;
  if (inputs.swapUsedGB === null || inputs.swapTotalGB === null) {
    unknown.push(...(["swapUsedGB", "swapTotalGB"] as const).filter((n) => inputs[n] === null));
    swapCap = cap;
  } else if (
    inputs.swapTotalGB > 0 &&
    inputs.swapUsedGB / inputs.swapTotalGB > p.swapThreshold &&
    // Swap used is sticky: Linux leaves cold pages there long after RAM frees up, so on its own
    // it capped a 12-core box with 12 GB available at 2 agents for a whole run. Swap only means
    // pressure while available memory could not already fit every agent the ceiling allows, or the usual five: a
    // ceiling read from a big machine's size would call it pressure again with that same RAM free.
    (inputs.availableGB === null ||
      inputs.availableGB <
        p.reserveGB + Math.min(p.maxParallel, D.maxParallel.value) * p.perAgentGB)
  ) {
    swapCap = p.swapCap;
  }

  // Ties go to the first listed, except that an unknown input beats a known
  // one: when the cap is a guess, say so.
  const swapU = inputs.swapUsedGB === null || inputs.swapTotalGB === null;
  const cands: Array<[LimitedBy, number, boolean]> = [
    ["swap", swapCap ?? Number.POSITIVE_INFINITY, swapU],
    ["memory", memSlots, inputs.availableGB === null],
    ["cpu", cpuSlots, inputs.cores === null || inputs.load1 === null],
    ["disk", diskSlots, inputs.freeDiskGB === null],
    ["max", p.maxParallel, false],
  ];
  let limitedBy: LimitedBy = "max";
  let best = Number.POSITIVE_INFINITY;
  let bestUnknown = false;
  for (const [name, v, isUnknown] of cands) {
    if (v < best || (v === best && isUnknown && !bestUnknown)) {
      [limitedBy, best, bestUnknown] = [isUnknown ? "unknown" : name, v, isUnknown];
    }
  }
  const slots = Math.max(0, best);
  const report: CapacityReport = {
    slots,
    admit: slots >= 1,
    limitedBy,
    inputs,
    terms: { memSlots, cpuSlots, swapCap, diskSlots },
    unknown,
    advice: "",
  };
  if (running !== undefined) report.running = running;
  report.advice = adviceFor(report);
  return report;
}

function adviceFor(r: CapacityReport): string {
  if (r.slots === 0) {
    return `no headroom (${r.limitedBy}): wait for a running agent to finish, then re-check`;
  }
  if (r.unknown.length) {
    return `could not read ${r.unknown.join(", ")}: run one agent at a time`;
  }
  return `room for ${r.slots} more agent(s) now (limited by ${r.limitedBy}); re-check before each start`;
}

/** 0 admit, 1 no headroom, 2 could not measure enough to decide. */
export function capacityExitCode(r: CapacityReport): number {
  if (r.slots < 1) return 1;
  return r.unknown.length ? 2 : 0;
}

// ---- parsers (pure, fixture-tested) ------------------------------------------------

/**
 * macOS available memory from `vm_stat`: free + file-backed + purgeable pages —
 * what the kernel can hand out without swapping. `os.freemem()` is only the
 * free pages, so it reads ~2 GB on a machine with ~5 GB genuinely available.
 * Page size is read from the header: 16384 on Apple silicon, not 4096.
 * Falls back to free + speculative + inactive when "File-backed pages" is
 * absent (older vm_stat). Returns null if the page size or free count is missing.
 */
export function parseVmStat(text: string): number | null {
  const size = /page size of (\d+) bytes/.exec(text)?.[1];
  const pages = (label: string): number | null => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const free = pages("Pages free");
  if (!size || free === null) return null;
  const purgeable = pages("Pages purgeable") ?? 0;
  const fileBacked = pages("File-backed pages");
  const reclaimable =
    fileBacked !== null
      ? fileBacked
      : (pages("Pages speculative") ?? 0) + (pages("Pages inactive") ?? 0);
  return (free + reclaimable + purgeable) * Number(size);
}

/** `sysctl vm.swapusage` -> bytes. Units are M or G (sometimes K). */
export function parseSwapUsage(text: string): { usedBytes: number; totalBytes: number } | null {
  const grab = (k: string) => {
    const m = new RegExp(`${k} = ([\\d.]+)([KMGT])`).exec(text);
    if (!m) return null;
    return Number(m[1]) * 1024 ** ("KMGT".indexOf(m[2] as string) + 1);
  };
  const total = grab("total");
  const used = grab("used");
  return total === null || used === null ? null : { usedBytes: used, totalBytes: total };
}

const kb = (text: string, key: string): number | null => {
  const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text);
  return m ? Number(m[1]) * 1024 : null;
};

/**
 * Linux `/proc/meminfo`. `MemAvailable` is the kernel's own estimate; null on
 * kernels older than 3.14 that lack it rather than a guess from MemFree.
 * `cgroupLimit`/`cgroupCurrent` (bytes, cgroup v2 `memory.max` / `memory.current`)
 * cap it inside a container, where /proc/meminfo still shows the host.
 */
export function parseMeminfo(
  text: string,
  cgroup?: { limit: number | null; current: number | null },
): { availableBytes: number | null; swapUsedBytes: number | null; swapTotalBytes: number | null } {
  let available = kb(text, "MemAvailable");
  if (available !== null && cgroup?.limit != null && cgroup.current != null) {
    available = Math.min(available, Math.max(0, cgroup.limit - cgroup.current));
  }
  const total = kb(text, "SwapTotal");
  const free = kb(text, "SwapFree");
  return {
    availableBytes: available,
    swapTotalBytes: total,
    swapUsedBytes: total !== null && free !== null ? total - free : null,
  };
}

// ---- measurement -------------------------------------------------------------------

export interface Probe {
  platform: NodeJS.Platform;
  readFile(path: string): string | null;
  run(cmd: string, args: string[], cwd?: string, timeoutMs?: number): string | null;
  freeDiskBytes(dir: string): number | null;
  cores(): number;
  loadavg(): number[];
  freemem(): number;
  totalmem?(): number;
}

const realProbe: Probe = {
  platform: process.platform,
  readFile: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
  run: (cmd, args, cwd, timeoutMs) => {
    try {
      return execFileSync(cmd, args, {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs ?? 5000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  },
  freeDiskBytes: (dir) => {
    try {
      const s = statfsSync(dir);
      return s.bavail * s.bsize;
    } catch {
      return null;
    }
  },
  // availableParallelism honours CPU affinity (and cgroup quotas on recent runtimes).
  cores: () => os.availableParallelism(),
  loadavg: () => os.loadavg(),
  freemem: () => os.freemem(),
  totalmem: () => os.totalmem(),
};

const toGB = (b: number | null): number | null => (b === null ? null : b / GB);

export function measure(dir: string, probe: Probe = realProbe): CapacityInputs {
  let availableBytes: number | null = null;
  let swapUsed: number | null = null;
  let swapTotal: number | null = null;
  let totalBytes: number | null = probe.totalmem?.() || null;
  if (probe.platform === "darwin") {
    const vm = probe.run("vm_stat", []);
    availableBytes = vm ? parseVmStat(vm) : null;
    const sw = probe.run("sysctl", ["vm.swapusage"]);
    const s = sw ? parseSwapUsage(sw) : null;
    swapUsed = s?.usedBytes ?? null;
    swapTotal = s?.totalBytes ?? null;
  } else if (probe.platform === "linux") {
    const mi = probe.readFile("/proc/meminfo");
    if (mi) {
      const num = (p: string) => {
        const t = probe.readFile(p)?.trim();
        return t && /^\d+$/.test(t) ? Number(t) : null; // "max" = no limit
      };
      const limit = num("/sys/fs/cgroup/memory.max");
      if (limit !== null && totalBytes !== null) totalBytes = Math.min(totalBytes, limit);
      const m = parseMeminfo(mi, {
        limit,
        current: num("/sys/fs/cgroup/memory.current"),
      });
      availableBytes = m.availableBytes;
      swapUsed = m.swapUsedBytes;
      swapTotal = m.swapTotalBytes;
    }
  } else if (probe.platform === "win32") {
    // freemem is the working "available" figure here; Windows exposes no
    // swap total through node:os, so swap stays unknown rather than assumed 0.
    availableBytes = probe.freemem();
  }
  // Windows has no load average: os.loadavg() is [0,0,0], which would read as an idle machine.
  const load1 = probe.platform === "win32" ? null : (probe.loadavg()[0] ?? null);
  const disk = probe.freeDiskBytes(dir);
  return {
    cores: probe.cores() || null,
    load1,
    availableGB: toGB(availableBytes),
    swapUsedGB: toGB(swapUsed),
    swapTotalGB: toGB(swapTotal),
    freeDiskGB: toGB(disk),
    totalGB: toGB(totalBytes),
  };
}

// ---- command -----------------------------------------------------------------------

export interface CapacityFlags {
  dir?: string;
  json?: boolean;
  running?: string;
  strays?: boolean;
  under?: string;
  reap?: boolean;
  dryRun?: boolean;
  emit?: boolean;
  max?: string;
  perAgentGb?: string;
  reserveGb?: string;
  perAgentCores?: string;
  reserveCores?: string;
  swapThreshold?: string;
  swapCap?: string;
  perAgentDiskGb?: string;
  reserveDiskGb?: string;
}

const FLAG_TO_PARAM: Array<[keyof CapacityFlags, keyof CapacityParams, number]> = [
  ["max", "maxParallel", 0],
  ["perAgentGb", "perAgentGB", Number.MIN_VALUE],
  ["reserveGb", "reserveGB", 0],
  ["perAgentCores", "perAgentCores", Number.MIN_VALUE],
  ["reserveCores", "reserveCores", 0],
  ["swapThreshold", "swapThreshold", 0],
  ["swapCap", "swapCap", 0],
  ["perAgentDiskGb", "perAgentDiskGB", Number.MIN_VALUE],
  ["reserveDiskGb", "reserveDiskGB", 0],
];

/** Pure: flags -> params, or the flag that was not a usable number. Per-agent costs must be > 0 (they divide). */
export function paramsFromFlags(flags: CapacityFlags): CapacityParams | { error: string } {
  const params = defaultParams();
  for (const [flag, key, min] of FLAG_TO_PARAM) {
    const raw = flags[flag] as string | undefined;
    if (raw === undefined) continue;
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n < min) {
      return {
        error: `--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} "${raw}" is not a valid number`,
      };
    }
    params[key] = n;
  }
  return params;
}

/** Realpath, because `lsof` and `git worktree list` print real paths and `--dir` may arrive through a symlink. */
function realDir(d: string | undefined): string {
  const r = resolve(d ?? ".");
  try {
    return realpathSync(r);
  } catch {
    return r;
  }
}

/**
 * Hooks run this detached at every agent stop and at the end of a turn, so two runs can overlap and a
 * burst of stops would each pay for lsof + gh + git. The lock file is both: a run inside the window
 * means someone just did it. A crashed run's lock expires by itself.
 */
function takeReapLock(dir: string, windowMs = 120_000): boolean {
  const f = join(dir, ".parity", "reap.lock");
  try {
    if (Date.now() - statSync(f).mtimeMs < windowMs) return false;
  } catch {
    /* no lock yet */
  }
  try {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, String(process.pid));
  } catch {
    /* unwritable: run without the guard rather than not at all */
  }
  return true;
}

function reapCommand(flags: CapacityFlags, probe: Probe): number {
  const dir = realDir(flags.dir);
  if (flags.emit && !takeReapLock(dir)) return 0;
  const parityDir = join(dir, ".parity");
  // One `gh` call for both halves.
  const fetched = fetchPrs(probe.run, dir);
  const { prs, reason: ghReason } = fetched;
  const servers = reapOrphans(probe.run, { dir, dryRun: flags.dryRun, prs: fetched });
  const round = readRound(dir);
  const wt = reapWorktrees(probe.run, { dir, prs, round, dryRun: flags.dryRun });
  if (flags.emit && !flags.dryRun) {
    for (const l of servers.reaped)
      emitEvent(parityDir, "stale-process", {
        pid: l.pid,
        port: l.port,
        cwd: l.cwd,
        command: l.command,
        reaped: true,
      });
    for (const w of wt.removed)
      emitEvent(parityDir, "worktree-removed", {
        name: w.name,
        reason: w.reason,
        killed: w.killed.length,
      });
    // Emitted even when nothing was done: a reaper that never ran, or ran blind (gh down, lsof missing),
    // used to be indistinguishable from one with nothing to do.
    emitEvent(parityDir, "reap-run", {
      servers: servers.reaped.length,
      removed: wt.removed.length,
      kept: wt.kept.length,
      round,
      serversStatus: servers.status,
      worktreesStatus: wt.status,
      gh: ghReason ?? "ok",
    });
  }
  if (flags.json) {
    console.log(
      JSON.stringify({
        ...servers,
        dryRun: !!flags.dryRun,
        gh: ghReason ?? "ok",
        round,
        worktrees: wt,
      }),
    );
    return servers.status === "ok" ? 0 : 2;
  }
  const verb = flags.dryRun ? "would stop" : "stopped";
  if (servers.status === "unknown") console.log(chalk.yellow(`  reap  unknown: ${servers.reason}`));
  else if (!servers.reaped.length) console.log("  reap  no orphan servers");
  for (const l of servers.reaped)
    console.log(`  reap  ${verb} pid ${l.pid} port ${l.port} ${l.command ?? ""} in ${l.cwd}`);
  if (ghReason)
    console.log(
      chalk.yellow(`  reap  PR state unknown (${ghReason}): worktrees of branches are kept`),
    );
  if (wt.status === "unknown") console.log(chalk.yellow(`  reap  worktrees unknown: ${wt.reason}`));
  for (const w of wt.removed)
    console.log(
      `  reap  ${flags.dryRun ? "would remove" : "removed"} worktree ${w.name} (${w.reason})${w.killed.length ? `, ${verb} pid ${w.killed.join(",")}` : ""}`,
    );
  for (const w of wt.kept) console.log(chalk.dim(`  reap  kept worktree ${w.name}: ${w.reason}`));
  for (const n of wt.notWorktrees)
    console.log(chalk.yellow(`  reap  ${n} under .parity/worktrees is not a worktree: left alone`));
  return servers.status === "ok" ? 0 : 2;
}

/** 0 admit, 1 no headroom, 2 could not measure enough to decide (or bad flags). */
export function capacityCommand(flags: CapacityFlags, probe: Probe = realProbe): number {
  const params = paramsFromFlags(flags);
  let running: number | undefined;
  if (flags.running !== undefined) {
    const n = Number(flags.running);
    if (!Number.isInteger(n) || n < 0) {
      return fail(flags, `--running "${flags.running}" is not a non-negative integer`);
    }
    running = n;
  }
  if ("error" in params) return fail(flags, params.error);
  if (flags.reap) return reapCommand(flags, probe);
  const r = decideCapacity(measure(resolve(flags.dir ?? "."), probe), params, running);
  const code = capacityExitCode(r);
  if (flags.strays || flags.under)
    r.strays = strayReport(probe.run, { dir: resolve(flags.dir ?? "."), under: flags.under });
  if (flags.json) {
    console.log(JSON.stringify(r));
  } else {
    const f = (n: number | null, u: string) =>
      n === null ? chalk.yellow("unknown") : `${n.toFixed(1)} ${u}`.trim();
    const i = r.inputs;
    console.log(
      `  machine  ${f(i.cores, "cores")}, load1 ${f(i.load1, "")}, memory ${f(i.availableGB, "GB")} available, swap ${f(i.swapUsedGB, "")}/${f(i.swapTotalGB, "GB")}, disk ${f(i.freeDiskGB, "GB")} free`,
    );
    console.log(
      `  slots    ${r.slots}  (memory ${r.terms.memSlots}, cpu ${r.terms.cpuSlots}, swap ${r.terms.swapCap ?? "-"}, disk ${r.terms.diskSlots}, max ${params.maxParallel}; limited by ${r.limitedBy})`,
    );
    if (r.running !== undefined)
      console.log(`  running  ${r.running} (already in the load; not subtracted)`);
    if (r.strays) {
      const st = r.strays;
      if (st.status === "unknown") console.log(chalk.yellow(`  strays   unknown: ${st.reason}`));
      else if (!st.listeners.length) console.log("  strays   none listening under the worktrees");
      else
        for (const l of st.listeners)
          console.log(
            `  strays   ${l.stray === null ? "owner unknown (agents live)" : chalk.red("STRAY")} pid ${l.pid} port ${l.port} ${l.command ?? ""} in ${l.cwd}`,
          );
    }
    console.log(
      `  ${code === 0 ? chalk.green(r.advice) : code === 1 ? chalk.red(r.advice) : chalk.yellow(r.advice)}`,
    );
  }
  return code;
}

function fail(flags: CapacityFlags, message: string): number {
  if (flags.json) console.log(JSON.stringify({ error: { code: "bad_flag", message } }));
  else console.error(chalk.red(`  ${message}`));
  return 2;
}

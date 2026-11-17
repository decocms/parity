/**
 * Tunables for `parity capacity`, in the shape of `src/checks/tolerances.ts`
 * (value / unit / basis / note). Every one is `assumed`: calibrated against a
 * single measured laptop, not derived. The measurement that motivates them
 * (10 logical cores, 16 GB, a real migration):
 *
 *   - swap 90% used and ~5 GB available, three concurrent agents: the 1-minute
 *     load reached 11.8 on 10 cores and everything slowed down;
 *   - disk was the silent limit: 19 git worktrees of ~540 MB (10 GB) and
 *     ~180 MB per recorded capture left 4.7 GB free on a 98% full volume.
 *
 * Unlike the check tolerances these ARE overridable by flag: they describe a
 * machine, not a verdict, and two machines legitimately differ.
 * "GB" below is 2^30 bytes.
 */

export interface CapacityTunable {
  value: number;
  unit: string;
  basis: "assumed";
  note: string;
}

export const CAPACITY_DEFAULTS = {
  perAgentGB: {
    value: 1.5,
    unit: "GB",
    basis: "assumed",
    note: "Resident memory of one agent's dev server + headless Chromium + a gate run. Not measured per agent: derived from 3 agents tipping a 16 GB machine into swap.",
  },
  reserveGB: {
    value: 2,
    unit: "GB",
    basis: "assumed",
    note: "Memory left for the OS, the editor and the orchestrator itself; never handed to an agent.",
  },
  perAgentCores: {
    value: 2,
    unit: "cores",
    basis: "assumed",
    note: "A dev server plus a build or test run keep about two cores busy. Load 11.8 on 10 cores with three agents is ~4 per agent at the peak; 2 is the sustained figure.",
  },
  reserveCores: {
    value: 0,
    unit: "cores",
    basis: "assumed",
    note: "The 1-minute load average already contains whatever else runs on the machine, so no extra reserve.",
  },
  swapThreshold: {
    value: 0.75,
    unit: "ratio (0-1)",
    basis: "assumed",
    note: "Swap used / swap total above this means the machine is already paging: free RAM figures stop meaning what they say.",
  },
  swapCap: {
    value: 2,
    unit: "agents",
    basis: "assumed",
    note: "Slots allowed while swap is above the threshold. At 90% swap the measured case still ran three agents, slowly.",
  },
  perAgentDiskGB: {
    value: 1,
    unit: "GB",
    basis: "assumed",
    note: "One worktree (~540 MB measured) plus its node_modules churn and a capture (~180 MB measured).",
  },
  reserveDiskGB: {
    value: 3,
    unit: "GB",
    basis: "assumed",
    note: "Headroom so a full disk does not corrupt a git operation or a capture mid-write.",
  },
  maxParallel: {
    value: 5,
    unit: "agents",
    basis: "assumed",
    note: "The orchestrator's ceiling ('up to 5 per round'); `budget.maxParallel` in the state file overrides it via --max.",
  },
  unknownCap: {
    value: 1,
    unit: "agents",
    basis: "assumed",
    note: "What an input that could not be read contributes. Never headroom: the caller runs one agent at a time.",
  },
} as const satisfies Record<string, CapacityTunable>;

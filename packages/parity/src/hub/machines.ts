/**
 * Each computer is a sandbox of its own (#1071): the hub's and each joined one, with its mode, its maximum and its own
 * `parity capacity`. One more agent may start when ANY of them has room: `route` and the porting loop ask the same
 * question here. What a run may SPEND is asked elsewhere, of the whole run.
 */
import { availableParallelism, totalmem } from "node:os";
import { resolve } from "node:path";
import { CAPACITY_DEFAULTS } from "../commands/capacity-tolerances.ts";
import {
  type CapacityInputs,
  type CapacityParams,
  type CapacityReport,
  decideCapacity,
  defaultParams,
} from "../commands/capacity.ts";

/** `shared`: a person works on it, and nothing of theirs may slow down. `dedicated`: it is there for migrations. */
export type MachineMode = "shared" | "dedicated";
/** What an operator set for one machine on the Máquinas screen: a hub setting, never part of a migration. */
export interface MachineRule {
  mode: MachineMode;
  /** Agents at once, by hand. */
  max?: number;
}
/** The key of the computer the hub runs on; a joined one goes by its machine credential's id. */
export const HUB_MACHINE = "hub";
/** The most agents any one computer runs, whatever it has. */
export const MAX_AGENTS = 16;

/** The setting's text (`machineModes`), or why it is refused: whole, so a typo never changes half of it. */
export function parseMachineRules(
  text: string,
): { rules: Record<string, MachineRule> } | { error: string } {
  const bad = (why: string) => ({ error: `machineModes: ${why}` });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad("não é um JSON válido");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("precisa ser um objeto");
  const entries = Object.entries(raw as Record<string, Partial<MachineRule> | null>);
  if (entries.length > 200) return bad("máquinas demais");
  for (const [id, r] of entries) {
    if (!/^[\w-]{1,64}$/.test(id)) return bad("máquina desconhecida");
    if (r?.mode !== "shared" && r?.mode !== "dedicated")
      return bad("o modo é shared (uso compartilhado) ou dedicated (só para migrações)");
    const max = r.max;
    if (max !== undefined && !(Number.isInteger(max) && max >= 1 && max <= MAX_AGENTS))
      return bad(`o máximo de agentes vai de 1 a ${MAX_AGENTS}`);
  }
  return { rules: Object.fromEntries(entries) as Record<string, MachineRule> };
}

// In the hub's process, as the loops and the board that read it are: a change holds from the next task on.
let rules: Record<string, MachineRule> = {};
/** The hub's setting, as it starts and after each change. Unset or unreadable = every machine at its default. */
export function setMachineRules(text: string | undefined) {
  const p = text ? parseMachineRules(text) : { rules: {} };
  rules = "rules" in p ? p.rules : {};
}

/** How many agents the hub's own computer runs, per migration: the board keeps it (`onHub`). */
const onHub = new Map<string, number>();
export function countOnHub(dir: string, by: 1 | -1) {
  onHub.set(dir, (onHub.get(dir) ?? 0) + by);
}
/** Of one migration, or of all. */
export const agentsOnHub = (dir?: string) =>
  dir ? (onHub.get(resolve(dir)) ?? 0) : [...onHub.values()].reduce((a, b) => a + b, 0);

/** Which rule holds the ceiling: by hand on the screen, the migration's budget, the computer's own `--parallel`, or its size. */
export type CeilingRule = "manual" | "budget" | "local" | "machine";
export interface MachineLimits {
  mode: MachineMode;
  setBy: "person" | "default";
  /** Agents at once. */
  max: number;
  rule: CeilingRule;
  params: CapacityParams;
}

/**
 * What one computer may run. `stated` is a ceiling given elsewhere: `budget.maxParallel` for the hub's own, which a
 * person's choice on the screen replaces; its `--parallel` for a joined one, given by whoever sits at it, so the
 * lower of the two holds.
 *
 * The reserves are `parity capacity`'s own for a computer that is only for migrations. A shared one keeps one agent's
 * share more, of memory and of processor: on the measured laptop (~5 GB available on 16 GB) that is one agent, where
 * the three that ran slowed everything. Read from what is free NOW, so it holds new work as the person's use grows.
 */
export function limitsOf(
  id: string,
  size: { cores?: number | null; totalGB?: number | null },
  stated?: number,
): MachineLimits {
  const set = Object.hasOwn(rules, id) ? rules[id] : undefined;
  const hub = id === HUB_MACHINE;
  const mode = set?.mode ?? (hub ? "shared" : "dedicated");
  const params = defaultParams();
  if (mode === "shared") {
    params.reserveGB += params.perAgentGB;
    params.reserveCores += params.perAgentCores;
  }
  // What it would hold with nothing else on it; a size nobody could read holds one.
  const holds = (x: number | null | undefined, reserve: number, each: number) =>
    x ? Math.floor((x - reserve) / each) : CAPACITY_DEFAULTS.unknownCap.value;
  const machine = Math.min(
    holds(size.cores, params.reserveCores, params.perAgentCores),
    holds(size.totalGB, params.reserveGB, params.perAgentGB),
  );
  const given = hub && set ? undefined : stated;
  const asked = Math.min(set?.max ?? Number.POSITIVE_INFINITY, given ?? Number.POSITIVE_INFINITY);
  const byHand = Number.isFinite(asked);
  params.maxParallel = Math.max(1, Math.min(MAX_AGENTS, byHand ? asked : machine));
  return {
    mode,
    setBy: set ? "person" : "default",
    max: params.maxParallel,
    rule: !byHand ? "machine" : asked === set?.max ? "manual" : hub ? "budget" : "local",
    params,
  };
}

/**
 * The hub's own, for one migration. Its maximum is the computer's, so what the other migrations run there comes off
 * it, and each still may run one; a migration's own budget is that migration's alone. No `dir`: the whole computer's.
 */
export function hubLimits(dir: string | undefined, stated?: number): MachineLimits {
  const l = limitsOf(
    HUB_MACHINE,
    { cores: availableParallelism(), totalGB: totalmem() / 2 ** 30 },
    stated,
  );
  if (!dir || l.rule === "budget") return l;
  const max = Math.max(1, l.max - (agentsOnHub() - agentsOnHub(dir)));
  return { ...l, max, params: { ...l.params, maxParallel: max } };
}

/** One computer as the screens read it: the numbers `decideCapacity` judged by, and the rule that holds its ceiling. */
export interface MachineState
  extends Pick<CapacityReport, "slots" | "limitedBy" | "unknown" | "advice" | "inputs" | "terms"> {
  params: CapacityParams;
  limits: Omit<MachineLimits, "params">;
}
export function machineState(l: MachineLimits, inputs: CapacityInputs): MachineState {
  const { params, ...limits } = l;
  const { slots, limitedBy, unknown, advice, terms } = decideCapacity(inputs, params);
  return { slots, limitedBy, unknown, advice, inputs, terms, params, limits };
}

/** What the joined computers of a migration are to one more agent of some role. */
export interface Elsewhere {
  /** What they run at once together: added to the hub's own ceiling. */
  ceiling: number;
  /** How many more of this role they can take now, by their own capacity. */
  free: number;
  /** Agents already given a computer: the hub's own, and the joined ones'. */
  placed: { hub: number; joined: number };
}

/**
 * Whether one more agent may start beside the `live` ones, with other computers joined. An agent that started and has
 * no computer yet (its brief is still written) is counted against the room it will take, or a burst would pass every
 * ceiling.
 */
export function roomSomewhere(o: {
  live: number;
  /** The hub's own ceiling (`hubLimits`). */
  max: number;
  /** Has the hub's own machine room? Asked last: the answer costs a few processes. */
  hubAdmits: () => boolean;
  more: Elsewhere;
}): boolean {
  const { ceiling, free, placed } = o.more;
  if (o.live >= o.max + ceiling) return false;
  const unplaced = Math.max(0, o.live - placed.hub - placed.joined);
  if (free > unplaced) return true;
  return placed.hub + unplaced - free < o.max && o.hubAdmits();
}

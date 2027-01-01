/**
 * Each computer's mode and ceiling (#1071, `hub/machines.ts`), and the board that gives work by them.
 */
import { afterEach, describe, expect, it } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { type JoinBoard, createJoinBoard } from "../../src/hub/joined-workers.ts";
import {
  HUB_MACHINE,
  countOnHub,
  hubLimits,
  limitsOf,
  parseMachineRules,
  setMachineRules,
} from "../../src/hub/machines.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const set = (rules: object) => setMachineRules(JSON.stringify(rules));
afterEach(() => setMachineRules(undefined));

/** The measured laptop of `capacity-tolerances.ts`: 10 cores, 16 GB, ~5 GB available. */
const LAPTOP: CapacityInputs = {
  ...{ cores: 10, load1: 2, availableGB: 5.3, totalGB: 16 },
  ...{ swapUsedGB: 0, swapTotalGB: 8, freeDiskGB: 80 },
};
const IDLE: CapacityInputs = {
  ...{ cores: 12, load1: 0, availableGB: 14, totalGB: 15.5 },
  ...{ swapUsedGB: 0, swapTotalGB: 4, freeDiskGB: 200 },
};

describe("what one computer may run", () => {
  const slots = (id: string, i: CapacityInputs) => decideCapacity(i, limitsOf(id, i).params).slots;

  it("keeps one agent's share more on the computer a person works on", () => {
    expect(limitsOf(HUB_MACHINE, LAPTOP)).toMatchObject({ mode: "shared", setBy: "default" });
    expect(limitsOf("pc", LAPTOP)).toMatchObject({ mode: "dedicated", setBy: "default" });
    expect([slots(HUB_MACHINE, LAPTOP), slots("pc", LAPTOP)]).toEqual([1, 2]);
    // The person opens what they need: new work is held here, and not yet where nobody works.
    const busy = { ...LAPTOP, availableGB: 4.5 };
    expect([slots(HUB_MACHINE, busy), slots("pc", busy)]).toEqual([0, 1]);
    const building = { ...LAPTOP, load1: 7 };
    expect([slots(HUB_MACHINE, building), slots("pc", building)]).toEqual([0, 1]);
  });

  it("follows the computer's size with no ceiling stated, and one nobody could read holds one", () => {
    expect(limitsOf("pc", IDLE)).toMatchObject({ max: 6, rule: "machine" });
    expect(slots("pc", IDLE)).toBe(6);
    expect(limitsOf(HUB_MACHINE, IDLE)).toMatchObject({ max: 5, rule: "machine" });
    expect(limitsOf("pc", { cores: 12, totalGB: null })).toMatchObject({ max: 1 });
    expect(limitsOf("pc", { cores: 2, totalGB: 2 })).toMatchObject({ max: 1 });
  });

  it("says which rule holds the ceiling: the migration's budget, until a person chooses on the screen", () => {
    expect(limitsOf(HUB_MACHINE, IDLE, 3)).toMatchObject({ max: 3, rule: "budget" });
    set({ hub: { mode: "dedicated" } });
    expect(limitsOf(HUB_MACHINE, IDLE, 3)).toMatchObject({
      ...{ max: 6, rule: "machine", mode: "dedicated", setBy: "person" },
    });
    set({ hub: { mode: "shared", max: 2 }, pc: { mode: "dedicated", max: 4 } });
    expect(limitsOf(HUB_MACHINE, IDLE, 3)).toMatchObject({ max: 2, rule: "manual" });
    // Its own `--parallel` was given by whoever sits at it: the lower of the two.
    expect(limitsOf("pc", IDLE, 2)).toMatchObject({ max: 2, rule: "local" });
    expect(limitsOf("pc", IDLE, 9)).toMatchObject({ max: 4, rule: "manual" });
  });

  it("takes what another migration runs on the hub off its ceiling, and never the last one", () => {
    set({ hub: { mode: "dedicated", max: 3 } });
    for (let i = 0; i < 2; i++) countOnHub("/other", 1);
    expect(hubLimits("/mine").max).toBe(1);
    expect(hubLimits("/other").max).toBe(3);
    countOnHub("/other", 1);
    expect(hubLimits("/mine").max).toBe(1);
    for (let i = 0; i < 3; i++) countOnHub("/other", -1);
    expect(hubLimits("/mine").max).toBe(3);
  });

  it("refuses a setting whole, and reads a broken one as none", () => {
    for (const bad of [
      "{",
      "[]",
      '{"hub":null}',
      '{"hub":{"mode":"fast"}}',
      '{"a b":{"mode":"shared"}}',
    ])
      expect(parseMachineRules(bad), bad).toHaveProperty("error");
    for (const max of [0, 17, 1.5, "3"])
      expect(parseMachineRules(JSON.stringify({ hub: { mode: "shared", max } }))).toHaveProperty(
        "error",
      );
    setMachineRules("{");
    expect(limitsOf(HUB_MACHINE, IDLE).setBy).toBe("default");
  });
});

describe("the board, by each computer's mode", () => {
  const boards: JoinBoard[] = [];
  const dirs: Array<ReturnType<typeof makeTmpDir>> = [];
  afterEach(() => {
    for (const b of boards.splice(0)) b.close();
    for (const d of dirs.splice(0)) d.cleanup();
  });
  const open = (leaseMs = 60_000) => {
    const b = createJoinBoard({ leaseMs });
    const d = makeTmpDir("machines-");
    boards.push(b);
    dirs.push(d);
    const join = (id: string, room?: CapacityInputs) =>
      b.join({ id }, d.path, { name: id, browser: true, roles: [], room }).worker;
    let n = 0;
    const offer = () => {
      const task = `t${++n}`;
      void b.enqueue({
        ...{ lease: `${n}`.padStart(32, "0"), dir: d.path, needs, payload: [] },
        task: { id: task, isolation: task, branch: null, write: false, job: { argv: ["true"] } },
        ...{ accept: async () => ({ status: "done" }), taken: () => {}, beat: () => {} },
      });
      return task;
    };
    return { b, dir: d.path, join, offer };
  };
  const needs = { browser: false, role: "porter" };
  /** A person at work on it: 3.4 GB free, where its reserve is 3.5. */
  const LOADED = { ...LAPTOP, availableGB: 3.4 };

  it("gives a shared computer under its person's load nothing, and the other the work", async () => {
    const { b, dir, join, offer } = open();
    set({ desk: { mode: "shared" } });
    const desk = join("desk", LOADED);
    const pc = join("pc", IDLE);
    expect(b.free(dir, needs)).toEqual({ total: 6, best: 6 });
    const task = offer();
    // Idle, and still not: on one that is only for migrations an idle worker always takes one.
    expect(await b.poll("desk", desk, 0, undefined, LOADED)).toEqual({ full: true });
    expect(await b.poll("pc", pc, 0, undefined, IDLE)).toMatchObject({ offer: { task } });
  });

  it("follows a mode changed while it runs, from the next task on", async () => {
    const { b, dir, join, offer } = open();
    const pc = join("pc", LOADED);
    set({ pc: { mode: "shared" } });
    const task = offer();
    expect(await b.poll("pc", pc, 0, undefined, LOADED)).toEqual({ full: true });
    set({ pc: { mode: "dedicated" } });
    expect(await b.poll("pc", pc, 0, undefined, LOADED)).toMatchObject({ offer: { task } });
    // The one it has goes on, and the next waits for its maximum.
    set({ pc: { mode: "dedicated", max: 1 } });
    offer();
    expect(await b.poll("pc", pc, 0, undefined, IDLE)).toEqual({ full: true });
    set({ pc: { mode: "dedicated", max: 2 } });
    expect(await b.poll("pc", pc, 0, undefined, IDLE)).toMatchObject({ offer: { task: "t2" } });
    expect(b.view(dir).workers[0]).toMatchObject({ running: 2, parallel: 2 });
  });

  it("counts a reading it could not make as no room, never as free", () => {
    const { b, dir, join } = open();
    for (const k of ["load1", "availableGB", "freeDiskGB", "swapUsedGB", "cores"] as const)
      join(k, { ...IDLE, [k]: null });
    join("silent-about-it");
    expect(b.view(dir).workers).toHaveLength(6);
    expect(b.free(dir, needs)).toEqual({ total: 0, best: 0 });
  });

  it("names a computer that stopped answering until it is back, and counts nothing of it", async () => {
    const { b, dir, join } = open(300);
    join("pc", IDLE);
    expect(b.machines(dir)).toMatchObject([{ name: "pc", slots: 6, running: 0 }]);
    const until = async (f: () => boolean) => {
      for (let i = 0; i < 200 && !f(); i++) await new Promise((next) => setTimeout(next, 10));
      expect(f()).toBe(true);
    };
    await until(() => b.machines(dir)[0]?.silent === true);
    expect(b.free(dir, needs).total).toBe(0);
    await until(() => !b.view(dir).workers.length);
    expect(b.machines(dir)).toEqual([
      { machine: "pc", name: "pc", silent: true, seenAt: expect.any(String) },
    ]);
    expect(b.machines("/elsewhere")).toEqual([]);
    join("pc", IDLE);
    expect(b.machines()).toMatchObject([{ name: "pc", slots: 6 }]);
  });

  it("is one computer when it joined two migrations: one row, and one ceiling for both", async () => {
    const { b, dir, join, offer } = open();
    set({ pc: { mode: "dedicated", max: 1 } });
    const here = join("pc", IDLE);
    b.join({ id: "pc" }, "/elsewhere", { name: "pc", browser: true, roles: [], room: IDLE });
    expect(b.machines()).toHaveLength(1);
    expect(b.free("/elsewhere", needs).total).toBe(1);
    offer();
    expect(await b.poll("pc", here, 0, undefined, IDLE)).toHaveProperty("offer");
    expect(b.free("/elsewhere", needs).total).toBe(0);
    expect(b.machines()).toMatchObject([{ running: 1 }]);
  });
});

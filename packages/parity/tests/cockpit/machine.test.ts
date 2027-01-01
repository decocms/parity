import { describe, expect, it } from "vitest";
import { fitChip, headerMachine, machineChips } from "../../../cockpit/src/lib/machine.ts";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { capacityParams } from "../../src/hub/milestones.ts";

/** The view the hub serves, built with the real `decideCapacity` so a chip and the command cannot drift. */
const view = (over: Partial<CapacityInputs> = {}) => {
  const params = capacityParams();
  const inputs: CapacityInputs = { cores: 10, load1: 2, availableGB: 12, swapUsedGB: 0, swapTotalGB: 8, freeDiskGB: 80, ...over };
  const c = decideCapacity(inputs, params);
  return {
    slots: c.slots,
    limitedBy: c.limitedBy,
    unknown: c.unknown as string[],
    advice: c.advice,
    inputs,
    terms: c.terms,
    params: { reserveGB: params.reserveGB, perAgentGB: params.perAgentGB, reserveDiskGB: params.reserveDiskGB, perAgentDiskGB: params.perAgentDiskGB, swapThreshold: params.swapThreshold, maxParallel: params.maxParallel },
  };
};
const chip = (over: Partial<CapacityInputs>, id: string) => {
  const chips = machineChips(view(over));
  expect(chips).toHaveLength(4); // floor: all four resources, or the loops below compare nothing
  expect(chips?.map((c) => c.id)).toEqual(["ram", "swap", "cpu", "disk"]);
  return chips?.find((c) => c.id === id) as NonNullable<typeof chips>[number];
};

describe("machine chips", () => {
  it("a healthy machine is four ok chips, none with an action", () => {
    const chips = machineChips(view()) ?? [];
    expect(chips).toHaveLength(4);
    for (const c of chips) {
      expect(c.tone, c.id).toBe("ok");
      expect(c.action).toBe("");
    }
  });

  it("swap high AND RAM short alerts, with the action", () => {
    const c = chip({ swapUsedGB: 7.5, availableGB: 3 }, "swap");
    expect(c.tone).toBe("warn");
    expect(c.action).toContain("aumentar o swap");
    expect(chip({ swapUsedGB: 7.5, availableGB: 1 }, "swap").tone).toBe("bad"); // under the reserve
  });

  it("swap high with RAM to spare is neutral and explains why (stale pages, not pressure)", () => {
    const c = chip({ swapUsedGB: 7.5, availableGB: 20 }, "swap");
    expect(c.tone).toBe("neutral");
    expect(c.why).toContain("RAM está sobrando");
    expect(c.action).toBe("");
  });

  it("disk below the reserve plus one agent alerts; below the reserve alone is bad", () => {
    const warn = chip({ freeDiskGB: 3.5 }, "disk");
    expect(warn.tone).toBe("warn");
    expect(warn.action).toContain("worktrees");
    expect(chip({ freeDiskGB: 2 }, "disk").tone).toBe("bad");
    expect(chip({ freeDiskGB: 4 }, "disk").tone).toBe("ok"); // exactly reserve + 1 agent still fits one
  });

  it("CPU alerts when the load passes the cores, bad at twice", () => {
    expect(chip({ load1: 10 }, "cpu").tone).toBe("ok");
    expect(chip({ load1: 11.8 }, "cpu").tone).toBe("warn");
    expect(chip({ load1: 20 }, "cpu").tone).toBe("bad");
  });

  it("RAM alerts below the reserve plus one agent", () => {
    expect(chip({ availableGB: 3 }, "ram").tone).toBe("warn");
    expect(chip({ availableGB: 1.5 }, "ram").tone).toBe("bad");
  });

  it("an unreadable measure is `?`, never ok, for each of the four", () => {
    const cases: Array<[string, Partial<CapacityInputs>]> = [
      ["ram", { availableGB: null }],
      ["swap", { swapUsedGB: null, swapTotalGB: null }],
      ["cpu", { load1: null }],
      ["disk", { freeDiskGB: null }],
    ];
    expect(cases).toHaveLength(4);
    for (const [id, over] of cases) {
      const c = chip(over, id);
      expect(c.value, id).toBe("?");
      expect(c.tone, id).toBe("unknown");
      expect(c.why).toContain("desconhecido");
    }
  });

  it("no swap configured is ok, not unknown", () => {
    const c = chip({ swapUsedGB: 0, swapTotalGB: 0 }, "swap");
    expect(c).toMatchObject({ value: "sem swap", tone: "ok" });
  });

  it("a view without the measurements (an older hub) draws nothing, not a row of ok", () => {
    expect(machineChips({ slots: 3, limitedBy: "memory", unknown: [] })).toBeNull();
    expect(machineChips(null)).toBeNull();
  });

  it("says how many agents fit and what limits it; no room is loud; an incomplete read is not neutral", () => {
    expect(fitChip(view({ availableGB: 5.5 }))).toMatchObject({ text: "cabem 2 · RAM", tone: "neutral" });
    expect(fitChip(view({ availableGB: 1 }))).toMatchObject({ text: "sem folga · RAM", tone: "bad" });
    expect(fitChip(view({ freeDiskGB: null })).tone).toBe("unknown");
  });
});

describe("the header's machine", () => {
  const ids = (over: Partial<CapacityInputs> = {}) => headerMachine(view(over))?.map((m) => m.id);
  it("memory, processor and disk are always there, in a healthy machine too", () => {
    expect(headerMachine(view())?.map((m) => [m.text, m.tone])).toEqual([["RAM 12 GB livres", "ok"], ["CPU 20% de 10 núcleos", "ok"], ["disco 80 GB livres", "ok"]]);
    expect(headerMachine(null)).toBeNull();
  });
  it("a short measure alerts and says what to do, and the others stay", () => {
    const [ram, ...rest] = headerMachine(view({ availableGB: 1 })) ?? [];
    expect(ram?.tone).toBe("bad");
    expect(ram?.title).toContain("O que fazer");
    expect(rest.map((m) => m.tone)).toEqual(["ok", "ok"]);
  });
  it("swap shows only when it alerts", () => {
    expect(ids({ swapUsedGB: 7.5, availableGB: 20 })).toEqual(["ram", "cpu", "disk"]); // stale pages, not pressure
    expect(ids({ swapUsedGB: 7.5, availableGB: 3 })).toEqual(["ram", "swap", "cpu", "disk"]);
    expect(headerMachine(view({ swapUsedGB: 7.5, availableGB: 3 }))?.find((m) => m.id === "swap")?.text).toBe("swap 7.5 GB de 8.0 GB em uso");
  });
  it("an unreadable measure is a ?, never ok", () => {
    const cpu = headerMachine(view({ load1: null }))?.find((m) => m.id === "cpu");
    expect([cpu?.text, cpu?.tone]).toEqual(["CPU ?", "unknown"]);
  });
});

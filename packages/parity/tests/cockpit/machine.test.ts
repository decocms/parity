import { describe, expect, it } from "vitest";
import { fitChip, headerMachine, machineChips } from "../../../cockpit/src/lib/machine.ts";
import {
  J,
  fitText,
  hasText,
  joinCommands,
  joinDefault,
  tasksText,
} from "../../../cockpit/src/lib/machines-text.ts";
import { type CapacityInputs, decideCapacity, defaultParams } from "../../src/commands/capacity.ts";

/** The view the hub serves, built with the real `decideCapacity` so a chip and the command cannot drift. */
const view = (over: Partial<CapacityInputs> = {}) => {
  const params = defaultParams();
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

  // #1137: a busy processor is short of an agent long before it alerts, and the header said nothing.
  it("says the computer has no room when no measure alerts, and only then", () => {
    const full = headerMachine(view({ load1: 9 })) ?? [];
    expect(full.map((m) => m.id)).toEqual(["ram", "cpu", "disk", "fit"]);
    expect(full.at(-1)).toMatchObject({ text: "sem folga · CPU", tone: "bad" });
    expect(ids({ availableGB: 1 })).toEqual(["ram", "cpu", "disk"]); // RAM alerts already
    expect(ids()).toEqual(["ram", "cpu", "disk"]);
  });
});

describe("several computers in the header", () => {
  const pc = (over: Partial<CapacityInputs> = {}, rest: object = {}) => ({ ...view({ cores: 12, load1: 2, availableGB: 12, totalGB: 15, freeDiskGB: 200, ...over }), machine: "pc", name: "PC", seenAt: "", ...rest });
  const mac = { cores: 10, load1: 9, availableGB: 1, totalGB: 16, freeDiskGB: 80 };
  const row = (others: object[], over: Partial<CapacityInputs> = mac) => headerMachine({ ...view(over), others } as never) ?? [];

  it("is the sum, and a full one beside a free one is not red for the whole", () => {
    expect(row([pc()]).map((m) => [m.text, m.tone])).toEqual([
      ["2 máquinas", "neutral"],
      ["RAM 13 GB livres de 31 GB", "ok"],
      ["CPU 50% de 22 núcleos", "ok"],
      ["disco 280 GB livres", "ok"],
    ]);
    expect(row([pc()])[1]?.title).toMatch(/^este computador: 1\.0 GB livres, abaixo da reserva[^\n]*\nPC: 12 GB livres, sobra para/);
    expect(row([pc({ availableGB: 1 })])[1]).toMatchObject({ text: "RAM 2.0 GB livres de 31 GB", tone: "bad" });
  });
  it("leaves out one that stopped answering and says so", () => {
    const [count, ram] = row([{ machine: "pc", name: "PC", silent: true, seenAt: "" }]);
    expect(count).toMatchObject({ text: "1 de 2 máquinas", tone: "warn" });
    expect(count?.title).toContain("PC: parou de responder, fora da soma");
    expect(ram).toMatchObject({ text: "RAM 1.0 GB livres de 16 GB", tone: "bad" });
    // Its last reading is still there until it is given up on: old, so not counted either.
    expect(row([pc({}, { silent: true })])[1]?.text).toBe("RAM 1.0 GB livres de 16 GB");
  });
  it("never counts an unreadable measure as free", () => {
    const some = row([pc({ availableGB: null })]);
    expect(some[1]).toMatchObject({ text: "RAM 1.0 GB livres de 16 GB", tone: "bad" });
    expect(some[1]?.title).toContain("PC: não deu para ler");
    expect(row([{ machine: "pc", name: "PC", seenAt: "" }])[1]?.title).toContain("PC: ainda não disse");
    expect(row([pc({ load1: null })], { ...mac, load1: null })[2]).toMatchObject({ text: "CPU ?", tone: "unknown" });
  });
  it("says no room only when none of them has any", () => {
    const busy = { availableGB: 12, load1: 9 };
    expect(row([pc()], busy).map((m) => m.id)).not.toContain("fit");
    expect(row([pc({ load1: 11.5 })], busy).at(-1)).toMatchObject({ id: "fit", text: "sem folga · CPU" });
  });
});

describe("one computer, in words (Máquinas)", () => {
  const limits = { mode: "dedicated", setBy: "default", max: 6, rule: "machine" } as const;
  const m = (over: object = {}) => ({ ...view(), slots: 4, running: 1, limits, ...over });
  it("says how many fit now and the rule or the resource that holds the number", () => {
    expect(tasksText(m())).toBe("1 de 6 tarefas");
    expect(fitText(m({ limitedBy: "cpu" })).text).toBe("cabem mais 4 agora: o limite é o processador");
    expect(fitText(m({ slots: 5 }))).toEqual({ more: 5, text: "cabem mais 5 agora: o limite é o tamanho do computador, 6 no total" });
    expect(fitText(m({ running: 2, limits: { ...limits, max: 3, rule: "manual" } })).text).toBe("cabe mais 1 agora: o limite é o máximo posto à mão, 3");
    expect(fitText(m({ running: 3, limits: { ...limits, max: 3, rule: "budget" } })).text).toBe("cheio: o teto escolhido para esta migração, 3");
    expect(fitText(m({ running: 0, slots: 0, limitedBy: "memory" })).text).toBe("apertado, mas pega uma tarefa de cada vez: o limite é a memória livre, com 2 GB guardados");
    expect(fitText(m({ slots: 0, limitedBy: "memory" })).text).toBe("sem espaço para mais uma agora: o limite é a memória livre, com 2 GB guardados");
  });
  it("never offers room on what nobody could read, or on one that is gone", () => {
    expect(fitText(m({ unknown: ["load1"], slots: 1 }))).toMatchObject({ more: 0, text: expect.stringContaining("não deu para ler") });
    expect(fitText({ silent: true }).more).toBeNull();
    expect(fitText({}).more).toBeNull();
    expect(hasText(view({ availableGB: null, load1: null }))).toContain("memória: não deu para ler · processador: não deu para ler");
    expect(hasText({})).toBe("ainda não disse o que tem");
  });
  it("gives the two commands that join another computer, as typed there", () => {
    const at = (origin: string) => joinCommands({ origin, migration: "acme", credential: "pmt_x" });
    expect(at("https://hub.example.com")).toEqual({
      commands: ["export PARITY_MACHINE_TOKEN=pmt_x", "parity worker join --hub https://hub.example.com --migration acme"],
    });
    expect(at("http://192.168.1.20:4400").commands[1]).toBe("parity worker join --hub http://192.168.1.20:4400 --migration acme --private-http");
    expect(at("http://localhost:4400").tunnel).toBe("ssh -N -R 4400:127.0.0.1:4400 outro-computador");
  });
  it("joins the migration that runs by default, not the first of the list", () => {
    const list = [
      { id: "store-a", runState: null },
      { id: "store-b", run: "paused" as const, runState: null },
      { id: "store-c", run: "running" as const, runState: null },
    ];
    expect(joinDefault(list)).toBe("store-c");
    // A run conducted elsewhere (a plugin session) reads as running in the log only.
    const logged = [
      { id: "store-a", runState: null },
      { id: "store-b", runState: { status: "running" as const, lastEventAt: null, ageMin: null } },
    ];
    expect(joinDefault(logged as never)).toBe("store-b");
    expect(joinDefault([{ id: "store-a", runState: null }])).toBe("store-a");
    expect(joinDefault([])).toBeUndefined();
  });
  it("says why a joined computer has no task while the setup runs on the hub's", () => {
    expect(J.hubOnly(true)).toBe(
      "sem tarefa agora: a preparação roda no computador do hub; recebe agentes quando a migração das páginas começar",
    );
    expect(J.hubOnly(false)).toContain("roda no computador do hub");
  });
});

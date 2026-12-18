import { describe, expect, it } from "vitest";
import { ESTIMATE_NOTE, MARGIN_NOTE, PLAN_LABEL, ROUTING_NOTE, buildWindow, etaText, listText, parseList, scopeText, stateText, usageText, windowText } from "../../../cockpit/src/lib/accounts.ts";
import type { AccountUsage } from "../../../cockpit/src/lib/hub.ts";

const usage = (over: Partial<AccountUsage> = {}): AccountUsage => ({
  estimated: true,
  used5h: 400_000,
  usedWeek: 1_400_000,
  allowance: { fiveHour: 1_000_000, week: 10_000_000 },
  pct5h: 0.4,
  pctWeek: 0.14,
  etaMs: 6 * 3_600_000,
  basis: "recent-rate",
  ...over,
});

describe("accounts screen logic", () => {
  it("has a label for every plan the server offers (floor) and says what is estimated", () => {
    expect(Object.keys(PLAN_LABEL)).toEqual(["pro", "max5x", "max20x", "team", "api", "other"]);
    expect(ESTIMATE_NOTE).toMatch(/Estimativa/);
    expect(ROUTING_NOTE).toMatch(/Subagentes/);
    // the meter is partial and the page must not present it as reliable
    expect(ESTIMATE_NOTE).toMatch(/NÃO inclui a sessão do orquestrador/);
    expect(ESTIMATE_NOTE).toMatch(/subestimar/);
    expect(MARGIN_NOTE).toMatch(/Desligada por padrão/);
    expect(scopeText({})).toBe("contas: todas · papéis: todos");
    expect(scopeText({ labels: ["acct-a"], roles: ["other"] })).toBe("contas: acct-a · papéis: other");
  });

  it("marks every number as an estimate and never invents one for a plan with no allowance", () => {
    expect(usageText(usage())).toBe("≈ 40% das 5h · ≈ 14% da semana (400k / 1.4M)");
    expect(etaText(usage())).toBe("≈ 6h00 até o limite (estimativa)");
    const none = usage({ allowance: null, pct5h: null, pctWeek: null, etaMs: null, basis: "no-allowance" });
    expect(usageText(none)).toContain("não estimado");
    expect(etaText(none)).toBe("sem estimativa");
    expect(etaText(usage({ basis: "limited", etaMs: 0 }))).toContain("observado");
    expect(etaText(usage({ basis: "no-recent-use", etaMs: null }))).toBe("sem uso na última hora");
  });

  it("states and windows read back plainly", () => {
    expect(stateText({ state: "parked", limitedUntil: null })).toBe("pausada");
    expect(stateText({ state: "limited", limitedUntil: "2026-03-04T15:30:00.000Z" })).toBe("no limite até 15:30 UTC");
    expect(stateText({ state: "active", limitedUntil: null })).toBe("ativa");
    expect(windowText(null)).toBe("sempre");
    expect(windowText({ days: [1, 2], from: "22:00", to: "06:00", tz: "UTC" })).toBe("seg, ter 22:00–06:00 (UTC)");
    expect(windowText({ days: [0, 1, 2, 3, 4, 5, 6], from: "00:00", to: "12:00", tz: "UTC" })).toContain("todos os dias");
    expect(listText([], "todos")).toBe("todos");
    expect(listText(["haiku"])).toBe("haiku");
  });

  it("validates the window form before it is sent", () => {
    expect(buildWindow({ days: [], from: "", to: "", tz: "UTC" })).toBeNull(); // empty = always
    expect(buildWindow({ days: [], from: "09:00", to: "10:00", tz: "UTC" })).toMatch(/ao menos um dia/);
    expect(buildWindow({ days: [1], from: "", to: "10:00", tz: "UTC" })).toMatch(/HH:MM/);
    expect(buildWindow({ days: [1], from: "10:00", to: "10:00", tz: "UTC" })).toMatch(/iguais/);
    expect(buildWindow({ days: [1], from: "09:00", to: "10:00", tz: " " })).toMatch(/fuso/);
    expect(buildWindow({ days: [3, 1], from: "22:00", to: "06:00", tz: " UTC " })).toEqual({ days: [1, 3], from: "22:00", to: "06:00", tz: "UTC" });
  });

  it("parses the roles field", () => {
    expect(parseList("Orchestrator, reviewer  other,orchestrator")).toEqual(["orchestrator", "reviewer", "other"]);
    expect(parseList("  ")).toEqual([]);
  });
});

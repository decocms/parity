import { describe, expect, it } from "vitest";
import { RUN_TONE, S } from "../../../cockpit/src/lib/strings.ts";

describe("hub strings", () => {
  it("every run status has a label and a tone, so a chip never renders a raw key", () => {
    const keys = Object.keys(RUN_TONE);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(S.status[k], k).toBeTruthy();
  });
  it("counts read as numbers with their unit", () => {
    expect(S.ms.readinessValue(1, 10)).toBe("1 de 10 itens ok");
    expect(S.ms.flowsValue(0, 2)).toBe("0 de 2 passando");
  });
});

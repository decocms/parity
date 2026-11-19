import { describe, expect, it } from "vitest";
import { RUN_TONE, S, STATUS_TONE, statusTone, statusWord } from "../../../cockpit/src/lib/strings.ts";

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

describe("status vocabulary", () => {
  it("every toned status has a PT-BR word, and an unknown one is shown as written", () => {
    const keys = Object.keys(STATUS_TONE);
    expect(keys.length).toBeGreaterThan(10);
    for (const k of keys) expect(S.cardStatus[k], k).toBeTruthy();
    expect(statusWord("in-progress")).toBe("Em andamento");
    expect(statusWord("brand-new")).toBe("brand-new");
    expect(statusTone("brand-new")).toBe("neutral");
  });
  it("the words the board uses are Portuguese, not the raw plan keys", () => {
    for (const k of ["pending", "partial", "done", "ported", "queued", "deferred", "resolved", "merged"]) expect(statusWord(k)).not.toBe(k);
  });
});

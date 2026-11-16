import { describe, expect, it } from "vitest";
import { TOLERANCES } from "../../src/checks/tolerances.ts";

const entries = Object.entries(TOLERANCES).flatMap(([group, rows]) =>
  Object.entries(rows).map(([key, t]) => ({ id: `${group}.${key}`, ...t })),
);

describe("TOLERANCES", () => {
  it("is not empty (a walk over an empty table would pass vacuously)", () => {
    // The table held 63 entries when written; a floor well under that still
    // catches a mass deletion or a broken `satisfies` that flattens it to {}.
    expect(entries.length).toBeGreaterThanOrEqual(55);
  });

  it("gives every entry a note, a unit and a finite value", () => {
    for (const e of entries) {
      expect(e.note.trim().length, `${e.id} note`).toBeGreaterThan(0);
      expect(e.unit.trim().length, `${e.id} unit`).toBeGreaterThan(0);
      expect(Number.isFinite(e.value), `${e.id} value`).toBe(true);
    }
  });

  it("uses only the three documented bases", () => {
    for (const e of entries) expect(["measured", "assumed", "spec"], e.id).toContain(e.basis);
  });

  it("keeps the page-height severity scale (moved from the check, no value change)", () => {
    const v = TOLERANCES.visual;
    expect([v.heightLowMaxPx.value, v.heightLowMaxPct.value, v.heightHighMinPct.value]).toEqual([
      50, 2, 10,
    ]);
  });
});

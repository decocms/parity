import { describe, expect, it } from "vitest";
import { buildLabelAliases, canonicalLabel, resolveAliases } from "../../src/migrate/aliases.ts";
import type { MigrationPlan, PlanComponent } from "../../src/migrate/plan.ts";

const component = (over: Partial<PlanComponent> & { name: string }): PlanComponent => ({
  role: over.name,
  scope: "page",
  origin: "source",
  status: "pending",
  file: null,
  ...over,
});

const planWith = (components: PlanComponent[]): MigrationPlan =>
  ({
    url: "https://example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "deco-fresh", label: "deco", dir: null, notes: [] },
    target: { name: null },
    pages: [],
    components,
  }) as unknown as MigrationPlan;

describe("buildLabelAliases", () => {
  // The three spellings that actually appear in markup: deco's manifest key,
  // the shorter `data-section` value, and the component name the port uses.
  it("maps every spelling of a source file to the cand component name", () => {
    const aliases = buildLabelAliases(
      planWith([component({ name: "HeroSlideshow", file: "site/sections/Hero/HeroBannerV2.tsx" })]),
    );
    for (const spelling of [
      "site/sections/Hero/HeroBannerV2.tsx",
      "Hero/HeroBannerV2.tsx",
      "HeroBannerV2.tsx",
      "HeroBannerV2",
    ]) {
      expect(canonicalLabel(aliases, spelling)).toBe("HeroSlideshow");
    }
  });

  // Both sides canonicalise to the same string without either knowing about
  // the other — that is the whole mechanism.
  it("leaves the cand name alone, so both sides meet at it", () => {
    const aliases = buildLabelAliases(
      planWith([component({ name: "HeroSlideshow", file: "sections/HeroBannerV2.tsx" })]),
    );
    expect(canonicalLabel(aliases, "HeroSlideshow")).toBe("HeroSlideshow");
  });

  it("passes an unknown label through unchanged", () => {
    const aliases = buildLabelAliases(planWith([]));
    expect(canonicalLabel(aliases, "Footer/Newsletter.tsx")).toBe("Footer/Newsletter.tsx");
  });

  // A spelling two rows both claim resolves to neither. A wrong pairing prints
  // a confident delta table about two unrelated elements, which is worse than
  // an honestly unpaired node.
  it("drops a spelling that two components both claim", () => {
    const aliases = buildLabelAliases(
      planWith([
        component({ name: "HeroA", file: "site/sections/A/Banner.tsx" }),
        component({ name: "HeroB", file: "site/other/A/Banner.tsx" }),
      ]),
    );
    expect(canonicalLabel(aliases, "A/Banner.tsx")).toBe("A/Banner.tsx");
    // The full paths are unambiguous, so those still resolve.
    expect(canonicalLabel(aliases, "site/sections/A/Banner.tsx")).toBe("HeroA");
  });

  it("reads the label out of a captured attribute selector", () => {
    const aliases = buildLabelAliases(
      planWith([component({ name: "Menu", selector: '[data-section="Header/Menu"]' })]),
    );
    expect(canonicalLabel(aliases, "Header/Menu")).toBe("Menu");
  });
});

describe("resolveAliases", () => {
  it("is a no-op without --plan-dir", () => {
    const { aliases, note } = resolveAliases(undefined);
    expect(aliases.size).toBe(0);
    expect(note).toBeNull();
  });

  // Silence would leave the reader unable to tell a loaded table from a missing
  // one, and the table changes which nodes paired.
  it("says so when the dir holds no plan", () => {
    const { note } = resolveAliases("/tmp/parity-no-such-plan-dir");
    expect(note).toContain("no migration-plan.json");
  });
});

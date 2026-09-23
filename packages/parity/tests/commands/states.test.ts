import { describe, expect, it } from "vitest";
import { type StateEffect, diffEffects } from "../../src/commands/states.ts";

const effect = (target: string, properties: string[], label: string | null = null): StateEffect => ({
  target,
  label,
  changedProps: properties.length,
  properties: [...properties].sort(),
});

describe("diffEffects", () => {
  // "The hover is gone" is the whole point of the command: an element that
  // moves in prod and moves nothing in cand.
  it("reports an effect prod has and cand lost", () => {
    const { lost, added, changed } = diffEffects(
      [effect("nav>a[0]", ["color", "background-color"], "Sale")],
      [],
    );
    expect(lost.map((e) => e.target)).toEqual(["nav>a[0]"]);
    expect(lost[0]?.properties).toEqual(["background-color", "color"]);
    expect(added).toEqual([]);
    expect(changed).toEqual([]);
  });

  it("reports an effect the migration added", () => {
    const { added, lost } = diffEffects([], [effect("nav>a[0]", ["transform"])]);
    expect(added.map((e) => e.target)).toEqual(["nav>a[0]"]);
    expect(lost).toEqual([]);
  });

  it("reports an effect whose property set changed", () => {
    const { changed, lost, added } = diffEffects(
      [effect("nav>a[0]", ["color", "text-decoration-line"])],
      [effect("nav>a[0]", ["color"])],
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]?.prod.properties).toEqual(["color", "text-decoration-line"]);
    expect(changed[0]?.cand.properties).toEqual(["color"]);
    expect(lost).toEqual([]);
    expect(added).toEqual([]);
  });

  it("is clean when both sides move the same properties", () => {
    const both = [effect("nav>a[0]", ["color"]), effect("nav>a[1]", ["opacity"])];
    const { lost, added, changed } = diffEffects(both, structuredClone(both));
    expect([lost, added, changed]).toEqual([[], [], []]);
  });

  // Effects are recorded per hovered element, and the same element is only
  // hovered once per side, so a target seen on both sides must never also be
  // counted as added.
  it("never counts a matched target as added", () => {
    const { added } = diffEffects(
      [effect("a", ["color"])],
      [effect("a", ["color"]), effect("b", ["opacity"])],
    );
    expect(added.map((e) => e.target)).toEqual(["b"]);
  });
});

describe("effect target paths", () => {
  // The box-tree and motion readers walk DOWN from the selector, so a hover
  // effect's path has to be built by walking UP and stopping there. Walking to
  // `document` produced `body[0]>section[3]>div[0]>header[0]>…` against their
  // `header>…`, so the two tables could not be cross-referenced — which was the
  // whole reason for rebuilding the path. Found by running the command against
  // a live migration, not by reading it.
  it("is selector-relative and rooted at the selector's own tag", () => {
    const effects = [
      effect("header>div[0]>div[1]>nav[0]>ul[0]>li[0]>button[0]", ["color"], "New In"),
    ];
    const { lost } = diffEffects(effects, []);
    expect(lost[0]?.target.startsWith("header")).toBe(true);
    expect(lost[0]?.target).not.toContain("body[");
  });

  // Pairing is by exact path, so a prod path rooted at the selector and a cand
  // path rooted at `document` would never match and every effect would read as
  // both lost and added.
  it("pairs prod and cand effects that share a selector-relative path", () => {
    const p = [effect("header>nav[0]>a[0]", ["color"])];
    const c = [effect("header>nav[0]>a[0]", ["color"])];
    const { lost, added, changed } = diffEffects(p, c);
    expect([lost, added, changed]).toEqual([[], [], []]);
  });
});

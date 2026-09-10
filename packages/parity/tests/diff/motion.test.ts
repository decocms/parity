import { describe, expect, it } from "vitest";
import {
  diffMotion,
  formatMotionDiff,
  groupMotionFindings,
  isMotionClean,
  type MotionDiff,
  type MotionFinding,
} from "../../src/diff/motion.ts";
import type { KeyframesRule, MotionNode, MotionSnapshot } from "../../src/engine/motion.ts";

const noMotion = {
  transition: { properties: [], durationsMs: [], delaysMs: [], easings: [] },
  animation: { names: [], durationsMs: [], delaysMs: [], easings: [], iterationCounts: [] },
  keyframes: {},
};

const node = (over: Partial<MotionNode> & { key: string }): MotionNode => ({
  tag: "a",
  label: null,
  reason: "interactive",
  ...noMotion,
  ...over,
});

const snap = (nodes: MotionNode[], truncated = false): MotionSnapshot => ({
  found: true,
  nodes,
  truncated,
});

const transition = (
  properties: string[],
  durationMs: number,
  easing = "ease",
  delayMs = 0,
): MotionNode["transition"] => ({
  properties,
  durationsMs: properties.map(() => durationMs),
  delaysMs: properties.map(() => delayMs),
  easings: [easing],
});

const kf = (name: string, steps: KeyframesRule["steps"]): KeyframesRule => ({ name, steps });

describe("diffMotion — transitions", () => {
  // The finding people actually report is "the hover is instant now". It has to
  // outrank every timing nuance, because a lost transition is a lost effect and
  // a 50ms difference is a feel.
  it("reports a transition prod has and cand lost, and ranks it first", () => {
    const p = snap([
      node({ key: "a", transition: transition(["color", "background-color"], 300, "cubic-bezier(.4,0,.2,1)") }),
      node({ key: "b", transition: transition(["opacity"], 200) }),
    ]);
    const c = snap([node({ key: "a" }), node({ key: "b", transition: transition(["opacity"], 150) })]);
    const d = diffMotion(p, c);
    expect(d.findings[0]?.kind).toBe("missing-transition");
    expect(d.findings[0]?.detail).toContain("color, background-color");
    expect(d.findings[0]?.detail).toContain("instant");
  });

  it("reports a transition the migration ADDED", () => {
    const d = diffMotion(
      snap([node({ key: "a" })]),
      snap([node({ key: "a", transition: transition(["transform"], 250) })]),
    );
    expect(d.findings[0]?.kind).toBe("extra-transition");
  });

  it("reports a differing property set", () => {
    const d = diffMotion(
      snap([node({ key: "a", transition: transition(["color", "background-color"], 300) })]),
      snap([node({ key: "a", transition: transition(["color"], 300) })]),
    );
    expect(d.findings.map((f) => f.kind)).toContain("property-set");
  });

  it("reports duration, easing and delay separately", () => {
    const d = diffMotion(
      snap([node({ key: "a", transition: transition(["color"], 300, "ease", 0) })]),
      snap([node({ key: "a", transition: transition(["color"], 150, "linear", 50) })]),
    );
    expect(d.findings.map((f) => f.kind).sort()).toEqual(["delay", "duration", "easing"]);
  });

  // `transition-property: color` with `0s` is not a transition. Treating it as
  // one would report a "lost transition" on every element that declares the
  // property but never animates it, which is most of a Tailwind site.
  it("treats a zero duration as no transition", () => {
    const p = snap([node({ key: "a", transition: transition(["color"], 0) })]);
    const c = snap([node({ key: "a", transition: transition(["color"], 0) })]);
    expect(isMotionClean(diffMotion(p, c))).toBe(true);
  });

  it("is order-insensitive about the property set", () => {
    const d = diffMotion(
      snap([node({ key: "a", transition: transition(["color", "opacity"], 300) })]),
      snap([node({ key: "a", transition: transition(["opacity", "color"], 300) })]),
    );
    expect(isMotionClean(d)).toBe(true);
  });
});

describe("diffMotion — animations", () => {
  it("reports an animation prod has and cand lost", () => {
    const d = diffMotion(
      snap([
        node({
          key: "a",
          animation: { names: ["pulse"], durationsMs: [1000], delaysMs: [0], easings: ["linear"], iterationCounts: ["infinite"] },
          keyframes: { pulse: kf("pulse", [{ offset: "0%", declarations: { opacity: "1" } }]) },
        }),
      ]),
      snap([node({ key: "a" })]),
    );
    expect(d.findings[0]?.kind).toBe("missing-animation");
  });

  // Animation names differ across stacks as a matter of course — a hashed
  // CSS-module name against a Tailwind one. Comparing names would report every
  // ported animation as broken, so the keyframe STEPS are the comparison.
  it("compares keyframe steps, not animation names", () => {
    const steps = [
      { offset: "0%", declarations: { opacity: "0" } },
      { offset: "100%", declarations: { opacity: "1" } },
    ];
    const p = snap([
      node({
        key: "a",
        animation: { names: ["fadeIn"], durationsMs: [300], delaysMs: [0], easings: ["ease"], iterationCounts: ["1"] },
        keyframes: { fadeIn: kf("fadeIn", steps) },
      }),
    ]);
    const c = snap([
      node({
        key: "a",
        animation: { names: ["_a1b2c3"], durationsMs: [300], delaysMs: [0], easings: ["ease"], iterationCounts: ["1"] },
        keyframes: { _a1b2c3: kf("_a1b2c3", steps) },
      }),
    ]);
    expect(isMotionClean(diffMotion(p, c))).toBe(true);
  });

  it("reports keyframe bodies that actually differ", () => {
    const p = snap([
      node({
        key: "a",
        animation: { names: ["x"], durationsMs: [300], delaysMs: [0], easings: ["ease"], iterationCounts: ["1"] },
        keyframes: { x: kf("x", [{ offset: "0%", declarations: { opacity: "0" } }, { offset: "100%", declarations: { opacity: "1" } }]) },
      }),
    ]);
    const c = snap([
      node({
        key: "a",
        animation: { names: ["y"], durationsMs: [300], delaysMs: [0], easings: ["ease"], iterationCounts: ["1"] },
        keyframes: { y: kf("y", [{ offset: "0%", declarations: { transform: "scale(0)" } }]) },
      }),
    ]);
    expect(diffMotion(p, c).findings.map((f) => f.kind)).toContain("keyframes");
  });
});

describe("diffMotion — pairing", () => {
  it("pairs by structural key, then by a unique label", () => {
    const p = snap([node({ key: "a>b[0]", label: "buy", transition: transition(["color"], 300) })]);
    const c = snap([node({ key: "a>div[0]>b[0]", label: "buy", transition: transition(["color"], 300) })]);
    const d = diffMotion(p, c);
    expect(d.matched).toBe(1);
    expect(isMotionClean(d)).toBe(true);
  });

  // Two stacks nest a section differently, so an index that happens to match is
  // weaker evidence than a name that does. Here the label and the path disagree
  // and the label has to win, or the finding is about the wrong element.
  it("prefers the label over a colliding structural path", () => {
    const p = snap([node({ key: "hdr>div[0]", label: "nav", transition: transition(["color"], 300) })]);
    const c = snap([
      node({ key: "hdr>div[0]", label: "mobile", transition: transition(["color"], 50) }),
      node({ key: "hdr>div[1]>div[0]", label: "nav", transition: transition(["color"], 300) }),
    ]);
    const d = diffMotion(p, c);
    expect(d.matched).toBe(1);
    // Clean, because the 300ms nav paired with the 300ms nav. Had the path won,
    // the report would have been a 300ms → 50ms duration finding about the
    // mobile row.
    expect(isMotionClean(d)).toBe(true);
  });

  it("resolves the two sides' spellings of one component through the alias table", () => {
    const p = snap([
      node({ key: "a", label: "Hero/HeroBannerV2.tsx", transition: transition(["opacity"], 300) }),
    ]);
    const c = snap([node({ key: "z", label: "HeroSlideshow", transition: transition(["opacity"], 300) })]);
    expect(diffMotion(p, c).matched).toBe(0);
    const aliases = new Map([["Hero/HeroBannerV2.tsx", "HeroSlideshow"]]);
    expect(diffMotion(p, c, { aliases }).matched).toBe(1);
  });

  it("ignores a label that appears more than once on the cand side", () => {
    const p = snap([node({ key: "x", label: "L" })]);
    const c = snap([node({ key: "y", label: "L" }), node({ key: "z", label: "L" })]);
    const d = diffMotion(p, c);
    expect(d.matched).toBe(0);
    expect(d.findings[0]?.kind).toBe("only-in-prod");
  });

  it("never pairs one cand node with two prod nodes", () => {
    const p = snap([node({ key: "a", label: "L" }), node({ key: "b", label: "L" })]);
    const c = snap([node({ key: "a", label: "L" })]);
    const d = diffMotion(p, c);
    expect(d.matched).toBe(1);
    expect(d.findings.filter((f) => f.kind === "only-in-prod")).toHaveLength(1);
  });

  it("carries truncation through from either side", () => {
    expect(diffMotion(snap([], true), snap([])).truncated).toBe(true);
    expect(diffMotion(snap([]), snap([], true)).truncated).toBe(true);
  });

  it("is stable across runs", () => {
    const mk = (keys: string[]) =>
      snap(keys.map((k) => node({ key: k, transition: transition(["color"], 300) })));
    const d = diffMotion(mk(["z", "a"]), snap([]));
    expect(d.findings.map((f) => f.key)).toEqual(["a", "z"]);
  });
});

describe("formatMotionDiff", () => {
  it("says clean with the matched count", () => {
    const out = formatMotionDiff(diffMotion(snap([node({ key: "a" })]), snap([node({ key: "a" })])));
    expect(out).toContain("clean");
    expect(out).toContain("1 interactive");
  });

  it("prints the kind and the fixer-ready detail", () => {
    const out = formatMotionDiff(
      diffMotion(
        snap([node({ key: "hdr>a[0]", transition: transition(["color"], 300, "linear") })]),
        snap([node({ key: "hdr>a[0]" })]),
      ),
    );
    expect(out).toContain("hdr>a[0]");
    expect(out).toContain("missing-transition");
    expect(out).toContain("300ms");
  });

  it("flags truncation rather than implying a clean bill", () => {
    expect(formatMotionDiff(diffMotion(snap([], true), snap([])))).toContain("TRUNCATED");
  });
});

describe("groupMotionFindings", () => {
  const f = (key: string, kind: MotionFinding["kind"], detail: string, weight = 50): MotionFinding => ({
    key,
    label: null,
    kind,
    detail,
    weight,
  });

  // The element cap names only some of a sibling set, and a reader patches what
  // is named. On a real migration `transition-colors` was reported on three
  // elements and sat on several more — the desktop row, the nav container, the
  // account/wishlist/bag pills — all carrying the identical declaration.
  // Patching the named ones left the rest animating, and the team found the
  // siblings by hand.
  it("groups the identical declaration across siblings", () => {
    const groups = groupMotionFindings([
      f("a", "extra-transition", "cand transitions color; prod does not"),
      f("b", "extra-transition", "cand transitions color; prod does not"),
      f("c", "extra-transition", "cand transitions color; prod does not"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.keys).toEqual(["a", "b", "c"]);
  });

  it("keeps different declarations apart", () => {
    const groups = groupMotionFindings([
      f("a", "extra-transition", "cand transitions color; prod does not"),
      f("b", "extra-transition", "cand transitions width; prod does not"),
    ]);
    expect(groups).toHaveLength(2);
  });

  it("orders by weight, then by group size, then stably", () => {
    const groups = groupMotionFindings([
      f("z", "duration", "duration 300ms -> 150ms", 20),
      f("a", "missing-transition", "prod transitions color; cand has none", 100),
      f("b", "missing-transition", "prod transitions color; cand has none", 100),
    ]);
    expect(groups[0]?.kind).toBe("missing-transition");
    expect(groups[0]?.keys).toEqual(["a", "b"]);
  });
});

describe("formatMotionDiff — grouping", () => {
  const mk = (findings: MotionFinding[]): MotionDiff => ({ matched: 5, findings, truncated: false });

  it("names every element in a group, not just the first", () => {
    const out = formatMotionDiff(
      mk([
        { key: "row", label: null, kind: "extra-transition", detail: "cand transitions color", weight: 70 },
        { key: "nav", label: null, kind: "extra-transition", detail: "cand transitions color", weight: 70 },
        { key: "pill", label: null, kind: "extra-transition", detail: "cand transitions color", weight: 70 },
      ]),
    );
    expect(out).toContain("row (+2 more)");
    expect(out).toContain("also: nav");
    expect(out).toContain("also: pill");
  });

  // "div has no counterpart" repeated eight times is not eight findings, the
  // elements in it are unrelated to each other, and the box-tree diff already
  // reports structural divergence properly. Printing them here buried the
  // motion findings only this diff can produce.
  it("collapses structural rows to a count and points at the box tree", () => {
    const out = formatMotionDiff(
      mk([
        { key: "a", label: null, kind: "only-in-prod", detail: "div has no counterpart", weight: 40 },
        { key: "b", label: null, kind: "only-in-prod", detail: "div has no counterpart", weight: 40 },
        { key: "c", label: null, kind: "extra-transition", detail: "cand transitions color", weight: 70 },
      ]),
    );
    expect(out).toContain("2 element(s) had no counterpart");
    expect(out).toContain("see the box-tree diff");
    expect(out).not.toContain("also: b");
  });

  it("says so when the only findings were structural", () => {
    const out = formatMotionDiff(
      mk([{ key: "a", label: null, kind: "only-in-prod", detail: "div has no counterpart", weight: 40 }]),
    );
    expect(out).toContain("no motion differences on paired elements");
  });
});

describe("diffMotion — the transition moved one level down", () => {
  const withTransition = (
    key: string,
    properties: string[],
    durationMs: number,
    easing = "ease",
  ): MotionNode => node({ key, transition: transition(properties, durationMs, easing) });

  // Reported from a live migration. Prod animates an outer floating card; the
  // port animates the inner panel inside it. "cand has no transition" was true
  // of the NODE the harness mounted and false of the COMPONENT — the same
  // mistake as comparing the wrong element, one level down instead of one level
  // over. The effect exists; the node carrying it differs.
  it("reports a descendant carrying the transition instead of calling it missing", () => {
    const p = snap([withTransition("panel", ["opacity"], 300, "cubic-bezier(0.16, 1, 0.3, 1)")]);
    const c = snap([
      node({ key: "panel" }),
      withTransition("panel>div[0]", ["opacity"], 200, "ease-in"),
    ]);
    const d = diffMotion(p, c);
    expect(d.findings.map((f) => f.kind)).toEqual(["moved-to-descendant"]);
    expect(d.findings[0]?.detail).toContain("panel>div[0]");
    expect(d.findings[0]?.detail).toContain("200ms");
  });

  it("still calls it missing when no descendant declares it either", () => {
    const p = snap([withTransition("panel", ["opacity"], 300)]);
    const c = snap([node({ key: "panel" }), node({ key: "panel>div[0]" })]);
    const d = diffMotion(p, c);
    expect(d.findings[0]?.kind).toBe("missing-transition");
    expect(d.findings[0]?.detail).toContain("no descendant of it declares one either");
  });

  // A descendant is only relevant if it transitions a property prod was
  // transitioning. Anything else is a different effect on a different node.
  it("ignores a descendant transitioning unrelated properties", () => {
    const p = snap([withTransition("panel", ["opacity"], 300)]);
    const c = snap([node({ key: "panel" }), withTransition("panel>div[0]", ["transform"], 200)]);
    expect(diffMotion(p, c).findings[0]?.kind).toBe("missing-transition");
  });

  it("accepts `transition: all` on a descendant as covering the property", () => {
    const p = snap([withTransition("panel", ["opacity"], 300)]);
    const c = snap([node({ key: "panel" }), withTransition("panel>div[0]", ["all"], 200)]);
    expect(diffMotion(p, c).findings[0]?.kind).toBe("moved-to-descendant");
  });

  // A zero-duration declaration on a descendant is not a transition, so it
  // must not rescue a genuinely missing one.
  it("does not count a zero-duration descendant", () => {
    const p = snap([withTransition("panel", ["opacity"], 300)]);
    const c = snap([node({ key: "panel" }), withTransition("panel>div[0]", ["opacity"], 0)]);
    expect(diffMotion(p, c).findings[0]?.kind).toBe("missing-transition");
  });

  // Label pairing matches across divergent structure on purpose, so the two
  // paths routinely differ — and a finding that names only prod's leaves the
  // reader unable to check which element was actually read.
  it("names the cand node when label pairing crossed a structural difference", () => {
    const p = snap([node({ key: "hdr>panel[0]", label: "MegaMenu", transition: transition(["opacity"], 300) })]);
    const c = snap([node({ key: "hdr>div[0]>div[2]>panel[0]", label: "MegaMenu" })]);
    const d = diffMotion(p, c);
    expect(d.findings[0]?.candKey).toBe("hdr>div[0]>div[2]>panel[0]");
    expect(formatMotionDiff(d)).toContain("cand node: hdr>div[0]>div[2]>panel[0]");
  });

  it("omits the cand node when both sides sit at the same path", () => {
    const p = snap([withTransition("panel", ["opacity"], 300)]);
    const c = snap([withTransition("panel", ["opacity"], 150)]);
    expect(diffMotion(p, c).findings[0]?.candKey).toBeUndefined();
  });
});


describe("formatMotionDiff — the empty read", () => {
  // Zero findings has two causes and only one of them is evidence. A selector
  // that matched a container with no interactive descendants reports the same
  // count as a component whose every hover survived the port.
  it("distinguishes nothing to compare from clean", () => {
    expect(formatMotionDiff(diffMotion(snap([]), snap([])))).toContain("nothing to compare");
    const one = [node({ key: "a", transition: transition(["color"], 300) })];
    expect(formatMotionDiff(diffMotion(snap(one), snap(structuredClone(one))))).toContain("clean");
  });
});

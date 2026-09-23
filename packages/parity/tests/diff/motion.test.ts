import { describe, expect, it } from "vitest";
import { diffMotion, formatMotionDiff, isMotionClean } from "../../src/diff/motion.ts";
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

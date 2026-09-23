/**
 * Motion parity — comparing what a component DOES, not just how it looks at rest.
 *
 * `parity migrate`'s interaction capture says so in its own header: *"'Light' =
 * NO live exercising."* It records whether a `:hover` rule exists and what the
 * computed `transition` shorthand is. Nothing is hovered, focused or scrubbed,
 * `@keyframes` bodies are never read, and the theme keeps motion as two bags of
 * scalars (durations, easings) with no attachment to the elements that use them.
 *
 * So "the hover effects are not the same" — said three times in one real
 * session — had no instrument behind it. This is that instrument's pure half:
 * given two motion snapshots (see `../engine/motion.ts` for the reader), report
 * what differs, per element, in terms a fixer can act on.
 */

import type { KeyframesRule, MotionNode, MotionSnapshot } from "../engine/motion.ts";
import { canonicalLabel, type LabelAliases } from "../migrate/aliases.ts";

export type MotionFindingKind =
  | "moved-to-descendant"
  | "missing-transition"
  | "extra-transition"
  | "property-set"
  | "duration"
  | "easing"
  | "delay"
  | "missing-animation"
  | "extra-animation"
  | "keyframes"
  | "only-in-prod"
  | "only-in-cand";

export interface MotionFinding {
  /** Structural path of the element on the PROD side. */
  key: string;
  /**
   * Structural path on the CAND side, when it differs from `key`.
   *
   * Label pairing matches elements across divergent structure on purpose, so
   * the two paths routinely differ — and a finding that names only one of them
   * leaves the reader unable to check which node was actually read. That is how
   * "cand has no transition" gets believed about the wrong element.
   */
  candKey?: string;
  label: string | null;
  kind: MotionFindingKind;
  /** One line, already phrased for a fixer. */
  detail: string;
  /** Bigger sorts first. */
  weight: number;
}

export interface MotionDiff {
  matched: number;
  findings: MotionFinding[];
  truncated: boolean;
}

/**
 * A transition that exists on one side and not the other is the finding people
 * actually report ("the hover is instant now"). A timing difference on a
 * transition both sides have is real but secondary — it is felt, not seen.
 */
const WEIGHT: Record<MotionFindingKind, number> = {
  // Structural, not a lost effect: the transition exists, on a different node.
  // Weighted below a genuine loss and above a timing nuance.
  "moved-to-descendant": 45,
  "missing-transition": 100,
  "missing-animation": 100,
  "extra-transition": 70,
  "extra-animation": 70,
  keyframes: 60,
  "property-set": 50,
  "only-in-prod": 40,
  "only-in-cand": 30,
  duration: 20,
  easing: 15,
  delay: 10,
};

function finding(
  node: { key: string; label: string | null },
  kind: MotionFindingKind,
  detail: string,
  candKey?: string,
): MotionFinding {
  return {
    key: node.key,
    ...(candKey && candKey !== node.key ? { candKey } : {}),
    label: node.label,
    kind,
    detail,
    weight: WEIGHT[kind],
  };
}

/** `["color","background-color"]` → `color, background-color`, order-insensitive compare. */
function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

const list = (v: string[]) => (v.length ? v.join(", ") : "none");

/**
 * Compare one element's transitions. Kept separate from `diffMotion` because
 * "does a transition exist at all" and "is its timing the same" are different
 * severities and the caller wants both, in that order.
 */
/** Does any descendant of `node` transition at least one of `props`? */
function descendantWithTransition(
  nodes: MotionNode[],
  ancestorKey: string,
  props: string[],
): MotionNode | null {
  const wanted = new Set(props);
  for (const n of nodes) {
    if (!n.key.startsWith(`${ancestorKey}>`)) continue;
    if (!n.transition.durationsMs.some((d) => d > 0)) continue;
    if (n.transition.properties.some((x) => wanted.has(x) || x === "all")) return n;
  }
  return null;
}

function diffTransitions(
  p: MotionNode,
  c: MotionNode,
  candNodes: MotionNode[],
): MotionFinding[] {
  const out: MotionFinding[] = [];
  const at = c.key;
  const pOn = p.transition.properties.length > 0 && p.transition.durationsMs.some((d) => d > 0);
  const cOn = c.transition.properties.length > 0 && c.transition.durationsMs.some((d) => d > 0);

  if (pOn && !cOn) {
    // Before calling it missing, look one level in. A port routinely moves a
    // transition off the root and onto an inner panel — prod animating an
    // outer card while the port animates the content inside it. Reported as
    // "cand has no transition" that is true of the NODE and false of the
    // COMPONENT, which is the same mistake as comparing the wrong element, one
    // level down instead of one level over.
    const inner = descendantWithTransition(candNodes, c.key, p.transition.properties);
    if (inner) {
      out.push(
        finding(
          p,
          "moved-to-descendant",
          `prod transitions ${list(p.transition.properties)} over ${Math.max(...p.transition.durationsMs)}ms on this node; cand declares it on a DESCENDANT instead (${inner.key}: ${list(inner.transition.properties)} over ${Math.max(...inner.transition.durationsMs)}ms). The effect exists — the node carrying it differs, which is a structural difference, not a lost transition.`,
          at,
        ),
      );
      return out;
    }
    out.push(
      finding(
        p,
        "missing-transition",
        `prod transitions ${list(p.transition.properties)} over ${Math.max(...p.transition.durationsMs)}ms; cand's node ${c.key} has no transition, and no descendant of it declares one either (the change is instant)`,
        at,
      ),
    );
    return out;
  }
  if (!pOn && cOn) {
    out.push(
      finding(
        p,
        "extra-transition",
        `cand transitions ${list(c.transition.properties)}; prod does not (the migration added motion)`,
        at,
      ),
    );
    return out;
  }
  if (!pOn && !cOn) return out;

  if (!sameSet(p.transition.properties, c.transition.properties)) {
    out.push(
      finding(
        p,
        "property-set",
        `transitioned properties differ: prod [${list(p.transition.properties)}] vs cand [${list(c.transition.properties)}]`,
        at,
      ),
    );
  }
  const pd = Math.max(...p.transition.durationsMs);
  const cd = Math.max(...c.transition.durationsMs);
  if (pd !== cd) {
    out.push(finding(p, "duration", `transition duration ${pd}ms → ${cd}ms`, at));
  }
  if (!sameSet(p.transition.easings, c.transition.easings)) {
    out.push(
      finding(
        p,
        "easing",
        `transition easing [${list(p.transition.easings)}] → [${list(c.transition.easings)}]`,
        at,
      ),
    );
  }
  const pdel = Math.max(0, ...p.transition.delaysMs);
  const cdel = Math.max(0, ...c.transition.delaysMs);
  if (pdel !== cdel) {
    out.push(finding(p, "delay", `transition delay ${pdel}ms → ${cdel}ms`, at));
  }
  return out;
}

/** Normalize a keyframes rule to a comparable string. */
function keyframesFingerprint(k: KeyframesRule): string {
  return k.steps
    .map((s) => `${s.offset}:${Object.entries(s.declarations).sort().map(([a, b]) => `${a}=${b}`).join(";")}`)
    .join("|");
}

function diffAnimations(p: MotionNode, c: MotionNode): MotionFinding[] {
  const out: MotionFinding[] = [];
  const at = c.key;
  const pNames = p.animation.names.filter((n) => n && n !== "none");
  const cNames = c.animation.names.filter((n) => n && n !== "none");

  if (pNames.length > 0 && cNames.length === 0) {
    out.push(
      finding(p, "missing-animation", `prod animates [${list(pNames)}]; cand has no animation`, at),
    );
    return out;
  }
  if (pNames.length === 0 && cNames.length > 0) {
    out.push(finding(p, "extra-animation", `cand animates [${list(cNames)}]; prod does not`, at));
    return out;
  }
  if (pNames.length === 0) return out;

  const pd = Math.max(...p.animation.durationsMs);
  const cd = Math.max(...c.animation.durationsMs);
  if (pd !== cd) out.push(finding(p, "duration", `animation duration ${pd}ms → ${cd}ms`, at));

  // Names differ across stacks all the time (a hashed CSS-module name vs a
  // Tailwind one), so the NAME is not the comparison — the keyframe steps are.
  for (const [i, name] of pNames.entries()) {
    const pk = p.keyframes[name];
    const cname = cNames[i];
    const ck = cname ? c.keyframes[cname] : undefined;
    if (!pk) continue;
    if (!ck) {
      out.push(
        finding(p, "keyframes", `prod's @keyframes ${name} has no counterpart on the cand side`, at),
      );
      continue;
    }
    if (keyframesFingerprint(pk) !== keyframesFingerprint(ck)) {
      out.push(
        finding(
          p,
          "keyframes",
          `@keyframes differ (prod ${name}: ${pk.steps.length} steps, cand ${cname}: ${ck.steps.length} steps)`,
          at,
        ),
      );
    }
  }
  return out;
}

export interface DiffMotionOptions {
  maxFindings?: number;
  truncated?: boolean;
  /** Plan-derived spelling table for the label pass. See `../migrate/aliases.ts`. */
  aliases?: LabelAliases;
}

export function diffMotion(
  prod: MotionSnapshot,
  cand: MotionSnapshot,
  opts: DiffMotionOptions = {},
): MotionDiff {
  const byKey = new Map(cand.nodes.map((n) => [n.key, n]));
  // Only a UNIQUE label can disambiguate; a repeated one is worse than none,
  // because it pairs two unrelated elements and reports confident nonsense.
  const labelSeen = new Map<string, MotionNode | null>();
  for (const n of cand.nodes) {
    if (!n.label) continue;
    const k = canonicalLabel(opts.aliases, n.label);
    labelSeen.set(k, labelSeen.has(k) ? null : n);
  }
  const byLabel = new Map<string, MotionNode>();
  for (const [k, v] of labelSeen) if (v) byLabel.set(k, v);

  const findings: MotionFinding[] = [];
  const used = new Set<MotionNode>();
  let matched = 0;

  for (const p of prod.nodes) {
    // Label before path, the same order the box-tree diff uses and for the same
    // reason: two stacks nest a section differently, so an index that happens to
    // match is weaker evidence than a name that does.
    const c =
      (p.label ? byLabel.get(canonicalLabel(opts.aliases, p.label)) : undefined) ??
      byKey.get(p.key);
    if (!c || used.has(c)) {
      // An element that only exists on one side is a structural difference the
      // box-tree diff already reports in detail. Noted here only so a missing
      // hover is not silently attributed to "no motion".
      findings.push(
        finding(p, "only-in-prod", `${p.tag}${p.label ? ` (${p.label})` : ""} has no counterpart`),
      );
      continue;
    }
    used.add(c);
    matched++;
    findings.push(...diffTransitions(p, c, cand.nodes), ...diffAnimations(p, c));
  }

  // Elements only on the cand side are reported by the box-tree diff as
  // `only in cand`; repeating them here would be noise, and "cand has motion
  // prod does not" is already covered by `extra-transition` on matched nodes.

  findings.sort(
    (a, b) => b.weight - a.weight || a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind),
  );

  return {
    matched,
    findings: findings.slice(0, opts.maxFindings ?? 100),
    truncated: opts.truncated ?? (prod.truncated || cand.truncated),
  };
}

export function isMotionClean(diff: MotionDiff): boolean {
  return diff.findings.length === 0;
}

/**
 * Group findings that are the same defect on different elements.
 *
 * The element cap means only some of a sibling set gets named, and a reader
 * patches what is named. On a real migration `transition-colors` was reported
 * on three elements and sat on several more — the desktop row, the nav
 * container, the account/wishlist/bag pills — all carrying the identical
 * declaration. Patching the named ones left the rest animating, and the team
 * found the siblings by hand.
 *
 * Grouping by `kind` + `detail` makes one row say "5 elements", so the shape of
 * the fix ("remove this declaration wherever it appears") is visible instead of
 * implied by a list.
 */
export function groupMotionFindings(
  findings: MotionFinding[],
): Array<{
  kind: MotionFindingKind;
  detail: string;
  keys: string[];
  candKey?: string;
  weight: number;
}> {
  const groups = new Map<
    string,
    { kind: MotionFindingKind; detail: string; keys: string[]; candKey?: string; weight: number }
  >();
  for (const f of findings) {
    const id = `${f.kind}\u0000${f.detail}`;
    const g = groups.get(id);
    if (g) g.keys.push(f.key);
    else
      groups.set(id, {
        kind: f.kind,
        detail: f.detail,
        keys: [f.key],
        ...(f.candKey ? { candKey: f.candKey } : {}),
        weight: f.weight,
      });
  }
  return [...groups.values()].sort(
    (a, b) => b.weight - a.weight || b.keys.length - a.keys.length || a.keys[0]!.localeCompare(b.keys[0]!),
  );
}

export function formatMotionDiff(diff: MotionDiff, opts: { limit?: number } = {}): string {
  if (isMotionClean(diff)) {
    // "clean" and "there was nothing to look at" are different answers, and
    // only one of them is evidence. A selector that matched a container with no
    // interactive descendants reports zero findings either way.
    const caveat = diff.truncated ? " — TRUNCATED" : "";
    return diff.matched === 0
      ? `motion: nothing to compare — no interactive element paired inside the selector${caveat}`
      : `motion: clean (${diff.matched} interactive elements matched)${caveat}`;
  }
  const limit = opts.limit ?? 30;
  const groups = groupMotionFindings(diff.findings);
  // Structural rows are collapsed to a count. "div has no counterpart" repeated
  // eight times is not eight findings, the elements in it are unrelated to each
  // other, and the box-tree diff already reports structural divergence properly
  // — printing them here buries the motion findings that only this diff can
  // produce.
  const structural = groups.filter((g) => g.kind === "only-in-prod" || g.kind === "only-in-cand");
  const real = groups.filter((g) => g.kind !== "only-in-prod" && g.kind !== "only-in-cand");
  const shown = real.slice(0, limit);
  const lines: string[] = [];
  for (const g of shown) {
    const head = g.keys.length > 1 ? `${g.keys[0]} (+${g.keys.length - 1} more)` : g.keys[0];
    lines.push(`${head}  ${g.kind}  ${g.detail}`);
    // Name the cand node whenever label pairing matched across divergent
    // structure. Without it the reader cannot check which element was read,
    // which is how a finding gets believed about the wrong one.
    if (g.candKey) lines.push(`    cand node: ${g.candKey}`);
    if (g.keys.length > 1) {
      // Name every one. A count tells the reader there are siblings; the list is
      // what stops them patching three of five and leaving the rest animating.
      for (const k of g.keys.slice(1)) lines.push(`    also: ${k}`);
    }
  }
  if (real.length > shown.length) lines.push(`… ${real.length - shown.length} more`);
  if (real.length === 0) lines.push("no motion differences on paired elements");
  const structuralCount = structural.reduce((n, g) => n + g.keys.length, 0);
  if (structuralCount > 0) {
    lines.push(
      `${structuralCount} element(s) had no counterpart on the other side — structural, not motion; see the box-tree diff`,
    );
  }
  if (diff.truncated) {
    lines.push(
      "TRUNCATED — element cap hit; absence of a finding is not proof, and a declaration reported on N elements may sit on more",
    );
  }
  return lines.join("\n");
}

import type { Page } from "playwright";

/**
 * Motion reader — what a component's interactive elements DO.
 *
 * The migrate-side interaction capture is explicitly "light": it records that a
 * `:hover` rule exists and what the computed `transition` shorthand is, and
 * stops there. `@keyframes` bodies are never read, and the theme keeps motion as
 * two bags of scalars with no attachment to the elements using them. So a port
 * that drops a 300ms two-property hover for an instant one-property hover
 * measures as identical, and the only signal is a person saying "the hover
 * effects are not the same".
 *
 * This reads the resolved longhands per interactive element plus the
 * `@keyframes` bodies its `animation-name`s point at, so
 * `../diff/motion.ts` can name the difference.
 *
 * Uses the CSSOM rather than CDP: `getComputedStyle` already resolves the
 * cascade for transitions and animations, and `document.styleSheets` carries
 * the keyframes. CDP's `getMatchedStylesForNode` would add which RULE produced
 * a value, which is what `--css-source` is already for.
 */

export interface TransitionSpec {
  /** `transition-property`, split and trimmed. `[]` when none. */
  properties: string[];
  durationsMs: number[];
  delaysMs: number[];
  easings: string[];
}

export interface AnimationSpec {
  names: string[];
  durationsMs: number[];
  delaysMs: number[];
  easings: string[];
  iterationCounts: string[];
}

export interface KeyframeStep {
  /** `0%`, `50%`, `100%` — normalized from `from`/`to`. */
  offset: string;
  declarations: Record<string, string>;
}

export interface KeyframesRule {
  name: string;
  steps: KeyframeStep[];
}

export interface MotionNode {
  /** Structural path, same scheme as the box tree (`header>div[0]>a[2]`). */
  key: string;
  tag: string;
  label: string | null;
  /** Why this element was included: it is interactive, or it declares motion. */
  reason: "interactive" | "declares-motion";
  transition: TransitionSpec;
  animation: AnimationSpec;
  /** `@keyframes` bodies for this element's animation names, when resolvable. */
  keyframes: Record<string, KeyframesRule>;
}

export interface MotionSnapshot {
  found: true;
  nodes: MotionNode[];
  truncated: boolean;
}

export interface MotionNotFound {
  found: false;
  error: string;
}

export interface ReadMotionOptions {
  /** Cap on elements recorded. A mega-nav has hundreds of links that all move alike. */
  maxNodes?: number;
  maxDepth?: number;
}

const LABEL_ATTRS = ["data-section", "data-testid", "data-fs-section", "data-manifest-key", "id"];

/** React's `useId` output is opaque and unstable — see `./box-tree.ts`. */
const GENERATED_ID = /^(?::[rR][0-9a-zA-Z]*:|_[rR]_[0-9a-zA-Z_]*_)$/;

/**
 * Read declared motion for the interactive elements under `selector`.
 *
 * Never throws — same contract as `readComputedStyles` and `readBoxTree`, so
 * prod and cand read concurrently and a Playwright-only selector degrades to a
 * structured error instead of a raw SYNTAX_ERR inside the eval.
 */
export async function readMotion(
  page: Page,
  selector: string,
  opts: ReadMotionOptions = {},
): Promise<MotionSnapshot | MotionNotFound> {
  const maxNodes = opts.maxNodes ?? 80;
  const maxDepth = opts.maxDepth ?? 12;

  let exists = false;
  try {
    exists = (await page.locator(selector).count()) > 0;
  } catch (err) {
    return { found: false, error: `seletor inválido: ${(err as Error).message}` };
  }
  if (!exists) {
    return { found: false, error: `seletor '${selector}' não casou nenhum elemento` };
  }

  let got: { ok: true; nodes: MotionNode[]; truncated: boolean } | { ok: false; reason: string };
  try {
    got = await page.evaluate(
      ({ sel, maxNodes, maxDepth, labelAttrs, generatedIdPattern }) => {
        try {
          const root = document.querySelector(sel);
          if (!root || !(root instanceof HTMLElement)) {
            return { ok: false as const, reason: "querySelector retornou null ou non-HTMLElement" };
          }

          const ms = (v: string): number => {
            const t = v.trim();
            if (t.endsWith("ms")) return Number.parseFloat(t) || 0;
            if (t.endsWith("s")) return (Number.parseFloat(t) || 0) * 1000;
            return 0;
          };
          const split = (v: string) =>
            v
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean);

          // Collect every @keyframes the document declares, once. Cross-origin
          // stylesheets throw on `.cssRules`; those are third-party and not ours
          // to port, so they are skipped rather than fataled on.
          const allKeyframes: Record<string, KeyframesRule> = {};
          const collect = (rules: CSSRuleList) => {
            for (const rule of Array.from(rules)) {
              if (rule instanceof CSSKeyframesRule) {
                const steps: KeyframeStep[] = [];
                for (const kf of Array.from(rule.cssRules)) {
                  if (!(kf instanceof CSSKeyframeRule)) continue;
                  const declarations: Record<string, string> = {};
                  const style = kf.style;
                  for (let i = 0; i < style.length; i++) {
                    const prop = style.item(i);
                    if (prop) declarations[prop] = style.getPropertyValue(prop).trim();
                  }
                  const offset = kf.keyText
                    .replace(/\bfrom\b/g, "0%")
                    .replace(/\bto\b/g, "100%")
                    .trim();
                  steps.push({ offset, declarations });
                }
                steps.sort((a, b) => Number.parseFloat(a.offset) - Number.parseFloat(b.offset));
                allKeyframes[rule.name] = { name: rule.name, steps };
              } else if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
                collect(rule.cssRules);
              }
            }
          };
          for (const sheet of Array.from(document.styleSheets)) {
            try {
              collect(sheet.cssRules);
            } catch {
              /* cross-origin sheet — third-party, not ours to port */
            }
          }

          const generatedId = new RegExp(generatedIdPattern);
          const labelOf = (el: Element): string | null => {
            for (const a of labelAttrs) {
              const v = el.getAttribute(a);
              if (!v) continue;
              if (a === "id" && generatedId.test(v)) continue;
              return v;
            }
            return null;
          };

          const INTERACTIVE = "a,button,input,select,textarea,summary,[role],[tabindex],label";
          const nodes: MotionNode[] = [];
          let truncated = false;

          const visit = (el: Element, path: string, depth: number) => {
            if (nodes.length >= maxNodes) {
              truncated = true;
              return;
            }
            const cs = window.getComputedStyle(el);
            const transitionProps = split(cs.transitionProperty).filter((p) => p !== "none");
            const animationNames = split(cs.animationName).filter((n) => n !== "none");
            const interactive = el.matches(INTERACTIVE);
            const declaresMotion = transitionProps.length > 0 || animationNames.length > 0;

            if (interactive || declaresMotion) {
              const keyframes: Record<string, KeyframesRule> = {};
              for (const n of animationNames) {
                const k = allKeyframes[n];
                if (k) keyframes[n] = k;
              }
              nodes.push({
                key: path,
                tag: el.tagName.toLowerCase(),
                label: labelOf(el),
                reason: interactive ? "interactive" : "declares-motion",
                transition: {
                  properties: transitionProps,
                  durationsMs: split(cs.transitionDuration).map(ms),
                  delaysMs: split(cs.transitionDelay).map(ms),
                  easings: split(cs.transitionTimingFunction),
                },
                animation: {
                  names: animationNames,
                  durationsMs: split(cs.animationDuration).map(ms),
                  delaysMs: split(cs.animationDelay).map(ms),
                  easings: split(cs.animationTimingFunction),
                  iterationCounts: split(cs.animationIterationCount),
                },
                keyframes,
              });
            }

            if (depth >= maxDepth) {
              if (el.children.length > 0) truncated = true;
              return;
            }
            const perTag: Record<string, number> = {};
            for (const child of Array.from(el.children)) {
              const t = child.tagName.toLowerCase();
              const i = perTag[t] ?? 0;
              perTag[t] = i + 1;
              visit(child, `${path}>${t}[${i}]`, depth + 1);
            }
          };

          visit(root, root.tagName.toLowerCase(), 0);
          return { ok: true as const, nodes, truncated };
        } catch (err) {
          return {
            ok: false as const,
            reason: `leitura de motion falhou em '${sel}': ${(err as Error).message ?? "unknown"}`,
          };
        }
      },
      {
        sel: selector,
        maxNodes,
        maxDepth,
        labelAttrs: LABEL_ATTRS,
        generatedIdPattern: GENERATED_ID.source,
      },
    );
  } catch (err) {
    return {
      found: false,
      error: `falha no page.evaluate de '${selector}': ${(err as Error).message ?? "unknown"}. Se o seletor usa sintaxe Playwright-only (text=..., :visible, xpath=...), use um seletor CSS puro.`,
    };
  }

  if (!got.ok) return { found: false, error: got.reason };
  return { found: true, nodes: got.nodes, truncated: got.truncated };
}

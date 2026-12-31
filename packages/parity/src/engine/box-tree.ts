import type { Page } from "playwright";

/**
 * Box-tree reader — the browser half of the geometry diff.
 *
 * `readComputedStyles` answers "is this one element visible and roughly the
 * right size" from a fixed 35-key subset on a single node. That is enough to
 * catch a section that failed to render, and nowhere near enough to answer
 * "why does this header look a little off". This walks the whole subtree under
 * a selector and records, per node, a structural path plus the longhand box
 * properties, so `../diff/box-tree.ts` can report `margin-top: 32 → 24`.
 *
 * Longhands, not shorthands, on purpose: `margin: 8px 16px` compares as an
 * opaque string, `margin-top` compares as a number. The whole value of this
 * instrument is that the difference has a magnitude.
 */

/**
 * Geometry-first property list. Colors and typography are here because they
 * change perceived spacing (line-height and letter-spacing move every box
 * below them), not to audit the palette.
 */
export const BOX_TREE_KEYS: ReadonlyArray<string> = [
  "display",
  "position",
  "visibility",
  "box-sizing",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "flex-direction",
  "flex-wrap",
  "justify-content",
  "align-items",
  "align-self",
  "gap",
  "row-gap",
  "column-gap",
  "grid-template-columns",
  "grid-template-rows",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-transform",
  "white-space",
  "color",
  "background-color",
  "object-fit",
  "object-position",
  "overflow",
  "opacity",
  "z-index",
  "transform",
  // Invisible to every pixel pass of an element that is faded out at load, and a visible change on
  // a translucent bar (blur vs none). `getPropertyValue` resolves the unprefixed name; one more
  // property per node, about 3% more reads.
  "backdrop-filter",
];

/** Attributes that identify a node across two different stacks, best first. */
const LABEL_ATTRS = ["data-section", "data-testid", "data-fs-section", "data-manifest-key", "id"];

/**
 * React's `useId` output, in both spellings it has shipped: `:r0:` / `:R2m:`
 * (React 18) and `_r_2_` / `_R_1a_` (React 19).
 *
 * It has to be rejected as a label because it is not stable across runs. Two
 * consecutive reads of the same build of the same page produced
 * `only in cand (_r_2_)` and `only in cand (_r_a_)` — the only two rows out of
 * 715 that differed. Everything that diffs one run against another (`variance`,
 * a CI comparison, a before/after) inherits that as permanent noise, and it
 * scales with how many generated ids the page has.
 *
 * React documents the value as opaque, so it carries no identity by
 * construction. An element whose only id is a generated one is better off with
 * no label at all, falling through to the text evidence.
 */
const GENERATED_ID = /^(?::[rR][0-9a-zA-Z]*:|_[rR]_[0-9a-zA-Z_]*_)$/;

/** Exported for the test; the walker gets the pattern's source, since a RegExp cannot cross into `page.evaluate`. */
export function isGeneratedId(value: string): boolean {
  return GENERATED_ID.test(value);
}

/**
 * Tags with no layout box. `getBoundingClientRect` still answers for them —
 * with whatever the layout engine happens to have — so on one real PLP 41 of
 * the reported rows were `script` nodes, including
 * `body>script[1] rect.offsetY 318px → -20px  -338`. Large numbers about
 * elements that do not render, sorted above everything real.
 */
export const NON_RENDERED = ["script", "style", "link", "meta", "template", "noscript", "title", "head"];

export interface BoxNode {
  /** Structural path from the subtree root, e.g. `header>div[0]>a[2]`. */
  key: string;
  tag: string;
  depth: number;
  /** A stable identifier from the markup, when one exists. */
  label: string | null;
  /** Rect relative to the subtree root, so a shift above the root does not smear every delta. */
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
  /** First few characters of text content — lets a human locate the row. */
  text: string | null;
}

export interface BoxTreeResult {
  found: true;
  nodes: BoxNode[];
  /** True when a cap was hit, so "no delta here" is not evidence. */
  truncated: boolean;
}

export interface BoxTreeNotFound {
  found: false;
  error: string;
}

export interface ReadBoxTreeOptions {
  /** Stop descending past this depth. Deep utility wrappers add noise, not signal. */
  maxDepth?: number;
  /** Hard cap on nodes recorded. */
  maxNodes?: number;
  /**
   * Skip nodes with a zero-area box. Off by default: a node that renders in
   * prod and collapses to 0×0 in the candidate is exactly the bug being
   * hunted, and dropping it would hide it.
   */
  skipZeroArea?: boolean;
}

/**
 * Read the box tree under `selector`. Never throws — mirrors
 * `readComputedStyles`'s contract so prod and cand can be read concurrently
 * without unwinding promises, and so a Playwright-only selector (`text=`,
 * `:visible`, `xpath=`) degrades to a structured error instead of a raw
 * SYNTAX_ERR from inside the eval.
 */
export async function readBoxTree(
  page: Page,
  selector: string,
  opts: ReadBoxTreeOptions = {},
): Promise<BoxTreeResult | BoxTreeNotFound> {
  const maxDepth = opts.maxDepth ?? 12;
  const maxNodes = opts.maxNodes ?? 400;
  const skipZeroArea = opts.skipZeroArea ?? false;
  const keys = BOX_TREE_KEYS as string[];

  let exists = false;
  try {
    exists = (await page.locator(selector).count()) > 0;
  } catch (err) {
    return { found: false, error: `seletor inválido: ${(err as Error).message}` };
  }
  if (!exists) {
    return { found: false, error: `seletor '${selector}' não casou nenhum elemento` };
  }

  let got:
    | { ok: true; nodes: BoxNode[]; truncated: boolean }
    | { ok: false; reason: string };
  try {
    got = await page.evaluate(
      ({ sel, keys, maxDepth, maxNodes, skipZeroArea, labelAttrs, skipTags, generatedIdPattern }) => {
        try {
          const root = document.querySelector(sel);
          if (!root || !(root instanceof HTMLElement)) {
            return { ok: false as const, reason: "querySelector retornou null ou non-HTMLElement" };
          }
          const origin = root.getBoundingClientRect();
          const nodes: BoxNode[] = [];
          let truncated = false;

          const generatedId = new RegExp(generatedIdPattern);
          const labelOf = (el: Element): string | null => {
            for (const a of labelAttrs) {
              const v = el.getAttribute(a);
              if (!v) continue;
              // A framework-generated id is opaque and unstable; treat it as no
              // label so the next evidence gets its turn.
              if (a === "id" && generatedId.test(v)) continue;
              return v;
            }
            return null;
          };

          const skip = new Set(skipTags);
          const walk = (el: Element, path: string, depth: number) => {
            if (nodes.length >= maxNodes) {
              truncated = true;
              return;
            }
            const r = el.getBoundingClientRect();
            const zero = r.width === 0 && r.height === 0;
            if (!(skipZeroArea && zero)) {
              const cs = window.getComputedStyle(el);
              const styles: Record<string, string> = {};
              for (const k of keys) styles[k] = cs.getPropertyValue(k) || "";
              const raw = (el.textContent ?? "").replace(/\s+/g, " ").trim();
              nodes.push({
                key: path,
                tag: el.tagName.toLowerCase(),
                depth,
                label: labelOf(el),
                rect: {
                  x: Math.round((r.x - origin.x) * 100) / 100,
                  y: Math.round((r.y - origin.y) * 100) / 100,
                  width: Math.round(r.width * 100) / 100,
                  height: Math.round(r.height * 100) / 100,
                },
                styles,
                text: raw ? raw.slice(0, 40) : null,
              });
            }
            if (depth >= maxDepth) {
              if (el.children.length > 0) truncated = true;
              return;
            }
            // Index among same-tag siblings, so one extra wrapper <div> does not
            // renumber every following child of a different tag.
            const perTag: Record<string, number> = {};
            for (const child of Array.from(el.children)) {
              const t = child.tagName.toLowerCase();
              if (skip.has(t)) continue;
              const i = perTag[t] ?? 0;
              perTag[t] = i + 1;
              walk(child, `${path}>${t}[${i}]`, depth + 1);
            }
          };

          walk(root, root.tagName.toLowerCase(), 0);
          return { ok: true as const, nodes, truncated };
        } catch (err) {
          return {
            ok: false as const,
            reason: `walk falhou em '${sel}': ${(err as Error).message ?? "unknown"}`,
          };
        }
      },
      {
        sel: selector,
        keys,
        maxDepth,
        maxNodes,
        skipZeroArea,
        labelAttrs: LABEL_ATTRS,
        skipTags: NON_RENDERED,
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

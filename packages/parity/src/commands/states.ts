import chalk from "chalk";
import type { BrowserContext, Page } from "playwright";
import { diffBoxTrees, formatBoxTreeDiff } from "../diff/box-tree.ts";
import { diffMotion, formatMotionDiff } from "../diff/motion.ts";
import { type BoxNode, readBoxTree } from "../engine/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { stabilizeCarousels } from "../engine/carousel-stabilizer.ts";
import { type MotionSnapshot, readMotion } from "../engine/motion.ts";
import { parseViewport } from "./section.ts";

/**
 * `parity states` — compare a component's INTERACTIVE states, not just its
 * resting frame.
 *
 * Every other comparison in the tool looks at a loaded page sitting still. That
 * is most of a migration and none of the feedback that stalls one: "the header
 * has a crazy hover effect", "the hover effects are not the same", said three
 * times in one session with no instrument behind it.
 *
 * Two signals, both deterministic:
 *
 *  1. **Declared motion** (`../diff/motion.ts`) — transitions, animations and
 *     the `@keyframes` bodies they point at, per interactive element. Catches a
 *     300ms two-property hover ported as an instant one-property hover.
 *  2. **State deltas** — hover each interactive element in turn and re-read the
 *     component's box tree. The difference between resting and hovered IS the
 *     effect, expressed as numbers; comparing prod's set of effects to cand's
 *     says which ones did not survive.
 *
 * No LLM, no screenshots to eyeball.
 */

export interface StatesOptions {
  prod: string;
  cand: string;
  selector: string;
  candSelector?: string;
  viewport: string;
  wait: string;
  /** How many interactive elements to hover per side. */
  maxStates?: string;
  json?: boolean;
}

/** One hovered element and what hovering it changed, as box-tree deltas. */
export interface StateEffect {
  /** Structural path of the element that was hovered. */
  target: string;
  label: string | null;
  /** Number of box-tree properties that moved when it was hovered. */
  changedProps: number;
  /** The moved properties, deduped — the shape of the effect. */
  properties: string[];
}

interface SideStates {
  motion: MotionSnapshot | { found: false; error: string };
  base: BoxNode[] | null;
  baseError?: string;
  effects: StateEffect[];
  truncated: boolean;
}

const HOVERABLE = "a,button,summary,[role='button'],[role='menuitem'],label";

/**
 * Hover each of the first N hoverable descendants and record what moved.
 *
 * Sequential and capped on purpose: hovering is stateful (the previous hover has
 * to be released before the next read means anything), and a mega-nav has
 * hundreds of links whose hover is one shared rule. N distinct effects is the
 * signal; N hundred is the same signal at a hundred times the cost.
 */
async function readStateEffects(
  page: Page,
  opts: { selector: string; base: BoxNode[]; max: number },
): Promise<{ effects: StateEffect[]; truncated: boolean }> {
  const { selector, base, max } = opts;
  const root = page.locator(selector).first();
  const targets = root.locator(HOVERABLE);
  const total = await targets.count().catch(() => 0);
  const take = Math.min(total, max);
  const effects: StateEffect[] = [];

  for (let i = 0; i < take; i++) {
    const el = targets.nth(i);
    const meta = await el
      .evaluate(
        (node: Element, sel: string) => {
          // Rebuild the same structural path the box-tree and motion readers
          // use, so an effect can be attributed to a row of THEIR tables. Both
          // of those walk down FROM the selector, so this has to walk up and
          // STOP there: walking to `document` instead produced
          // `body[0]>section[3]>div[0]>header[0]>…` against their
          // `header>…`, and the two tables could not be cross-referenced at
          // all — which was the entire reason for rebuilding the path here.
          const root = document.querySelector(sel);
          const parts: string[] = [];
          let cur: Element | null = node;
          while (cur && cur !== root) {
            const parent: Element | null = cur.parentElement;
            if (!parent) break;
            const t = cur.tagName.toLowerCase();
            let idx = 0;
            for (const sib of Array.from(parent.children)) {
              if (sib === cur) break;
              if (sib.tagName.toLowerCase() === t) idx++;
            }
            parts.unshift(`${t}[${idx}]`);
            cur = parent;
          }
          // The readers prefix the root's own tag; match that exactly.
          const rootTag = root?.tagName.toLowerCase();
          return {
            path: rootTag ? [rootTag, ...parts].join(">") : parts.join(">"),
            label:
              node.getAttribute("data-testid") ??
              node.getAttribute("aria-label") ??
              ((node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 30) || null),
          };
        },
        opts.selector,
      )
      .catch(() => null);
    if (!meta) continue;

    const hovered = await el
      .hover({ timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    if (!hovered) continue;
    // One frame is enough: the transition's END state is a computed value, and
    // waiting for it to play would make this measure the duration twice.
    await page.waitForTimeout(60);

    const after = await readBoxTree(page, selector);
    // Release the hover so the next element is measured from rest.
    await page.mouse.move(0, 0).catch(() => undefined);
    if (!after.found) continue;

    const delta = diffBoxTrees(base, after.nodes, { tolerancePx: 0 });
    if (delta.deltas.length === 0) continue;
    effects.push({
      target: meta.path,
      label: meta.label,
      changedProps: delta.deltas.length,
      properties: [...new Set(delta.deltas.map((d) => d.prop))].sort(),
    });
  }

  return { effects, truncated: total > take };
}

async function gatherStates(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  opts: {
    url: string;
    selector: string;
    viewport: ReturnType<typeof parseViewport> & string;
    waitMs: number;
    maxStates: number;
  },
): Promise<SideStates> {
  const ctx: BrowserContext = await newContext(browser, { viewport: opts.viewport });
  const page = await ctx.newPage();
  const out: SideStates = { motion: { found: false, error: "not read" }, base: null, effects: [], truncated: false };
  try {
    await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    if (opts.waitMs > 0) await page.waitForTimeout(opts.waitMs);
    await Promise.race([
      stabilizeCarousels(page).catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, 3_000)),
    ]);

    out.motion = await readMotion(page, opts.selector);
    const base = await readBoxTree(page, opts.selector);
    if (!base.found) {
      out.baseError = base.error;
      return out;
    }
    out.base = base.nodes;
    const { effects, truncated } = await readStateEffects(page, {
      selector: opts.selector,
      base: base.nodes,
      max: opts.maxStates,
    });
    out.effects = effects;
    out.truncated = truncated || base.truncated;
  } finally {
    await page.close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
  return out;
}

/** Effects present on one side and not the other, paired by structural path. */
export function diffEffects(
  prod: StateEffect[],
  cand: StateEffect[],
): { lost: StateEffect[]; added: StateEffect[]; changed: Array<{ prod: StateEffect; cand: StateEffect }> } {
  const byTarget = new Map(cand.map((e) => [e.target, e]));
  const lost: StateEffect[] = [];
  const changed: Array<{ prod: StateEffect; cand: StateEffect }> = [];
  const seen = new Set<string>();
  for (const p of prod) {
    const c = byTarget.get(p.target);
    if (!c) {
      lost.push(p);
      continue;
    }
    seen.add(p.target);
    if (p.properties.join(",") !== c.properties.join(",")) changed.push({ prod: p, cand: c });
  }
  return { lost, added: cand.filter((c) => !seen.has(c.target)), changed };
}

export async function statesCommand(opts: StatesOptions): Promise<number> {
  const viewport = parseViewport(opts.viewport);
  if (!viewport) {
    console.error(chalk.red(`--viewport inválido: ${opts.viewport}`));
    return 2;
  }
  const waitMs = Number.parseInt(opts.wait, 10) || 0;
  const maxStates = Math.max(1, Number.parseInt(opts.maxStates ?? "12", 10) || 12);
  const candSelector = opts.candSelector?.trim() || opts.selector;

  const browser = await launchBrowser({ headless: true });
  try {
    const [prodSide, candSide] = await Promise.all([
      gatherStates(browser, { url: opts.prod, selector: opts.selector, viewport, waitMs, maxStates }),
      gatherStates(browser, { url: opts.cand, selector: candSelector, viewport, waitMs, maxStates }),
    ]);

    if (prodSide.baseError || candSide.baseError) {
      const which = prodSide.baseError ? `prod: ${prodSide.baseError}` : `cand: ${candSide.baseError}`;
      console.error(chalk.red(`  não foi possível ler o componente — ${which}`));
      return 2;
    }

    const motion =
      prodSide.motion.found && candSide.motion.found
        ? diffMotion(prodSide.motion, candSide.motion, {
            truncated: prodSide.truncated || candSide.truncated,
          })
        : null;
    const effects = diffEffects(prodSide.effects, candSide.effects);

    if (opts.json) {
      console.log(
        JSON.stringify({
          prod: opts.prod,
          cand: opts.cand,
          selector: opts.selector,
          candSelector,
          viewport,
          motion,
          motionError: prodSide.motion.found ? undefined : prodSide.motion.error,
          effects,
          prodEffects: prodSide.effects,
          candEffects: candSide.effects,
          truncated: prodSide.truncated || candSide.truncated,
        }),
      );
      return effects.lost.length > 0 || (motion?.findings.length ?? 0) > 0 ? 1 : 0;
    }

    console.log("");
    console.log(chalk.bold("  Declared motion"));
    if (!motion) {
      const err = prodSide.motion.found ? candSide.motion : prodSide.motion;
      console.log(chalk.yellow(`  não foi possível comparar — ${"error" in err ? err.error : "?"}`));
    } else {
      for (const line of formatMotionDiff(motion).split("\n")) console.log(`  ${line}`);
    }

    console.log("");
    console.log(chalk.bold(`  Hover effects (${prodSide.effects.length} prod / ${candSide.effects.length} cand)`));
    if (effects.lost.length === 0 && effects.changed.length === 0 && effects.added.length === 0) {
      console.log("  clean — every hover that changes something in prod changes the same in cand");
    }
    for (const e of effects.lost) {
      console.log(
        chalk.red(
          `  LOST    ${e.target}${e.label ? ` (${e.label})` : ""} — prod moves [${e.properties.join(", ")}] on hover; cand moves nothing`,
        ),
      );
    }
    for (const { prod, cand } of effects.changed) {
      console.log(
        `  DIFFERS ${prod.target} — prod [${prod.properties.join(", ")}] vs cand [${cand.properties.join(", ")}]`,
      );
    }
    for (const e of effects.added) {
      console.log(`  ADDED   ${e.target} — cand moves [${e.properties.join(", ")}]; prod does not`);
    }
    if (prodSide.truncated || candSide.truncated) {
      console.log(chalk.dim("  TRUNCATED — element cap hit; absence of a finding is not proof"));
    }

    return effects.lost.length > 0 || (motion?.findings.length ?? 0) > 0 ? 1 : 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

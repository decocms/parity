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
  /**
   * Milliseconds to wait after hovering before re-reading the box tree.
   *
   * A pure CSS transition needs no wait at all — the computed style jumps to
   * the target value on the first frame. A JS hover-intent timer needs the
   * whole timer: a real mega menu with a 120ms intent delay reads as "moves
   * nothing" at 60ms, and the finding is indistinguishable from a broken
   * hover. Three separate agents on one migration reached that wrong
   * conclusion independently before anyone suspected the probe.
   */
  hoverSettle?: string;
  json?: boolean;
}

/** One hovered element and what hovering it changed, as box-tree deltas. */
export interface StateEffect {
  /** Structural path of the element that was hovered. */
  target: string;
  label: string | null;
  /** Number of box-tree properties that moved when it was hovered. */
  changedProps: number;
  /**
   * The moved properties, deduped — the shape of the effect.
   *
   * **Empty means "hovered, and nothing moved".** Recording those is what lets
   * the diff separate LOST (the element is there and does not react) from
   * UNPAIRED (the element was never found). Without them, a prod effect with no
   * cand counterpart is ambiguous by construction, and reporting the ambiguous
   * case as LOST is a confident wrong finding — which costs more than a gap,
   * because it sends someone to fix working code.
   */
  properties: string[];
}

/**
 * Properties that leave the selector's subtree when a component's open state
 * renders elsewhere — a portal, a body-level overlay, a sibling of the header.
 * A panel that opens outside the tree takes its GEOMETRY with it, so these
 * going missing is as consistent with a scope escape as with a defect.
 *
 * Paint and type properties (`color`, `letter-spacing`, `font-size`) are not
 * here: those restyle the hovered element itself, which is inside the tree
 * whatever the panel does.
 */
const ESCAPES_WITH_PORTAL = (prop: string): boolean =>
  prop.startsWith("rect.") ||
  prop.startsWith("grid-template") ||
  prop === "height" ||
  prop === "width" ||
  prop === "max-height" ||
  prop === "min-height";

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
/**
 * Multiplier for the second read. Only paid when the first read saw nothing, so
 * a site with no hover-intent never waits for one.
 */
const SETTLE_RETRY_FACTOR = 4;

async function readStateEffects(
  page: Page,
  opts: { selector: string; base: BoxNode[]; max: number; settleMs: number },
): Promise<{ effects: StateEffect[]; truncated: boolean }> {
  const { selector, base, max, settleMs } = opts;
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

    // Two phases, and the second is only paid when the first found nothing.
    // A CSS transition's end state is already in the computed style on the
    // first frame, so the fast path covers most elements; anything gated on a
    // JS timer (hover intent, a debounce, a fetch-then-render) needs the wait,
    // and "moves nothing" measured too early is a false negative that reads
    // exactly like a broken hover.
    await page.waitForTimeout(settleMs);
    let delta = await readDelta(page, selector, base);
    if (delta && delta.length === 0) {
      await page.waitForTimeout(settleMs * SETTLE_RETRY_FACTOR);
      delta = await readDelta(page, selector, base);
    }
    // Release the hover so the next element is measured from rest.
    await page.mouse.move(0, 0).catch(() => undefined);
    // A read failure is not the same as "nothing moved" — drop it rather than
    // record a no-op that the diff would read as a confident LOST.
    if (!delta) continue;

    effects.push({
      target: meta.path,
      label: meta.label,
      changedProps: delta.length,
      properties: [...new Set(delta.map((d) => d.prop))].sort(),
    });
  }

  return { effects, truncated: total > take };
}

/** Box-tree delta against the resting frame, or null when the read failed. */
async function readDelta(page: Page, selector: string, base: BoxNode[]) {
  const after = await readBoxTree(page, selector);
  if (!after.found) return null;
  return diffBoxTrees(base, after.nodes, { tolerancePx: 0 }).deltas;
}

async function gatherStates(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  opts: {
    url: string;
    selector: string;
    viewport: ReturnType<typeof parseViewport> & string;
    waitMs: number;
    maxStates: number;
    settleMs: number;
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
      settleMs: opts.settleMs,
    });
    out.effects = effects;
    out.truncated = truncated || base.truncated;
  } finally {
    await page.close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
  return out;
}

/**
 * Effects present on one side and not the other.
 *
 * Two passes — exact structural path, then a UNIQUE label — the same rule the
 * box-tree and motion diffs use, and for a sharper reason here. A migration
 * routinely changes the ELEMENT: a nav item that was a `<button>` opening a
 * menu becomes an `<a>` that also navigates, so the path ends `li[0]>a[0]`
 * against prod's `li[0]>button[0]` and no amount of correct behaviour will make
 * those strings match. Path-only pairing reported five working hovers as lost
 * and eight as added on a real migration, with zero changed — the most
 * misleading output the command could produce, because "cand moves nothing"
 * reads as a defect rather than as a pairing failure.
 *
 * Labels here are the element's `data-testid`, `aria-label` or its own text, so
 * across two stacks the nav item called "New In" is the same nav item.
 */
export interface EffectDiff {
  /** Paired, and the cand element demonstrably does not react. A real defect. */
  lost: StateEffect[];
  /**
   * Prod moves, and the corresponding element was never found on the cand side.
   *
   * NOT a defect, and kept apart from `lost` on purpose. Even with the label
   * pass there is a third case — no path match and no unique label — and
   * rendering it as LOST reintroduces the pairing-failure-looks-like-a-defect
   * bug at low frequency, which is worse than at high frequency because nobody
   * is looking for it any more. "3 lost, 2 unpaired" sends someone somewhere
   * different from "5 lost".
   */
  unpaired: StateEffect[];
  added: StateEffect[];
  changed: Array<{
    prod: StateEffect;
    cand: StateEffect;
    /** Properties prod moves and cand does not. */
    missing: string[];
    /** Properties cand moves and prod does not. */
    extra: string[];
    /**
     * The subset of `missing` that would also disappear if the component's open
     * state rendered outside the selector. Non-empty means "widen the selector
     * or bench the component before calling this a defect".
     */
    scopeSuspect: string[];
  }>;
}

export function diffEffects(prod: StateEffect[], cand: StateEffect[]): EffectDiff {
  const byTarget = new Map(cand.map((e) => [e.target, e]));
  // Only a unique label can disambiguate; a repeated one pairs two unrelated
  // elements and reports confident nonsense.
  const labelSeen = new Map<string, StateEffect | null>();
  for (const c of cand) {
    if (!c.label) continue;
    labelSeen.set(c.label, labelSeen.has(c.label) ? null : c);
  }
  const byLabel = new Map<string, StateEffect>();
  for (const [k, v] of labelSeen) if (v) byLabel.set(k, v);

  const lost: StateEffect[] = [];
  const unpaired: StateEffect[] = [];
  const changed: EffectDiff["changed"] = [];
  const used = new Set<StateEffect>();

  for (const p of prod) {
    // Only prod elements that actually move are worth comparing; a no-op on
    // both sides is agreement, not a finding.
    if (p.properties.length === 0) continue;

    const c = byTarget.get(p.target) ?? (p.label ? byLabel.get(p.label) : undefined);
    if (!c || used.has(c)) {
      unpaired.push(p);
      continue;
    }
    used.add(c);

    if (c.properties.length === 0) {
      // Paired, hovered, and demonstrably inert. This is the only case that
      // earns the word "lost".
      lost.push(p);
      continue;
    }
    const missing = p.properties.filter((x) => !c.properties.includes(x));
    const extra = c.properties.filter((x) => !p.properties.includes(x));
    if (missing.length === 0 && extra.length === 0) continue;
    changed.push({
      prod: p,
      cand: c,
      missing,
      extra,
      scopeSuspect: missing.filter(ESCAPES_WITH_PORTAL),
    });
  }

  return {
    lost,
    unpaired,
    // A cand element that moves nothing is not an ADDED effect.
    added: cand.filter((c) => !used.has(c) && c.properties.length > 0),
    changed,
  };
}

export async function statesCommand(opts: StatesOptions): Promise<number> {
  const viewport = parseViewport(opts.viewport);
  if (!viewport) {
    console.error(chalk.red(`--viewport inválido: ${opts.viewport}`));
    return 2;
  }
  const waitMs = Number.parseInt(opts.wait, 10) || 0;
  const maxStates = Math.max(1, Number.parseInt(opts.maxStates ?? "12", 10) || 12);
  const settleMs = Math.max(0, Number.parseInt(opts.hoverSettle ?? "250", 10) || 250);
  const candSelector = opts.candSelector?.trim() || opts.selector;

  const browser = await launchBrowser({ headless: true });
  try {
    const [prodSide, candSide] = await Promise.all([
      gatherStates(browser, {
        url: opts.prod,
        selector: opts.selector,
        viewport,
        waitMs,
        maxStates,
        settleMs,
      }),
      gatherStates(browser, {
        url: opts.cand,
        selector: candSelector,
        viewport,
        waitMs,
        maxStates,
        settleMs,
      }),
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
    console.log(
      chalk.bold(`  Hover effects (${prodSide.effects.length} prod / ${candSide.effects.length} cand)`),
    );
    const nothing =
      effects.lost.length === 0 &&
      effects.changed.length === 0 &&
      effects.added.length === 0 &&
      effects.unpaired.length === 0;
    if (nothing) {
      console.log("  clean — every hover that changes something in prod changes the same in cand");
    }

    for (const e of effects.lost) {
      console.log(
        chalk.red(
          `  LOST     ${e.target}${e.label ? ` (${e.label})` : ""} — prod moves [${e.properties.join(", ")}]; cand's element was hovered and moved nothing`,
        ),
      );
    }

    for (const { prod, cand, missing, extra, scopeSuspect } of effects.changed) {
      console.log(`  DIFFERS  ${prod.target}${prod.label ? ` (${prod.label})` : ""}`);
      if (missing.length) {
        console.log(chalk.yellow(`             prod also moves [${missing.join(", ")}]`));
      }
      if (extra.length) console.log(`             cand also moves [${extra.join(", ")}]`);
      // Say it rather than leave it in the docs for someone to remember. These
      // properties leave the subtree when a panel opens into a portal, so their
      // absence is as consistent with a scope escape as with a defect.
      if (scopeSuspect.length) {
        console.log(
          chalk.dim(
            `             possible scope artifact: [${scopeSuspect.join(", ")}] would also vanish if this component's open state renders OUTSIDE --selector. Widen the selector or bench the component before treating it as a defect.`,
          ),
        );
      }
    }

    // Kept apart from LOST: this is "we could not find the element", not "the
    // element does not react". Reporting it as a defect is the failure that
    // costs more than a gap.
    for (const e of effects.unpaired) {
      console.log(
        chalk.dim(
          `  UNPAIRED ${e.target}${e.label ? ` (${e.label})` : ""} — prod moves [${e.properties.join(", ")}]; no matching element found on the cand side (not a defect — the port may have changed the element, or it is outside --selector)`,
        ),
      );
    }

    for (const e of effects.added) {
      console.log(`  ADDED    ${e.target} — cand moves [${e.properties.join(", ")}]; prod does not`);
    }

    if (effects.unpaired.length > 0 && effects.lost.length === 0 && effects.changed.length === 0) {
      console.log("");
      console.log(
        chalk.yellow(
          `  ${effects.unpaired.length} prod effect(s) had no counterpart and NOTHING paired. That is a pairing failure, not a set of defects — check --selector contains the same component on both sides, and that ported roots carry data-section.`,
        ),
      );
    }

    if (prodSide.truncated || candSide.truncated) {
      console.log(chalk.dim("  TRUNCATED — element cap hit; absence of a finding is not proof"));
    }

    // `unpaired` deliberately does NOT fail: it means the comparison could not
    // be made, and exiting 1 on it would turn every structural divergence into
    // a red gate that people then learn to ignore.
    return effects.lost.length > 0 || (motion?.findings.length ?? 0) > 0 ? 1 : 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

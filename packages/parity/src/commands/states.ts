import chalk from "chalk";
import type { BrowserContext, Page } from "playwright";
import { diffBoxTrees, formatBoxTreeDiff } from "../diff/box-tree.ts";
import { diffMotion, formatMotionDiff } from "../diff/motion.ts";
import { resolveAliases } from "../migrate/aliases.ts";
import { formatSettleCaveat, type LayoutSettle, settlePage } from "../engine/collect.ts";
import { type BoxNode, readBoxTree } from "../engine/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { type MotionNode, type MotionSnapshot, readMotion } from "../engine/motion.ts";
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
  /** Shorthand: the same selector on both sides. */
  selector?: string;
  /**
   * Per-side selectors, for the common case where no single string names the
   * same component on both.
   *
   * On a legacy-to-modern migration the two sides frequently share nothing: a
   * production PDP with no `<main>` at all, and a header at
   * `body>section[9]>div[0]>header[0]` against the port's `body>header[0]`.
   * With one selector the only string that resolves on both sides is `body`,
   * which widens the comparison to the whole page — and that is exactly the
   * selector where renumbering is hardest to detect. `bench` already took two;
   * this is the same shape.
   */
  prodSelector?: string;
  candSelector?: string;
  /**
   * Run dir holding `migration-plan.json` — its component rows are the only
   * place the prod-side and cand-side spellings of one component are written
   * down, so they let the label pass pair nodes whose markup does not agree.
   */
  planDir?: string;
  viewport: string;
  wait: string;
  /** How many interactive elements to hover per component (per card in card mode). */
  maxStates?: string;
  /** How many product cards to measure per side when the selector matches a repeated card. */
  maxCards?: string;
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
  /**
   * Every change, with the node it was read on and whether it can be trusted.
   *
   * `comparable: false` means the path resolved to a DIFFERENT node after the
   * hover. When a hover opens a panel inside the subtree, the inserted nodes
   * renumber sibling indices, so the same structural path names another element
   * before and after — and the "change" is two unrelated elements being
   * subtracted from each other. Measured on production: a header goes from 69 to
   * 133 descendants on hover, and the resulting `font-size` / `letter-spacing` /
   * `line-height` deltas were pure renumbering. Reading the five nav items
   * directly showed nothing moving but `background-color` on the hovered one.
   *
   * Decided per node by fingerprint (tag + label + text), not by a subtree node
   * count — a count is scope-sensitive, and at `--selector body` the 400-node
   * cap clamps both reads to the same total so the guard never trips.
   *
   * The hovered element's own path is trustworthy regardless: the insertions
   * are inside or beside it, never in its ancestor chain.
   */
  changes: Array<{ node: string; prop: string; comparable: boolean }>;
  /** How many changed paths resolved to a different node after the hover. */
  renumberedNodes: number;
}

/**
 * There is no list of properties here on purpose, and the first version of this
 * file had one.
 *
 * The guess was that geometry (`rect.*`, `grid-template-*`) leaves the subtree
 * when a panel opens elsewhere while paint and type properties restyle the
 * hovered element and therefore stay. Direct measurement on production
 * disproved it: when a submenu opens INSIDE the scoped subtree, its own text
 * nodes enter the box tree and carry `font-size`, `letter-spacing`,
 * `line-height` and `opacity` exactly as they carry `rect.height`. A panel that
 * opens elsewhere takes its typography with it just as surely as its geometry.
 *
 * The property's category was never the discriminator. **The node it was read
 * on is.** A change on content the hover REVEALED describes that content; a
 * change on the hovered element itself is a property of the element. That
 * distinction is exact rather than heuristic, and it also fixes the inverse
 * error the category split had to make — a nav item that genuinely grows on
 * hover was being waved off as a "possible scope artifact" because
 * `rect.height` was on the list.
 */

/** One measured root: the component, or one product card of a repeated set. */
interface RootStates {
  motion: MotionSnapshot | { found: false; error: string };
  effects: StateEffect[];
  /** Interactive elements under the root; `effects` covers at most `--max-states` of them. */
  hoverables: number;
  /** The box tree hit its node cap, so "no delta here" is not evidence. */
  boxTruncated: boolean;
  /** node+property pairs that moved with no interaction at all. */
  ambient: number;
}

interface SideStates {
  resolution?: RootResolution;
  roots: RootStates[];
  baseError?: string;
  /** Whether the page stopped growing before it was measured. */
  settle?: LayoutSettle;
}

/**
 * What a selector named on one side.
 *
 * `single` is the original contract: one visible element, measured as the
 * component. `cards` is a repeated product card — the selector matched several
 * visible elements and at least one looks like a card, so the non-cards are
 * dropped (a header menu `li` caught by `ul li:first-child` is never paired with
 * a card) and the first `--max-cards` are measured one by one. `ambiguous` is
 * several visible matches and none of them a card: there is no principled way to
 * pick one, and picking the first is how a header menu item got reported as the
 * product card's hover.
 */
export type RootResolution =
  | { kind: "single"; isCard: boolean }
  | { kind: "cards"; total: number; ignored: number; labels: Array<string | null> }
  | { kind: "ambiguous"; total: number; samples: string[] }
  | { kind: "none"; error?: string };

const ROOT_ATTR = "data-parity-states";
const rootSelector = (i: number): string => `[${ROOT_ATTR}="${i}"]`;

/**
 * Runs IN THE PAGE (serialized by `page.evaluate`), so it must stay
 * self-contained. Tags the chosen roots with `attr="<i>"` so the box-tree and
 * motion readers, which take a selector and read its FIRST match, can be pointed
 * at the i-th card.
 *
 * A product card is an element with an image, a link (its own, an ancestor's —
 * `a > div.card` — or a descendant's) and a price in its text. Not class names:
 * the class-based list in `engine/flows/simple.ts` finds zero cards on a port
 * whose card is `div.card`, and a header menu item has a link and often an icon
 * but never a price.
 */
export function resolveStateRoots(args: {
  selector: string;
  max: number;
  attr: string;
}): RootResolution {
  // ponytail: currency-symbol price pattern; misses prices rendered as bare
  // numbers or into a canvas. Widen here when a storefront needs it.
  const PRICE = /(?:R\$|US\$|\$|€|£|¥)\s?\d|\d[.,]\d{2}\s?(?:€|zł|kr)/;
  const linkOf = (el: Element) => el.closest("a[href]") ?? el.querySelector("a[href]");
  const isCard = (el: Element) =>
    !!el.querySelector("img") && !!linkOf(el) && PRICE.test(el.textContent ?? "");
  const visible = (el: Element) => {
    const check = (el as HTMLElement).checkVisibility;
    return typeof check === "function" ? check.call(el) : true;
  };
  const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

  let all: Element[];
  try {
    all = Array.from(document.querySelectorAll(args.selector));
  } catch (err) {
    return { kind: "none", error: String(err) };
  }
  const shown = all.filter(visible);
  if (shown.length === 0) return { kind: "none" };
  const first = shown[0] as Element;
  if (shown.length === 1) {
    first.setAttribute(args.attr, "0");
    return { kind: "single", isCard: isCard(first) };
  }
  const cards = shown.filter(isCard);
  // A match holding another matched card is the grid around them, not a card.
  const inner = cards.filter((c) => !cards.some((o) => o !== c && c.contains(o)));
  if (inner.length === 0) {
    return {
      kind: "ambiguous",
      total: shown.length,
      samples: shown.slice(0, 5).map((el) => `${el.tagName.toLowerCase()} "${text(el).slice(0, 40)}"`),
    };
  }
  const take = inner.slice(0, args.max);
  take.forEach((el, i) => el.setAttribute(args.attr, String(i)));
  return {
    kind: "cards",
    total: inner.length,
    ignored: shown.length - inner.length,
    // The product name, when the markup states it. Prices, badges and button
    // text differ across stacks; an image's alt is the one name both usually keep.
    labels: take.map((el) => {
      const name =
        el.querySelector("img[alt]")?.getAttribute("alt") ??
        linkOf(el)?.getAttribute("aria-label") ??
        linkOf(el)?.getAttribute("title") ??
        "";
      return name.replace(/\s+/g, " ").trim().toLowerCase() || null;
    }),
  };
}

/**
 * Which prod card pairs with which cand card.
 *
 * By product name first, when the name is unique on both sides — the two
 * storefronts may sort the grid differently. The rest pair by position, which
 * is sound for cards specifically: every card on a grid shares one hover rule,
 * so card #2 against card #2 compares the same effect even when the products
 * differ. Whatever is left over is unpaired, never compared.
 */
export function pairRoots(
  prod: Array<string | null>,
  cand: Array<string | null>,
): { pairs: Array<[number, number]>; unpairedProd: number[]; unpairedCand: number[] } {
  const unique = (labels: Array<string | null>) => {
    const seen = new Map<string, number | null>();
    labels.forEach((l, i) => {
      if (l) seen.set(l, seen.has(l) ? null : i);
    });
    return seen;
  };
  const p = unique(prod);
  const c = unique(cand);
  const pairs: Array<[number, number]> = [];
  const usedP = new Set<number>();
  const usedC = new Set<number>();
  for (const [label, pi] of p) {
    const ci = c.get(label);
    if (pi === null || ci === null || ci === undefined) continue;
    pairs.push([pi, ci]);
    usedP.add(pi);
    usedC.add(ci);
  }
  const restP = prod.map((_, i) => i).filter((i) => !usedP.has(i));
  const restC = cand.map((_, i) => i).filter((i) => !usedC.has(i));
  const n = Math.min(restP.length, restC.length);
  for (let k = 0; k < n; k++) pairs.push([restP[k] as number, restC[k] as number]);
  pairs.sort((a, b) => a[0] - b[0]);
  return { pairs, unpairedProd: restP.slice(n), unpairedCand: restC.slice(n) };
}

/**
 * Pair the two sides' roots. One element on each side is the original
 * component-vs-component comparison. Against a set of cards, a single element
 * only takes part when it is itself a card — a header nav item is never paired
 * with a product card, it is left unpaired and the run is inconclusive.
 */
export function pairSides(prod: RootResolution, cand: RootResolution): ReturnType<typeof pairRoots> {
  const asList = (r: RootResolution, other: RootResolution): Array<string | null> => {
    if (r.kind === "cards") return r.labels;
    if (r.kind === "single" && (r.isCard || other.kind === "single")) return [null];
    return [];
  };
  const p = asList(prod, cand);
  const c = asList(cand, prod);
  const out = pairRoots(p, c);
  // A non-card single element is unpaired, by name, rather than silently gone.
  if (prod.kind === "single" && p.length === 0) out.unpairedProd.push(0);
  if (cand.kind === "single" && c.length === 0) out.unpairedCand.push(0);
  return out;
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
): Promise<{ effects: StateEffect[]; hoverables: number; ambient: number }> {
  const { selector, base, max, settleMs } = opts;
  // A control read BEFORE touching anything: wait the same settle, hover
  // nothing, and see what moved anyway.
  //
  // At `--selector body` an auto-advancing carousel three sections away
  // produced ~100 `rect.offsetX` changes that were then attributed to a hover
  // on an unrelated link. The nodes were stable and the changes were real —
  // they simply were not caused by the interaction. Autoplaying video,
  // marquees and anything on a timer do the same. `stabilizeCarousels` runs at
  // load and they resume.
  //
  // One extra read per side, not per element, and it turns "the same node at
  // two different times" from a confounder into a subtraction.
  await page.waitForTimeout(settleMs);
  const control = await readDelta(page, selector, base);
  const ambient = new Set(
    (control?.deltas ?? []).map((d) => `${d.key}\u0000${d.prop}`),
  );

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
    if (delta && delta.deltas.length === 0) {
      await page.waitForTimeout(settleMs * SETTLE_RETRY_FACTOR);
      delta = await readDelta(page, selector, base);
    }
    // Release the hover so the next element is measured from rest.
    await page.mouse.move(0, 0).catch(() => undefined);
    // A read failure is not the same as "nothing moved" — drop it rather than
    // record a no-op that the diff would read as a confident LOST.
    if (!delta) continue;

    // Drop what the control read already showed moving on its own. Keyed on
    // node AND property: a carousel moving `rect.offsetX` must not suppress a
    // hover changing `background-color` on the same node.
    const attributable = delta.deltas.filter(
      (d) => !ambient.has(`${d.key}\u0000${d.prop}`),
    );
    const changes = attributable.map((d) => ({
      node: d.key,
      prop: d.prop,
      // The hovered element's own path is trusted regardless: insertions land
      // inside or beside it, never in its ancestor chain. Everything else has
      // to prove its node is still the same node.
      //
      // Conservative on purpose: under-claim rather than report a renumbering
      // as a defect. A false "the hover is broken" sends someone to rewrite
      // working code; a withheld finding gets found by the next selector.
      comparable: d.key === meta.path || delta.stable(d.key),
    }));
    // Everything the hover did was already happening. Not an effect.
    if (changes.length === 0) {
      effects.push({
        target: meta.path,
        label: meta.label,
        changedProps: 0,
        properties: [],
        changes: [],
        renumberedNodes: 0,
      });
      continue;
    }
    effects.push({
      target: meta.path,
      label: meta.label,
      changedProps: changes.length,
      properties: [...new Set(changes.map((c) => c.prop))].sort(),
      changes,
      renumberedNodes: delta.renumbered,
    });
  }

  return { effects, hoverables: total, ambient: ambient.size };
}

/**
 * Box-tree delta against the resting frame, plus the nodes the hover brought
 * into the subtree. Null when the read failed.
 *
 * `onlyInCand` from a resting→hovered diff IS the revealed set: nodes present
 * after the hover and absent before it. It was already being computed and
 * thrown away.
 */
/**
 * Cheap identity for a node at a given structural path: what it is and what it
 * says. Renumbering changes at least one of these; restyling changes neither.
 */
const fingerprint = (n: BoxNode): string => `${n.tag}\u0000${n.label ?? ""}\u0000${n.text ?? ""}`;

async function readDelta(page: Page, selector: string, base: BoxNode[]) {
  const after = await readBoxTree(page, selector);
  if (!after.found) return null;
  const diff = diffBoxTrees(base, after.nodes, { tolerancePx: 0 });

  // Per-node identity, not a subtree node count.
  //
  // The count version was scope-sensitive in a way that failed exactly where it
  // mattered most. `readBoxTree` caps at 400 nodes, so at `--selector body`
  // both the resting and hovered reads clamp to 400, the delta is 0, the guard
  // never trips, and every renumbering artifact comes back reported as a real
  // finding — on the selector a person reaches for first, before they know the
  // component's. Reported from a live migration: identical hover, identical
  // elements, `header` clean and `body` confidently wrong.
  //
  // Comparing fingerprints instead is scope-independent: a path whose node is a
  // different tag, label or text after the hover was renumbered, whatever the
  // totals did.
  const beforeAt = new Map(base.map((n) => [n.key, fingerprint(n)]));
  const afterAt = new Map(after.nodes.map((n) => [n.key, fingerprint(n)]));
  const stable = (key: string): boolean => {
    const b = beforeAt.get(key);
    const a = afterAt.get(key);
    // A key absent from either side cannot be compared at all.
    return b !== undefined && a !== undefined && b === a;
  };

  return {
    deltas: diff.deltas,
    stable,
    renumbered: diff.deltas.filter((d) => !stable(d.key)).length,
    truncated: after.truncated,
  };
}

async function gatherStates(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  opts: {
    url: string;
    selector: string;
    viewport: ReturnType<typeof parseViewport> & string;
    waitMs: number;
    maxStates: number;
    maxCards: number;
    settleMs: number;
  },
): Promise<SideStates> {
  const ctx: BrowserContext = await newContext(browser, {
    viewport: opts.viewport,
    keepMotion: true,
  });
  const page = await ctx.newPage();
  const out: SideStates = { roots: [] };
  try {
    // Navigation failure is the single most common way to run this wrong — a
    // dev server that is not up. It has to read as a message, not as an
    // uncaught rejection with a stack trace, which is what it did.
    const res = await page
      .goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 })
      .catch((err: Error) => err);
    if (res instanceof Error) {
      out.baseError = `${opts.url} não respondeu — ${res.message.split("\n")[0]}`;
      return out;
    }
    if (res && res.status() >= 400) {
      out.baseError = `${opts.url} respondeu HTTP ${res.status()}`;
      return out;
    }
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    // No scroll: this measures hover on one component, so walking the whole
    // document is cost with nothing bought.
    out.settle = (await settlePage(page, { waitMs: opts.waitMs, scroll: false })).settle;

    const resolution = await page.evaluate(resolveStateRoots, {
      selector: opts.selector,
      max: opts.maxCards,
      attr: ROOT_ATTR,
    });
    out.resolution = resolution;
    const count =
      resolution.kind === "single" ? 1 : resolution.kind === "cards" ? resolution.labels.length : 0;
    for (let i = 0; i < count; i++) {
      const selector = rootSelector(i);
      const motion = await readMotion(page, selector);
      const base = await readBoxTree(page, selector);
      if (!base.found) {
        out.baseError = base.error;
        return out;
      }
      const { effects, hoverables, ambient } = await readStateEffects(page, {
        selector,
        base: base.nodes,
        max: opts.maxStates,
        settleMs: opts.settleMs,
      });
      out.roots.push({ motion, effects, hoverables, ambient, boxTruncated: base.truncated });
    }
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
     * The subset of `missing` that was only ever read across a DOM mutation, so
     * it is not evidence of anything. Non-empty means "bench the component or
     * pick a selector whose subtree the hover does not restructure".
     */
    notComparable: string[];
    /**
     * The subset of `missing` read on the hovered element itself, or on a
     * subtree the hover did not restructure. These ARE comparable, whatever
     * kind of property they are — a `rect.height` here is a real finding, which
     * the earlier property-category split had to wave off.
     */
    onElement: string[];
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

    // Which node a missing property was read on decides whether it is
    // comparable. Prod's revealed content has no counterpart to compare against
    // when cand revealed nothing into this subtree — and when cand DID reveal
    // content, the comparison is meaningful again, so the suspicion lifts.
    const comparableProps = new Set(
      p.changes.filter((ch) => ch.comparable).map((ch) => ch.prop),
    );
    changed.push({
      prod: p,
      cand: c,
      missing,
      extra,
      // A property only ever read across a DOM mutation is not evidence.
      notComparable: missing.filter((x) => !comparableProps.has(x)),
      onElement: missing.filter((x) => comparableProps.has(x)),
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

/**
 * Did this run measure anything at all?
 *
 * A hover that moved nothing on either side and a declared-motion pass with no
 * paired element are both zero findings, and neither is evidence of parity —
 * which is what a selector holding no interactive element produces. The element
 * counts are printed either way, and a count nothing fails on is decoration a
 * reader's eye skips exactly when it matters most.
 */
export function statesVerdict(counts: {
  prodEffects: number;
  candEffects: number;
  motionMatched: number;
}): { exercised: boolean; inconclusive: boolean } {
  const exercised = counts.prodEffects > 0 || counts.candEffects > 0;
  return { exercised, inconclusive: !exercised && counts.motionMatched === 0 };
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
  const maxCards = Math.max(1, Number.parseInt(opts.maxCards ?? "4", 10) || 4);
  const prodSelector = opts.prodSelector?.trim() || opts.selector?.trim();
  const candSelector = opts.candSelector?.trim() || opts.selector?.trim();
  if (!prodSelector || !candSelector) {
    console.error(
      chalk.red(
        "  informe --selector (ambos os lados) ou --prod-selector e --cand-selector",
      ),
    );
    return 2;
  }

  const { aliases, note: aliasNote } = resolveAliases(opts.planDir);
  if (aliasNote) console.log(chalk.dim(`  ${aliasNote}`));

  const browser = await launchBrowser({ headless: true });
  try {
    const [prodSide, candSide] = await Promise.all([
      gatherStates(browser, {
        url: opts.prod,
        selector: prodSelector,
        viewport,
        waitMs,
        maxStates,
        maxCards,
        settleMs,
      }),
      gatherStates(browser, {
        url: opts.cand,
        selector: candSelector,
        viewport,
        waitMs,
        maxStates,
        maxCards,
        settleMs,
      }),
    ]);

    if (prodSide.baseError || candSide.baseError) {
      const which = prodSide.baseError ? `prod: ${prodSide.baseError}` : `cand: ${candSide.baseError}`;
      console.error(chalk.red(`  não foi possível ler o componente — ${which}`));
      return 2;
    }

    // A selector that names several things and no card cannot be measured
    // honestly: the first match is whatever the DOM puts first — on a PLP that
    // was the header menu, reported as the product card's hover.
    for (const [name, side, sel] of [
      ["prod", prodSide, prodSelector],
      ["cand", candSide, candSelector],
    ] as const) {
      const r = side.resolution;
      if (r?.kind === "ambiguous") {
        console.error(
          chalk.red(
            `  ${name}: ${sel} matches ${r.total} visible elements and none looks like a product card (image + link + price). Narrow it to one:`,
          ),
        );
        for (const sample of r.samples) console.error(chalk.dim(`    ${sample}`));
        return 2;
      }
      if (!r || r.kind === "none") {
        console.error(
          chalk.red(`  ${name}: ${sel} matches no visible element${r?.error ? ` — ${r.error}` : ""}`),
        );
        return 2;
      }
    }

    const pairing = pairSides(prodSide.resolution as RootResolution, candSide.resolution as RootResolution);
    const cardMode =
      prodSide.resolution?.kind === "cards" || candSide.resolution?.kind === "cards";
    // Flatten the pairs into one effect list and one motion snapshot per side.
    // In card mode every path and label is prefixed with its PAIR index, so the
    // path and label passes of both diffs can only ever match within a pair —
    // card #1's "Add to bag" never pairs with card #3's.
    const flatten = (side: SideStates, pick: 0 | 1) => {
      const effects: StateEffect[] = [];
      const nodes: MotionNode[] = [];
      let motionError: string | undefined;
      let truncated = false;
      pairing.pairs.forEach((pair, k) => {
        const root = side.roots[pair[pick]] as RootStates;
        const tag = (s: string) => (cardMode ? `card#${k + 1} ${s}` : s);
        const tagLabel = (l: string | null) => (cardMode && l ? tag(l) : l);
        for (const e of root.effects) effects.push({ ...e, target: tag(e.target), label: tagLabel(e.label) });
        if (root.motion.found) {
          truncated ||= root.motion.truncated;
          for (const n of root.motion.nodes) nodes.push({ ...n, key: tag(n.key), label: tagLabel(n.label) });
        } else motionError ??= root.motion.error;
        truncated ||= root.boxTruncated;
      });
      const motion: MotionSnapshot | null = motionError ? null : { found: true, nodes, truncated };
      return { effects, motion, motionError, truncated };
    };
    const prodFlat = flatten(prodSide, 0);
    const candFlat = flatten(candSide, 1);
    const truncated = prodFlat.truncated || candFlat.truncated;

    const motion =
      prodFlat.motion && candFlat.motion
        ? diffMotion(prodFlat.motion, candFlat.motion, { truncated, aliases })
        : null;
    const effects = diffEffects(prodFlat.effects, candFlat.effects);

    const verdict = statesVerdict({
      prodEffects: prodFlat.effects.length,
      candEffects: candFlat.effects.length,
      motionMatched: motion?.matched ?? 0,
    });
    const { exercised } = verdict;
    // Nothing paired means nothing was compared — never a pass.
    const inconclusive = verdict.inconclusive || pairing.pairs.length === 0;

    // The caps, stated as numbers instead of a silent cut.
    const caps: string[] = [];
    for (const [name, side] of [
      ["prod", prodSide],
      ["cand", candSide],
    ] as const) {
      const r = side.resolution;
      if (r?.kind === "cards" && r.total > r.labels.length) {
        caps.push(`${name}: compared ${r.labels.length} of ${r.total} product cards; raise with --max-cards N`);
      }
      const hoverables = side.roots.reduce((n, root) => n + root.hoverables, 0);
      const hovered = side.roots.reduce((n, root) => n + Math.min(root.hoverables, maxStates), 0);
      if (hoverables > hovered) {
        caps.push(
          `${name}: hovered ${hovered} of ${hoverables} interactive elements; raise with --max-states N (per ${cardMode ? "card" : "component"})`,
        );
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify({
          prod: opts.prod,
          cand: opts.cand,
          inconclusive,
          prodSelector,
          candSelector,
          viewport,
          motion,
          motionError: prodFlat.motionError ?? candFlat.motionError,
          effects,
          prodEffects: prodFlat.effects,
          candEffects: candFlat.effects,
          truncated: truncated || caps.length > 0,
          roots: { prod: prodSide.resolution, cand: candSide.resolution },
          pairing,
          caps,
          settle: { prod: prodSide.settle, cand: candSide.settle },
        }),
      );
      return inconclusive || effects.lost.length > 0 || (motion?.findings.length ?? 0) > 0 ? 1 : 0;
    }

    for (const [name, data] of [
      ["prod", prodSide],
      ["cand", candSide],
    ] as const) {
      const caveat = data.settle && formatSettleCaveat(name, data.settle);
      if (caveat) console.log(chalk.yellow(`  ${caveat}`));
    }

    if (cardMode) {
      console.log("");
      console.log(
        chalk.bold(
          `  Product cards: ${pairing.pairs.length} pair(s) — ${pairing.pairs.map(([p, c]) => `prod #${p + 1} ↔ cand #${c + 1}`).join(", ") || "none"}`,
        ),
      );
      for (const [name, side] of [
        ["prod", prodSide],
        ["cand", candSide],
      ] as const) {
        const r = side.resolution;
        if (r?.kind === "cards" && r.ignored > 0) {
          console.log(chalk.dim(`  ${name}: ${r.ignored} matched element(s) are not product cards and were ignored`));
        }
        if (r?.kind === "single" && !r.isCard) {
          console.log(
            chalk.yellow(
              `  ${name}: the selector names one element that is not a product card; it is never paired with a card`,
            ),
          );
        }
      }
      const unpaired = [
        ...pairing.unpairedProd.map((i) => `prod #${i + 1}`),
        ...pairing.unpairedCand.map((i) => `cand #${i + 1}`),
      ];
      if (unpaired.length) console.log(chalk.dim(`  UNPAIRED cards: ${unpaired.join(", ")} — not compared`));
      if (pairing.pairs.length === 0) {
        console.log(chalk.yellow("  INCONCLUSIVE — no card paired, so nothing was compared."));
      }
    }

    console.log("");
    console.log(chalk.bold("  Declared motion"));
    if (!motion) {
      const err = prodFlat.motionError ?? candFlat.motionError ?? "nothing paired";
      console.log(chalk.yellow(`  não foi possível comparar — ${err}`));
    } else {
      for (const line of formatMotionDiff(motion).split("\n")) console.log(`  ${line}`);
    }

    console.log("");
    console.log(
      chalk.bold(`  Hover effects (${prodFlat.effects.length} prod / ${candFlat.effects.length} cand)`),
    );
    const nothing =
      effects.lost.length === 0 &&
      effects.changed.length === 0 &&
      effects.added.length === 0 &&
      effects.unpaired.length === 0;
    // "every hover that changes something in prod changes the same in cand" is
    // vacuously true when no hover changed anything on either side — which is
    // what a selector holding no interactive element produces. The count is
    // already printed above; a count nothing fails on is decoration a reader's
    // eye skips exactly when it matters.
    if (nothing && !exercised) {
      console.log(
        chalk.yellow(
          "  INCONCLUSIVE — no hover changed anything on either side, so nothing was exercised. Check the selector holds an interactive element.",
        ),
      );
    } else if (nothing) {
      console.log("  clean — every hover that changes something in prod changes the same in cand");
    }

    for (const e of effects.lost) {
      console.log(
        chalk.red(
          `  LOST     ${e.target}${e.label ? ` (${e.label})` : ""} — prod moves [${e.properties.join(", ")}]; cand's element was hovered and moved nothing`,
        ),
      );
    }

    for (const { prod, extra, notComparable, onElement } of effects.changed) {
      console.log(`  DIFFERS  ${prod.target}${prod.label ? ` (${prod.label})` : ""}`);
      // Split by what is comparable, not by what kind of property it is. The
      // real finding goes first and in colour; the uncomparable part is dimmed
      // and labelled, because printing them together is how five renumbering
      // artifacts got reported as defects.
      if (onElement.length) {
        console.log(
          chalk.yellow(`             prod also moves [${onElement.join(", ")}] on the element itself`),
        );
      }
      if (extra.length) console.log(`             cand also moves [${extra.join(", ")}]`);
      if (notComparable.length) {
        console.log(
          chalk.dim(
            `             not comparable: [${notComparable.join(", ")}] — prod's hover renumbered ${prod.renumberedNodes} of the changed paths, so these were read on elements that are not the same ones before and after. Bench the component, or pick a selector whose subtree the hover does not restructure.`,
          ),
        );
      }
      if (onElement.length === 0 && extra.length === 0) {
        console.log(chalk.dim("             nothing comparable differs."));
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

    // Say how much was subtracted. A large ambient count means the selector
    // contains something moving on its own, and the reader should narrow it
    // rather than trust a quiet result.
    const prodAmbient = prodSide.roots.reduce((n, r) => n + r.ambient, 0);
    const candAmbient = candSide.roots.reduce((n, r) => n + r.ambient, 0);
    if (prodAmbient > 0 || candAmbient > 0) {
      console.log(
        chalk.dim(
          `  ${prodAmbient} prod / ${candAmbient} cand node+property pair(s) were moving with no interaction (carousel, autoplaying video, anything on a timer) and were subtracted. A large count means --selector contains something animating on its own; narrow it.`,
        ),
      );
    }
    for (const cap of caps) console.log(chalk.yellow(`  CAPPED — ${cap}; absence of a finding is not proof`));
    if (truncated) {
      console.log(chalk.dim("  TRUNCATED — box-tree or motion node cap hit; absence of a finding is not proof"));
    }

    // `unpaired` deliberately does NOT fail: it means the comparison could not
    // be made, and exiting 1 on it would turn every structural divergence into
    // a red gate that people then learn to ignore. `inconclusive` DOES fail —
    // a run that exercised nothing is not a green gate.
    return inconclusive || effects.lost.length > 0 || (motion?.findings.length ?? 0) > 0 ? 1 : 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

import chalk from "chalk";
import type { BrowserContext } from "playwright";
import type { BoxNode } from "../engine/box-tree.ts";
import { readBoxTree } from "../engine/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { captureRules } from "../engine/capture-options.ts";
import {
  formatSettleCaveat,
  type LayoutSettle,
  reloadIfOptionalFonts,
  scrollFullPage,
  waitForLayoutStable,
} from "../engine/collect.ts";
import { goldenNote, goldenPage, pathAndQuery } from "../engine/golden-read.ts";
import { loadGolden } from "../engine/golden.ts";
import { canonicalLabel, type LabelAliases, resolveAliases } from "../migrate/aliases.ts";
import { parseViewport } from "./section.ts";

/**
 * `parity locate` — where is this element on each side, and did we find the
 * same one?
 *
 * The primitive under every other comparison, exposed on its own. It exists
 * because people keep writing it by hand, and the hand-written version is
 * always wrong in the same way. A real one, 36 lines, picked the first element
 * in document order with few enough children:
 *
 *     const el = [...document.querySelectorAll('*')].filter(e => {
 *       if (e.children.length > 2) return false
 *       const t = (e.textContent || '').trim()
 *       return t.startsWith(label)
 *     })[0]
 *
 * On the legacy side that landed on the inner card, on the port on the outer
 * `<section>`. Two different elements, one label, and a table of `x / y / w / h`
 * with no column saying which node produced it — so it read as authoritative
 * and sent an agent after a 219px offset that did not exist.
 *
 * Two things make this command different from that script, and they are the
 * whole point:
 *
 *  - It prints the node it matched on each side. A measurement whose subject is
 *    unstated cannot be checked.
 *  - It refuses when either side has more than one candidate, instead of taking
 *    the first. "I could not tell which" is a useful answer; a confident wrong
 *    one is not.
 *
 * Type is reported next to geometry because type is what usually proves the
 * defect: a heading at twice the reference's size is a defect essentially every
 * time, where a container's width differs between two stacks constantly and
 * legitimately.
 */

export interface LocateOptions {
  /** Optional with `golden`: defaults to the recording's prod at --cand's path. */
  prod?: string;
  /** A `--record` recording: prod's box tree comes from it, with no prod load. */
  golden?: string;
  cand: string;
  /** Labels to find: a `data-section` value, or the text the element starts with. */
  labels: string[];
  /** Root to search inside. Defaults to `body`. */
  selector?: string;
  /** Comma-separated: `mobile`, `tablet`, `desktop`. A defect is often one breakpoint. */
  viewports: string;
  wait: string;
  planDir?: string;
  json?: boolean;
}

/** One side's answer for one label at one viewport. */
export interface Hit {
  key: string;
  label: string | null;
  tag: string;
  rect: BoxNode["rect"];
  fontSize: string;
  fontWeight: string;
  textAlign: string;
  /**
   * False when this node adds no box of its own: no padding on any side, and
   * something inside it exactly as tall. See {@link addsNoBoxOfItsOwn}.
   */
  contributesBox: boolean;
}

type SideAnswer =
  | { found: true; hit: Hit }
  | { found: false; reason: string; candidates?: string[] };

interface LabelResult {
  label: string;
  viewport: string;
  prod: SideAnswer;
  cand: SideAnswer;
}

const hitOf = (n: BoxNode, nodes: BoxNode[]): Hit => ({
  key: n.key,
  label: n.label,
  tag: n.tag,
  rect: n.rect,
  fontSize: n.styles["font-size"] ?? "?",
  fontWeight: n.styles["font-weight"] ?? "?",
  textAlign: n.styles["text-align"] ?? "?",
  contributesBox: !addsNoBoxOfItsOwn(n, nodes),
});

const isZeroPx = (v: string | undefined) => !v || v === "0px";

/**
 * A node with no padding on any side and something inside it exactly as tall
 * adds nothing to the box — it is a bare wrapper, and its rect is its content's
 * rect.
 *
 * The reason to detect it: "innermost element carrying the text" is the right
 * default and it is wrong in exactly one shape, when one side wraps the label
 * in a bare inner element and the other does not. A real search control nested
 * a `w-full h-[18px] pointer-events-none` button inside its pill on one side
 * and put the click target on the pill itself on the other, so the label
 * collapsed to the inner button against the pill — and the reported
 * `+16w / +10h` was the pill's `px-2` and `h-7`, reported as a defect.
 *
 * Both nodes carry the text, both are rendered, both have real boxes, so no
 * refusal fires and none should: this is a note, not a verdict. The reader is
 * the one who knows whether the two elements are the same thing.
 */
function addsNoBoxOfItsOwn(n: BoxNode, nodes: BoxNode[]): boolean {
  const pads = ["padding-top", "padding-right", "padding-bottom", "padding-left"];
  if (!pads.every((k) => isZeroPx(n.styles[k]))) return false;
  return nodes.some(
    (o) => o !== n && o.key.startsWith(`${n.key}>`) && Math.abs(o.rect.height - n.rect.height) <= 1,
  );
}

/**
 * Everything about a resolved pair that suggests the label descended into the
 * wrong element. Notes, never verdicts: each one preserves the answer and hands
 * the reader the doubt, which is worth more than a refusal here because the
 * reader is the one who knows whether the two elements are the same thing.
 *
 * Three tells, from three real mispairings on two live pages. All three fire
 * independently; a pair can earn more than one.
 */
export function pairingNotes(prod: Hit, cand: Hit): string[] {
  const notes: string[] = [];

  // 1. One side's match is a bare wrapper and the other's is not.
  if (prod.contributesBox !== cand.contributesBox) {
    const bare = prod.contributesBox ? "cand" : "prod";
    const other = bare === "prod" ? "cand" : "prod";
    notes.push(
      `${bare}'s match adds no box of its own (no padding, and something inside it exactly as tall) while ${other}'s does — the label may have collapsed one level too far on that side, and the difference below may be ${other}'s padding. Re-run against the outer element's own id to check.`,
    );
  }

  // 2. A box too short for its own type is a line box, not a control. This one
  // needs only one side: a 13px label cannot live in a 4.61px box whatever the
  // other side looks like.
  for (const [name, hit] of [
    ["prod", prod],
    ["cand", cand],
  ] as const) {
    if (isImplausiblyShort(hit)) {
      notes.push(
        `${name}'s match is ${hit.rect.height}px tall with a ${hit.fontSize} font — that is an inline box reporting its line box, not the control the label belongs to. The label likely descended into an inner element on that side.`,
      );
    }
  }

  // 3. Tag, width and height all disagreeing at once is itself a signature. Two
  // elements that really are the same element rarely differ on all three: a
  // `<button>` that became an `<a>` still measures the same box, and a spacing
  // regression keeps the tag. The artifact case differs on every axis.
  if (
    prod.tag !== cand.tag &&
    Math.abs(prod.rect.width - cand.rect.width) > 1 &&
    Math.abs(prod.rect.height - cand.rect.height) > 1
  ) {
    notes.push(
      `tag, width and height all differ (${prod.tag} ${prod.rect.width}×${prod.rect.height} vs ${cand.tag} ${cand.rect.width}×${cand.rect.height}) — two elements that are genuinely the same one rarely disagree on all three at once.`,
    );
  }

  return notes;
}

/**
 * A rendered box shorter than its own font-size is not the box the text lives
 * in — it is an inline box whose height came from the line box. Threshold at
 * 0.9× so a tight line-height never trips it; a real control is at least its
 * type tall.
 */
function isImplausiblyShort(hit: Hit): boolean {
  const size = Number.parseFloat(hit.fontSize);
  if (!Number.isFinite(size) || size <= 0) return false;
  return hit.rect.height > 0 && hit.rect.height < size * 0.9;
}

/**
 * Candidates for a label: an attribute match first, then a text match. Text is
 * matched on the prefix because `BoxNode.text` is truncated, and
 * `textContent` includes descendants — which is why the ancestor chain has to
 * collapse to its innermost member. That collapse is the fix for the
 * `children.length > 2` heuristic: the element the text belongs to is the
 * deepest one that still carries it, not the first one with few children.
 */
export function findByLabel(
  nodes: BoxNode[],
  label: string,
  aliases?: LabelAliases,
): BoxNode[] {
  const wanted = canonicalLabel(aliases, label).toLowerCase();
  const byAttr = nodes.filter(
    (n) => n.label && canonicalLabel(aliases, n.label).toLowerCase() === wanted,
  );
  const pool = byAttr.length > 0 ? byAttr : nodes.filter((n) => matchesText(n, label));
  return pool.filter((n) => !pool.some((o) => o !== n && o.key.startsWith(`${n.key}>`)));
}

function matchesText(n: BoxNode, label: string): boolean {
  const t = n.text?.toLowerCase();
  return Boolean(t?.startsWith(label.trim().toLowerCase()));
}

function answer(nodes: BoxNode[], label: string, aliases?: LabelAliases): SideAnswer {
  const hits = findByLabel(nodes, label, aliases);
  const only = hits.length === 1 ? hits[0] : undefined;
  if (only) return { found: true, hit: hitOf(only, nodes) };
  if (hits.length === 0) return { found: false, reason: "no element carries this label" };
  return {
    found: false,
    reason: `${hits.length} elements carry this label — cannot tell which`,
    candidates: hits.slice(0, 4).map((n) => n.key),
  };
}

async function readSide(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  opts: { url: string; viewport: "mobile" | "tablet" | "desktop"; selector: string; waitMs: number },
): Promise<{ nodes: BoxNode[] | null; error?: string; settle?: LayoutSettle; warmed?: boolean }> {
  const ctx: BrowserContext = await newContext(browser, { viewport: opts.viewport });
  const page = await ctx.newPage();
  try {
    const res = await page
      .goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 })
      .catch((err: Error) => err);
    if (res instanceof Error) return { nodes: null, error: `${opts.url} — ${res.message.split("\n")[0]}` };
    if (res && res.status() >= 400) return { nodes: null, error: `${opts.url} — HTTP ${res.status()}` };
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    if (opts.waitMs > 0) await page.waitForTimeout(opts.waitMs);
    // Lazy sections below the fold do not exist until something scrolls past
    // them, and an element that does not exist reads exactly like one that
    // moved.
    const warmed = await reloadIfOptionalFonts(page, opts.waitMs);
    await scrollFullPage(page, 15_000).catch(() => undefined);
    const settle = await waitForLayoutStable(page);
    // A whole page needs a far bigger budget than a section: the caps exist to
    // keep a section diff readable, and here the answer is one row per label.
    const box = await readBoxTree(page, opts.selector, { maxNodes: 6_000, maxDepth: 30 });
    if (!box.found) return { nodes: null, error: box.error, settle, warmed };
    return { nodes: box.nodes, settle, warmed };
  } finally {
    await page.context().close().catch(() => undefined);
  }
}

/**
 * The derived row: what differs between two hits, ordered the way the box-tree
 * diff orders its table — type, then a value change, then pixels.
 *
 * Printed only when both sides resolved, and printed BELOW both node lines on
 * purpose. A delta column invites reading the number and skipping the two nodes
 * that produced it, which is how someone comes to trust a difference between
 * two things that are not the same thing. Here the pairing is the command's
 * contract — a label matched unambiguously on both sides — so the number is
 * only ever derived from a pairing the reader has already been shown.
 */
export function formatDelta(prod: Hit, cand: Hit): string | null {
  const parts: string[] = [];
  const px = (name: string, a: string, b: string) => {
    const pa = Number.parseFloat(a);
    const pb = Number.parseFloat(b);
    if (!Number.isFinite(pa) || !Number.isFinite(pb) || pa === pb) return;
    const d = Math.round((pb - pa) * 100) / 100;
    parts.push(`${name} ${d > 0 ? "+" : ""}${d}`);
  };
  px("font-size", prod.fontSize, cand.fontSize);
  px("font-weight", prod.fontWeight, cand.fontWeight);
  if (prod.textAlign !== cand.textAlign) {
    parts.push(`text-align ${prod.textAlign} → ${cand.textAlign}`);
  }
  for (const k of ["x", "y", "width", "height"] as const) {
    px(k, String(prod.rect[k]), String(cand.rect[k]));
  }
  return parts.length > 0 ? parts.join("  ") : null;
}

function formatHit(h: Hit): string {
  const { x, y, width, height } = h.rect;
  return `x${x} y${y} w${width} h${height}  ${h.fontSize}/${h.fontWeight} ${h.textAlign}`;
}

function printResult(r: LabelResult): void {
  const side = (name: string, a: SideAnswer) => {
    if (a.found) {
      console.log(`    ${name.padEnd(5)} ${a.hit.tag.padEnd(8)} ${formatHit(a.hit)}`);
      console.log(chalk.dim(`          node: ${a.hit.key}${a.hit.label ? ` (${a.hit.label})` : ""}`));
      return;
    }
    console.log(chalk.yellow(`    ${name.padEnd(5)} ${a.reason}`));
    for (const c of a.candidates ?? []) console.log(chalk.dim(`          candidate: ${c}`));
  };
  console.log("");
  console.log(chalk.bold(`  ${r.label} — ${r.viewport}`));
  side("prod", r.prod);
  side("cand", r.cand);
  if (r.prod.found && r.cand.found) {
    const delta = formatDelta(r.prod.hit, r.cand.hit);
    console.log(`    ${"diff".padEnd(5)} ${delta ?? "identical box and type"}`);
    for (const note of pairingNotes(r.prod.hit, r.cand.hit)) {
      console.log(chalk.yellow(`    note  ${note}`));
    }
  }
}

export async function locateCommand(opts: LocateOptions): Promise<number> {
  const selector = opts.selector ?? "body";
  const waitMs = Number.parseInt(opts.wait, 10);
  if (!Number.isFinite(waitMs) || waitMs < 0) {
    console.error(chalk.red(`--wait inválido: ${opts.wait}`));
    return 2;
  }
  if (opts.labels.length === 0) {
    console.error(chalk.red("nenhum --label passado — o comando procura por label, não por seletor"));
    return 2;
  }
  const viewports = opts.viewports.split(",").map((v) => v.trim());
  const bad = viewports.find((v) => parseViewport(v) === null);
  if (bad) {
    console.error(chalk.red(`viewport inválido: ${bad} (mobile | tablet | desktop)`));
    return 2;
  }

  const { aliases, note } = resolveAliases(opts.planDir);
  if (note && !opts.json) console.log(chalk.dim(`  ${note}`));

  let rec: ReturnType<typeof loadGolden> | undefined;
  if (opts.golden) {
    rec = loadGolden(opts.golden);
    if ("error" in rec) {
      console.error(chalk.red(rec.error));
      return 2;
    }
  }
  const loaded = rec && "rec" in rec ? rec.rec : undefined;
  const page = pathAndQuery(opts.prod ?? opts.cand);
  const prodUrl = opts.prod ?? (loaded ? new URL(page, loaded.meta.prodUrl).toString() : undefined);
  if (!prodUrl) {
    console.error(chalk.red("pass --prod, or --golden <dir> to read prod from a recording"));
    return 2;
  }

  const results: LabelResult[] = [];
  const caveats: string[] = [];
  const { capture } = captureRules(undefined, loaded?.meta.captureOptions, [prodUrl, opts.cand]);
  const browser = await launchBrowser({ headless: true, capture });
  try {
    for (const raw of viewports) {
      const viewport = parseViewport(raw);
      if (!viewport) continue;
      // The recording holds the whole body's box tree; a narrower root was never recorded, and a
      // truncated tree would turn "not among the first nodes" into "no element carries this".
      const gp = loaded && selector === "body" ? goldenPage(loaded, page, viewport) : undefined;
      const tree = gp?.probe?.boxTree;
      const recorded = tree?.found && !tree.truncated ? tree.nodes : null;
      if (loaded) {
        caveats.push(
          recorded
            ? `prod @ ${raw}: ${goldenNote(loaded)}`
            : `prod @ ${raw}: the recording has no usable box tree for ${page} at ${selector}; read live from ${prodUrl}`,
        );
      }
      const [prod, cand] = await Promise.all([
        recorded
          ? Promise.resolve<Awaited<ReturnType<typeof readSide>>>({ nodes: recorded })
          : readSide(browser, { url: prodUrl, viewport, selector, waitMs }),
        readSide(browser, { url: opts.cand, viewport, selector, waitMs }),
      ]);
      for (const [name, side] of [
        ["prod", prod],
        ["cand", cand],
      ] as const) {
        const caveat = side.settle && formatSettleCaveat(`${name} @ ${raw}`, side.settle);
        if (caveat) caveats.push(caveat);
        if (side.warmed) {
          caveats.push(
            `${name} @ ${raw}: declares font-display: optional, so the first view paints the fallback face and never swaps — measured on a second visit with the font cached`,
          );
        }
      }
      for (const label of opts.labels) {
        results.push({
          label,
          viewport: raw,
          prod: prod.nodes
            ? answer(prod.nodes, label, aliases)
            : { found: false, reason: prod.error ?? "prod unreadable" },
          cand: cand.nodes
            ? answer(cand.nodes, label, aliases)
            : { found: false, reason: cand.error ?? "cand unreadable" },
        });
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
  }

  const unresolved = results.filter((r) => !r.prod.found || !r.cand.found);
  if (opts.json) {
    console.log(
      JSON.stringify({
        selector,
        results: results.map((r) => ({
          ...r,
          delta: r.prod.found && r.cand.found ? formatDelta(r.prod.hit, r.cand.hit) : null,
          notes: r.prod.found && r.cand.found ? pairingNotes(r.prod.hit, r.cand.hit) : [],
        })),
        caveats,
        unresolved: unresolved.length,
      }),
    );
    return unresolved.length > 0 ? 1 : 0;
  }

  for (const r of results) printResult(r);
  for (const c of caveats) console.log(chalk.yellow(`  ${c}`));
  console.log("");
  if (unresolved.length > 0) {
    console.log(
      chalk.yellow(
        `  ${unresolved.length} of ${results.length} label×viewport pair${results.length === 1 ? "" : "s"} unresolved — those rows are not a measurement`,
      ),
    );
  } else {
    console.log(
      chalk.green(
        `  ${results.length} label×viewport pair${results.length === 1 ? "" : "s"} located on both sides`,
      ),
    );
  }
  return unresolved.length > 0 ? 1 : 0;
}

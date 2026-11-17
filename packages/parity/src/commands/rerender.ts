import { writeFileSync } from "node:fs";
import chalk from "chalk";
import type { Page, Request } from "playwright";
import { launchBrowser, newContext } from "../engine/browser.ts";

/**
 * `parity rerender` — what does one interaction repaint?
 *
 * Choosing a size on a PDP should touch the price, the availability, maybe the SKU — not the
 * header, the gallery or the footer, and the screen should never go white. On storefront-tanstack
 * one click on "Adult" turned title and price into skeletons, blanked the whole page behind a
 * spinner and a placeholder header with another store's logo, and faded everything back in over
 * ~450ms: a full route navigation (page loader re-run, lazy sections remounted) for a selection
 * that changes one price. Nothing in a normal audit sees it — the page before and after is the
 * same.
 *
 * Measured three ways, at once, during the interaction:
 * - **Remounts**: every top-level section element is tagged before the action; one that is a new
 *   element afterwards was unmounted and rebuilt (Header remounted on a size change = bug).
 * - **Visual timeline**: the screencast frames, scored for white coverage and change vs. the
 *   frame before the action — a frame mostly white between two normal ones is a flash.
 * - **Network**: requests fired; a re-run of the page loader vs. a call for the variant's data.
 *
 * Facts only. Which regions SHOULD change for this action is the agent's call.
 */

export interface RerenderOptions {
  url: string;
  selector?: string;
  text?: string;
  /** Wait after the action for the page to settle. */
  settleMs: number;
  viewport: "desktop" | "mobile";
  /** Write a contact sheet of the key frames here (PNG). */
  sheet?: string;
  json?: boolean;
}

export interface FrameStat {
  /** ms since the action. */
  t: number;
  /** % of pixels near-white. */
  white: number;
  /** % of pixels that differ from the last frame before the action. */
  changed: number;
}

export interface RegionChange {
  region: string;
  remounted: boolean;
  added: number;
  removed: number;
  attrs: number;
  text: number;
}

export interface RerenderReport {
  urlBefore: string;
  urlAfter: string;
  requests: string[];
  regions: RegionChange[];
  skeletons: { region: string; count: number }[];
  /** Frames where the page went mostly white while it was not before. */
  flashes: { from: number; to: number; peakWhite: number }[];
  /** ms after the action when the screen stopped changing. */
  settledAt: number | null;
  /**
   * The largest images actually painted (in the viewport, on top at their centre), before and
   * after. DOM order lies: a carousel can reorder its slides while the screen keeps showing the
   * old one — a color swatch that "changed the photo" in the DOM and not on screen passed every
   * DOM-based check on storefront-tanstack.
   */
  visibleImages: { before: string[]; after: string[] };
  frames: number;
}

/** Frame scores → white flashes and settle time. Pure, exported for the test. */
export function analyzeFrames(
  before: { white: number },
  frames: FrameStat[],
  opts: { flashWhite?: number; settleDelta?: number } = {},
): { flashes: RerenderReport["flashes"]; settledAt: number | null } {
  // A flash is relative: a mostly white page stays mostly white. It is the page losing its content —
  // white coverage jumping well above where it was before the action.
  const threshold = opts.flashWhite ?? Math.min(97, before.white + 20);
  const flashes: RerenderReport["flashes"] = [];
  let open: { from: number; to: number; peakWhite: number } | null = null;
  for (const f of frames) {
    if (f.white >= threshold) {
      if (!open) open = { from: f.t, to: f.t, peakWhite: f.white };
      open.to = f.t;
      open.peakWhite = Math.max(open.peakWhite, f.white);
    } else if (open) {
      flashes.push(open);
      open = null;
    }
  }
  if (open) flashes.push(open);
  // Settled: the last frame that still differed from its predecessor by more than the delta.
  const delta = opts.settleDelta ?? 0.5;
  let settledAt: number | null = frames.length ? 0 : null;
  for (let i = 1; i < frames.length; i++)
    if (Math.abs(frames[i]!.changed - frames[i - 1]!.changed) > delta) settledAt = frames[i]!.t;
  return { flashes, settledAt };
}

/** Scores JPEG frames in the browser itself (canvas), so no image dependency is needed. */
async function scoreFrames(
  page: Page,
  base: string,
  frames: string[],
): Promise<{ white: number; changed: number }[]> {
  return page.evaluate(
    async ({ base, frames }) => {
      const load = (b64: string) =>
        new Promise<ImageData>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            const c = document.createElement("canvas");
            c.width = 320;
            c.height = Math.round((img.height / img.width) * 320);
            const ctx = c.getContext("2d")!;
            ctx.drawImage(img, 0, 0, c.width, c.height);
            resolve(ctx.getImageData(0, 0, c.width, c.height));
          };
          img.onerror = reject;
          img.src = `data:image/jpeg;base64,${b64}`;
        });
      const lum = (d: Uint8ClampedArray, i: number) =>
        0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
      const b = await load(base);
      const out: { white: number; changed: number }[] = [];
      for (const f of frames) {
        const im = await load(f);
        let white = 0;
        let changed = 0;
        const n = im.data.length / 4;
        for (let i = 0; i < im.data.length; i += 4) {
          const l = lum(im.data, i);
          if (l > 245) white++;
          if (i < b.data.length && Math.abs(l - lum(b.data, i)) > 30) changed++;
        }
        out.push({ white: (white / n) * 100, changed: (changed / n) * 100 });
      }
      return out;
    },
    { base, frames },
  );
}

/** The largest images the shopper actually sees, by painted area. Runs in the page. */
function visibleImagesInPage(): string[] {
  const vw = innerWidth;
  const vh = innerHeight;
  return [...document.querySelectorAll("img")]
    .filter((img) => {
      const r = img.getBoundingClientRect();
      if (r.width < 120) return false;
      // The image's own centre, never clamped into the viewport: a carousel slide parked at
      // x=-499 has its centre off screen, and clamping that point into view tested a pixel that
      // is not the image — the first version of this check reported the off-screen slide as
      // "visible", the very mistake it exists to catch.
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || x >= vw || y < 0 || y >= vh) return false;
      const top = document.elementFromPoint(x, y);
      return !!top && (top === img || img.contains(top) || top.contains(img));
    })
    .sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })
    .slice(0, 3)
    .map((img) => (img.currentSrc || img.src).split("/").pop()?.split("?")[0] ?? "");
}

const SKELETON = "[class*='skeleton' i], .animate-pulse, [aria-busy='true'], .loading";

export async function rerenderCommand(opts: RerenderOptions): Promise<number> {
  if (!opts.selector && !opts.text) {
    console.error(chalk.red("pass --selector or --text"));
    return 2;
  }
  const browser = await launchBrowser({ headless: true });
  try {
    const ctx = await newContext(browser, { viewport: opts.viewport });
    const page = await ctx.newPage();
    await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await page.waitForTimeout(2_000);
    const urlBefore = page.url();

    // Tag the sections that exist now, and record every mutation by region from here on.
    await page.evaluate((skeletonSel) => {
      const w = window as unknown as Record<string, unknown>;
      const regionOf = (n: Node | null): Element | null => {
        let el = (n && (n.nodeType === 1 ? (n as Element) : n.parentElement)) as Element | null;
        while (el && el !== document.body) {
          if (el.matches("header, footer, section, [data-manifest-key], [data-section]")) return el;
          el = el.parentElement;
        }
        return null;
      };
      const nameOf = (el: Element | null) =>
        !el
          ? "page"
          : el.getAttribute("data-manifest-key") ||
            el.getAttribute("data-section") ||
            el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "");
      const tops = Array.from(
        document.querySelectorAll("header, footer, section, [data-manifest-key], [data-section]"),
      ).filter(
        (el) =>
          !el.parentElement?.closest(
            "header, footer, section, [data-manifest-key], [data-section]",
          ),
      );
      w.__before = new Map(tops.map((el) => [nameOf(el), new WeakRef(el)]));
      const changes: Record<
        string,
        { added: number; removed: number; attrs: number; text: number }
      > = {};
      const skeletons: Record<string, number> = {};
      w.__changes = changes;
      w.__skeletons = skeletons;
      new MutationObserver((ms) => {
        for (const m of ms) {
          const r = nameOf(regionOf(m.target));
          changes[r] ??= { added: 0, removed: 0, attrs: 0, text: 0 };
          const c = changes[r];
          if (m.type === "childList") {
            c.added += m.addedNodes.length;
            c.removed += m.removedNodes.length;
            for (const n of m.addedNodes)
              if (n.nodeType === 1) {
                const el = n as Element;
                const k =
                  (el.matches(skeletonSel) ? 1 : 0) + el.querySelectorAll(skeletonSel).length;
                if (k) skeletons[r] = (skeletons[r] ?? 0) + k;
              }
          } else if (m.type === "attributes") c.attrs++;
          else c.text++;
        }
      }).observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      w.__nameOf = nameOf;
    }, SKELETON);

    const requests: string[] = [];
    const onReq = (r: Request) => {
      if (["xhr", "fetch", "document"].includes(r.resourceType()))
        requests.push(
          `${r.method()} ${r
            .url()
            .replace(/^https?:\/\/[^/]+/, "")
            .slice(0, 100)}`,
        );
    };
    page.on("request", onReq);

    const cdp = await ctx.newCDPSession(page);
    const frames: { t: number; data: string }[] = [];
    let t0 = 0;
    cdp.on("Page.screencastFrame", async (f) => {
      frames.push({ t: t0 ? Date.now() - t0 : -1, data: f.data });
      await cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 50, everyNthFrame: 1 });
    await page.waitForTimeout(400);
    const target = (
      opts.selector
        ? page.locator(opts.selector)
        : page.getByText(opts.text as string, { exact: true })
    )
      .filter({ visible: true })
      .first();
    const imagesBefore = await page.evaluate(visibleImagesInPage).catch(() => [] as string[]);
    t0 = Date.now();
    const clicked = await target
      .click({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (!clicked) {
      console.error(chalk.yellow("target not clickable — nothing measured"));
      return 2;
    }
    await page.waitForTimeout(opts.settleMs);
    await cdp.send("Page.stopScreencast").catch(() => undefined);
    page.off("request", onReq);
    const imagesAfter = await page.evaluate(visibleImagesInPage).catch(() => [] as string[]);

    const dom = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const before = w.__before as Map<string, WeakRef<Element>>;
      const changes = w.__changes as Record<
        string,
        { added: number; removed: number; attrs: number; text: number }
      >;
      const remounted: string[] = [];
      for (const [name, ref] of before) {
        const el = ref.deref();
        if (!el || !el.isConnected) remounted.push(name);
      }
      return { remounted, changes, skeletons: w.__skeletons as Record<string, number> };
    });

    const pre = frames.filter((f) => f.t < 0);
    const post = frames.filter((f) => f.t >= 0);
    const base = pre[pre.length - 1] ?? post[0];
    const scorer = await ctx.newPage();
    const scores = base
      ? await scoreFrames(
          scorer,
          base.data,
          post.map((f) => f.data),
        )
      : [];
    const baseScore = base
      ? (await scoreFrames(scorer, base.data, [base.data]))[0]!
      : { white: 0, changed: 0 };
    const stats: FrameStat[] = post.map((f, i) => ({ t: f.t, ...scores[i]! }));
    const { flashes, settledAt } = analyzeFrames(baseScore, stats);

    const names = new Set([...Object.keys(dom.changes), ...dom.remounted]);
    const regions: RegionChange[] = [...names]
      .map((region) => ({
        region,
        remounted: dom.remounted.includes(region),
        ...(dom.changes[region] ?? { added: 0, removed: 0, attrs: 0, text: 0 }),
      }))
      .sort(
        (a, b) =>
          Number(b.remounted) - Number(a.remounted) || b.added + b.removed - (a.added + a.removed),
      );

    const report: RerenderReport = {
      urlBefore,
      urlAfter: page.url(),
      requests,
      regions,
      skeletons: Object.entries(dom.skeletons).map(([region, count]) => ({ region, count })),
      flashes,
      settledAt,
      frames: post.length,
      visibleImages: { before: imagesBefore, after: imagesAfter },
    };

    if (opts.sheet && base) {
      // Key frames: before, the whitest, the first after each flash, the last.
      const pick = new Set<number>([0]);
      for (const fl of flashes) {
        const i = stats.findIndex((s) => s.t === fl.from);
        if (i >= 0) pick.add(i);
        const j = stats.findIndex((s) => s.t > fl.to);
        if (j >= 0) pick.add(j);
      }
      pick.add(stats.length - 1);
      const chosen = [...pick].sort((a, b) => a - b).map((i) => post[i]!);
      const png = await scorer.evaluate(
        async (imgs) => {
          const load = (b64: string) =>
            new Promise<HTMLImageElement>((res) => {
              const im = new Image();
              im.onload = () => res(im);
              im.src = `data:image/jpeg;base64,${b64}`;
            });
          const els = await Promise.all(imgs.map((x) => load(x.data)));
          const w = 480;
          const h = Math.round((els[0]!.height / els[0]!.width) * w);
          const c = document.createElement("canvas");
          c.width = w * els.length;
          c.height = h + 24;
          const g = c.getContext("2d")!;
          g.fillStyle = "#111";
          g.fillRect(0, 0, c.width, c.height);
          els.forEach((im, i) => {
            g.drawImage(im, i * w, 24, w, h);
            g.fillStyle = "#fff";
            g.font = "14px sans-serif";
            g.fillText(`+${imgs[i]!.t}ms`, i * w + 8, 17);
          });
          return c.toDataURL("image/png").split(",")[1]!;
        },
        chosen.map((f) => ({ data: f.data, t: Math.max(0, f.t) })),
      );
      writeFileSync(opts.sheet, Buffer.from(png, "base64"));
    }

    if (opts.json) {
      console.log(JSON.stringify({ url: opts.url, action: opts.selector ?? opts.text, ...report }));
      return 0;
    }
    console.log(chalk.bold(`\n  click ${opts.selector ?? `"${opts.text}"`} on ${urlBefore}`));
    if (report.urlAfter !== urlBefore) console.log(`  url → ${report.urlAfter}`);
    console.log(`  ${requests.length} request(s): ${requests.slice(0, 6).join(" · ")}`);
    for (const r of regions.slice(0, 10))
      console.log(
        `  ${r.remounted ? chalk.red("REMOUNTED") : "changed  "} ${r.region.padEnd(48)} +${r.added}/-${r.removed} attrs ${r.attrs} text ${r.text}`,
      );
    for (const s of report.skeletons)
      console.log(chalk.yellow(`  skeletons ×${s.count} in ${s.region}`));
    const [b0, a0] = [report.visibleImages.before[0], report.visibleImages.after[0]];
    console.log(
      b0 === a0
        ? `  main visible image unchanged: ${a0 ?? "none"}`
        : `  main visible image: ${b0 ?? "none"} → ${a0 ?? "none"}`,
    );
    for (const f of flashes)
      console.log(
        chalk.red(`  white flash +${f.from}–${f.to}ms (peak ${f.peakWhite.toFixed(0)}% white)`),
      );
    console.log(
      chalk.dim(
        `  settled at +${settledAt ?? "?"}ms · ${post.length} frames${opts.sheet ? ` · sheet ${opts.sheet}` : ""}`,
      ),
    );
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

import chalk from "chalk";
import type { Page } from "playwright";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { parseViewport } from "./section.ts";

/**
 * `parity overlay` — does opening an overlay move the page underneath it?
 *
 * A drawer, sheet or modal locks scroll by setting `overflow: hidden`. That
 * removes the classic scrollbar, the viewport widens by its width, and every
 * centered element jumps sideways on open and back on close. Heatmaps, `section`
 * and `states` all measure with overlays closed, so none of them can see it —
 * and it reappears on every new drawer a porter writes.
 *
 * Measured, not inferred: the width of the `<html>` box and the x of a header
 * anchor, at rest → open → closed again. Any delta is `overlay-layout-shift`.
 *
 * Not `documentElement.clientWidth`, which is what one reaches for first. Under
 * `scrollbar-gutter: stable` on `html` — the fix this check recommends, set by
 * the lock while it is active (a permanent gutter narrows pages whose scrollbar
 * is overlay/hidden) — locking the root makes Chromium count the reserved
 * gutter as client area: clientWidth
 * reads 1425 → 1440 while the layout and the anchor do not move a pixel. The
 * `<html>` box is laid out inside the gutter, so its width is the one that
 * moves only when the layout does.
 */

export interface OverlayOptions {
  url: string[];
  trigger: string[];
  /** Selector that is visible while the overlay is open. Default: heuristic. */
  open?: string;
  /** Selector to click to close. Default: Escape. */
  close?: string;
  anchor: string;
  viewport: string;
  wait: string;
  settle: string;
  json?: boolean;
}

export interface OverlayFrame {
  layoutWidth: number;
  innerWidth: number;
  /** Null when the anchor selector matched nothing; layoutWidth still judges. */
  anchorX: number | null;
}

export interface OverlayShift {
  phase: "open" | "closed";
  metric: "layoutWidth" | "anchorX";
  from: number;
  to: number;
}

export type OverlayStatus = "clean" | "shift" | "inconclusive";

export interface TriggerResult {
  trigger: string;
  status: OverlayStatus;
  reason?: string;
  rest?: OverlayFrame;
  open?: OverlayFrame;
  closed?: OverlayFrame | null;
  shifts: OverlayShift[];
}

/**
 * Box widths and a centered anchor's x are fractional: a layout that resolves
 * to x=412.5 can read 412.4999 after an unrelated reflow. Half a pixel is below
 * anything a person can see and above any rounding Chromium does.
 */
export const SUBPIXEL_TOLERANCE = 0.5;

/**
 * Narrowest gap between `innerWidth` and the layout that counts as a scrollbar.
 * Classic scrollbars are 8px and up; a mobile UA with no `<meta viewport>`
 * reports innerWidth 981 against a 980 layout viewport, which is rounding, not
 * a gutter, and must not let an unmeasurable page through as clean.
 */
const MIN_GUTTER_PX = 2;

/** Pure verdict over three reads. `closed` is null when the overlay never closed. */
export function judgeOverlay(
  rest: OverlayFrame,
  open: OverlayFrame,
  closed: OverlayFrame | null,
): { status: OverlayStatus; reason?: string; shifts: OverlayShift[] } {
  // No gutter at rest means overlay scrollbars (a mobile UA) or a page too short
  // to scroll — there is no scrollbar for a scroll lock to remove, so a zero
  // delta here is "nothing was measurable", not "the page is stable".
  if (rest.innerWidth - rest.layoutWidth < MIN_GUTTER_PX) {
    return {
      status: "inconclusive",
      reason:
        "no scrollbar at rest (overlay scrollbars or a page that does not scroll) — nothing for a scroll lock to remove; use --viewport desktop on a page that scrolls",
      shifts: [],
    };
  }
  const shifts: OverlayShift[] = [];
  for (const [phase, frame] of [
    ["open", open],
    ["closed", closed],
  ] as const) {
    if (!frame) continue;
    for (const metric of ["layoutWidth", "anchorX"] as const) {
      const from = rest[metric];
      const to = frame[metric];
      if (from === null || to === null) continue;
      if (Math.abs(to - from) > SUBPIXEL_TOLERANCE) shifts.push({ phase, metric, from, to });
    }
  }
  if (shifts.length > 0) return { status: "shift", shifts };
  // Open was stable but the close leg never ran: half the check is unmeasured.
  if (!closed) {
    return {
      status: "inconclusive",
      reason: "overlay did not close (Escape ignored?) — pass --close <selector>",
      shifts,
    };
  }
  return { status: "clean", shifts };
}

/**
 * How many "an overlay is open" signals the document currently shows.
 *
 * Counted rather than tested, and compared against the count at rest: a cookie
 * banner with role=dialog or a body that is always overflow:hidden is part of
 * the baseline, and only an INCREASE means this trigger opened something. The
 * signals cover the shapes porters actually write — `<dialog>`, ARIA dialogs,
 * daisyUI's checkbox drawer, an expanded disclosure, and the scroll lock itself.
 */
function openSignals(page: Page, openSel: string | undefined): Promise<number> {
  return page.evaluate((sel) => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    if (sel) return Array.from(document.querySelectorAll(sel)).filter(visible).length;
    const locked = (el: Element) => /hidden|clip/.test(getComputedStyle(el).overflowY);
    return (
      Array.from(
        document.querySelectorAll("dialog[open],[role='dialog'],[aria-modal='true']"),
      ).filter(visible).length +
      document.querySelectorAll(".drawer-toggle:checked,[aria-expanded='true']").length +
      (locked(document.documentElement) ? 1 : 0) +
      (locked(document.body) ? 1 : 0)
    );
  }, openSel);
}

async function waitSignals(
  page: Page,
  openSel: string | undefined,
  done: (n: number) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (done(await openSignals(page, openSel).catch(() => Number.NaN))) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

function readFrame(page: Page, anchor: string): Promise<OverlayFrame> {
  return page.evaluate((sel) => {
    const a = document.querySelector(sel);
    return {
      layoutWidth: document.documentElement.getBoundingClientRect().width,
      innerWidth: window.innerWidth,
      anchorX: a ? a.getBoundingClientRect().left : null,
    };
  }, anchor);
}

const OPEN_TIMEOUT_MS = 3_000;

async function measureTrigger(
  page: Page,
  url: string,
  trigger: string,
  opts: { open?: string; close?: string; anchor: string; waitMs: number; settleMs: number },
): Promise<TriggerResult> {
  const fail = (reason: string): TriggerResult => ({
    trigger,
    status: "inconclusive",
    reason,
    shifts: [],
  });
  // A fresh load per trigger: a previous overlay that refused to close would
  // otherwise be the "rest" frame of the next one.
  const res = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
    .catch((err: Error) => err);
  if (res instanceof Error) return fail(`${url} did not respond — ${res.message.split("\n")[0]}`);
  if (res && res.status() >= 400) return fail(`${url} responded HTTP ${res.status()}`);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(opts.waitMs);

  const target = page.locator(`${trigger} >> visible=true`).first();
  if ((await target.count().catch(() => 0)) === 0) {
    return fail("trigger matched no visible element");
  }
  const baseline = await openSignals(page, opts.open);
  const rest = await readFrame(page, opts.anchor);

  const clicked = await target
    .click({ timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  if (!clicked) return fail("trigger could not be clicked");
  if (!(await waitSignals(page, opts.open, (n) => n > baseline, OPEN_TIMEOUT_MS))) {
    return fail(
      opts.open
        ? `--open ${opts.open} never became visible after the click`
        : "no overlay opened after the click (no dialog, drawer, aria-expanded or scroll lock appeared) — pass --open <selector>",
    );
  }
  await page.waitForTimeout(opts.settleMs);
  const open = await readFrame(page, opts.anchor);

  if (opts.close) {
    await page
      .locator(`${opts.close} >> visible=true`)
      .first()
      .click({ timeout: 3_000 })
      .catch(() => undefined);
  } else {
    await page.keyboard.press("Escape").catch(() => undefined);
  }
  const didClose = await waitSignals(page, opts.open, (n) => n <= baseline, OPEN_TIMEOUT_MS);
  await page.waitForTimeout(opts.settleMs);
  const closed = didClose ? await readFrame(page, opts.anchor) : null;

  return { trigger, rest, open, closed, ...judgeOverlay(rest, open, closed) };
}

export async function overlayCommand(opts: OverlayOptions): Promise<number> {
  const viewport = parseViewport(opts.viewport);
  if (!viewport) {
    console.error(chalk.red(`invalid --viewport: ${opts.viewport}`));
    return 2;
  }
  const waitMs = Math.max(0, Number.parseInt(opts.wait, 10) || 0);
  const settleMs = Math.max(0, Number.parseInt(opts.settle, 10) || 0);

  const browser = await launchBrowser({ headless: true, showScrollbars: true });
  const pages: Array<{ url: string; results: TriggerResult[] }> = [];
  try {
    for (const url of opts.url) {
      // Deliberately NOT `hideScrollbars` (which heatmap/section set), and the
      // browser above keeps them too: with the scrollbar hidden, layoutWidth
      // never changes and every overlay would pass.
      const ctx = await newContext(browser, { viewport });
      const page = await ctx.newPage();
      const results: TriggerResult[] = [];
      try {
        for (const trigger of opts.trigger) {
          results.push(
            await measureTrigger(page, url, trigger, {
              open: opts.open,
              close: opts.close,
              anchor: opts.anchor,
              waitMs,
              settleMs,
            }),
          );
        }
      } finally {
        await ctx.close().catch(() => undefined);
      }
      pages.push({ url, results });
    }
  } finally {
    await browser.close().catch(() => undefined);
  }

  const all = pages.flatMap((p) => p.results);
  const code = all.some((r) => r.status === "shift")
    ? 1
    : all.some((r) => r.status === "inconclusive")
      ? 2
      : 0;

  if (opts.json) {
    console.log(JSON.stringify({ viewport, anchor: opts.anchor, pages }));
    return code;
  }
  for (const { url, results } of pages) {
    console.log(chalk.bold(`\n  ${url}`));
    for (const r of results) {
      if (r.status === "clean") {
        const anchorNote =
          r.rest?.anchorX === null ? ` (anchor ${opts.anchor} not found — width only)` : "";
        console.log(`  clean          ${r.trigger}${anchorNote}`);
      } else if (r.status === "inconclusive") {
        console.log(chalk.yellow(`  INCONCLUSIVE   ${r.trigger} — ${r.reason}`));
      } else {
        console.log(chalk.red(`  overlay-layout-shift  ${r.trigger}`));
        for (const s of r.shifts) {
          console.log(
            chalk.red(
              `      ${s.phase.padEnd(6)} ${s.metric} ${s.from} → ${s.to} (${s.to - s.from > 0 ? "+" : ""}${Math.round((s.to - s.from) * 100) / 100}px)`,
            ),
          );
        }
        if (r.closed === null)
          console.log(chalk.dim("      (overlay did not close; close leg unmeasured)"));
      }
    }
  }
  if (code === 1) {
    console.log(
      chalk.dim(
        "\n  The scroll lock removes the scrollbar and the page widens. Fix: have the scroll lock set `scrollbar-gutter: stable` on `html` while it is active (not permanently — a global gutter narrows pages whose scrollbar is overlay/hidden), or pad the lock by the scrollbar width.",
      ),
    );
  }
  return code;
}

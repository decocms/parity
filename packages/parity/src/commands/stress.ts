import { createHash } from "node:crypto";
import chalk from "chalk";
import type { Request } from "playwright";
import { launchBrowser, newContext } from "../engine/browser.ts";

/**
 * `parity stress` — click one thing like an impatient shopper and measure what the site did.
 *
 * The sweeper sees a button and wonders "what if I hit it ten times?". Watching the page answers
 * badly — the badge says 1 or 10, and either can be right. The network answers exactly: ten
 * identical `POST /cart` with the same body is a control with no debounce and no disabled state;
 * one request and a disabled button is a control that guards itself. This tool is the
 * measurement; whether the outcome is a bug (ten adds may be intended, ten orders never are) is
 * the agent's call.
 *
 * Clicks go through the mouse at the element's centre, not `locator.click()`: Playwright's
 * actionability waits serialize the clicks and hide exactly the race being probed.
 */

export interface StressOptions {
  url: string;
  selector?: string;
  text?: string;
  /** Selector clicked once before the burst (e.g. open the minicart). */
  before?: string;
  times: number;
  intervalMs: number;
  settleMs: number;
  viewport: "desktop" | "mobile";
  screenshot?: string;
  json?: boolean;
}

export interface StressRequest {
  method: string;
  url: string;
  bodyHash: string | null;
  status: number | null;
  /** ms after the first click. */
  at: number;
}

export interface StressGroup {
  method: string;
  url: string;
  bodyHash: string | null;
  count: number;
  statuses: (number | null)[];
}

export interface StressReport {
  clicks: number;
  requests: number;
  /** Requests that change state (non-GET), the ones whose duplication costs something. */
  mutations: number;
  /** Same method + URL + body, fired more than once during the burst. */
  duplicates: StressGroup[];
  failed: StressGroup[];
  disabledAfterFirstClick: boolean | null;
  consoleErrors: string[];
}

const STATIC = /\.(png|jpe?g|webp|avif|gif|svg|woff2?|ttf|css|js|map|ico)(\?|$)/i;

/** Burst requests → report. Pure, exported for the test. */
export function analyzeStress(
  requests: StressRequest[],
  extra: { clicks: number; disabledAfterFirstClick: boolean | null; consoleErrors: string[] },
): StressReport {
  const groups = new Map<string, StressGroup>();
  for (const r of requests) {
    const key = `${r.method} ${r.url} ${r.bodyHash ?? ""}`;
    const g = groups.get(key) ?? {
      method: r.method,
      url: r.url,
      bodyHash: r.bodyHash,
      count: 0,
      statuses: [],
    };
    g.count++;
    g.statuses.push(r.status);
    groups.set(key, g);
  }
  const all = [...groups.values()];
  return {
    clicks: extra.clicks,
    requests: requests.length,
    mutations: requests.filter((r) => r.method !== "GET").length,
    duplicates: all.filter((g) => g.count > 1).sort((a, b) => b.count - a.count),
    failed: all.filter((g) => g.statuses.some((s) => s === null || s >= 400)),
    disabledAfterFirstClick: extra.disabledAfterFirstClick,
    consoleErrors: extra.consoleErrors,
  };
}

export async function stressCommand(opts: StressOptions): Promise<number> {
  if (!opts.selector && !opts.text) {
    console.error(chalk.red("pass --selector or --text"));
    return 2;
  }
  const browser = await launchBrowser({ headless: true });
  try {
    const ctx = await newContext(browser, { viewport: opts.viewport });
    const page = await ctx.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text().slice(0, 200));
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message.slice(0, 200)}`));

    await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await page.waitForTimeout(1_500);
    if (opts.before) {
      await page
        .locator(opts.before)
        .filter({ visible: true })
        .first()
        .click({ timeout: 5_000 })
        .catch(() => undefined);
      await page.waitForTimeout(1_000);
    }
    const target = (
      opts.selector
        ? page.locator(opts.selector)
        : page.getByText(opts.text as string, { exact: true })
    )
      .filter({ visible: true })
      .first();
    const box = await target.boundingBox().catch(() => null);
    if (!box) {
      console.error(chalk.yellow("target matched no visible element — nothing was stressed"));
      return 2;
    }
    // Held as a handle: a button whose label flips ("Add to cart" → "Added!") stops matching a
    // text locator after the first click, and the disabled check would read nothing.
    const handle = await target.elementHandle().catch(() => null);
    consoleErrors.length = 0; // only what the burst caused

    const t0 = Date.now();
    const seen: { req: Request; at: number }[] = [];
    const onRequest = (req: Request) => {
      const type = req.resourceType();
      if ((type === "xhr" || type === "fetch" || type === "document") && !STATIC.test(req.url()))
        seen.push({ req, at: Date.now() - t0 });
    };
    page.on("request", onRequest);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    let disabledAfterFirstClick: boolean | null = null;
    for (let n = 0; n < opts.times; n++) {
      await page.mouse.click(x, y).catch(() => undefined);
      if (n === 0)
        disabledAfterFirstClick = await (handle
          ? handle.evaluate(
              (el) =>
                (el as HTMLButtonElement).disabled === true ||
                el.getAttribute("aria-disabled") === "true" ||
                getComputedStyle(el).pointerEvents === "none",
            )
          : Promise.resolve(null)
        ).catch(() => null);
      if (opts.intervalMs) await page.waitForTimeout(opts.intervalMs);
    }
    await page.waitForTimeout(opts.settleMs);
    page.off("request", onRequest);

    const requests: StressRequest[] = await Promise.all(
      seen.map(async ({ req, at }) => {
        const body = req.postData();
        const res = await req.response().catch(() => null);
        return {
          method: req.method(),
          url: req.url(),
          bodyHash: body ? createHash("sha1").update(body).digest("hex").slice(0, 10) : null,
          status: res ? res.status() : null,
          at,
        };
      }),
    );
    if (opts.screenshot) await page.screenshot({ path: opts.screenshot }).catch(() => undefined);
    const report = analyzeStress(requests, {
      clicks: opts.times,
      disabledAfterFirstClick,
      consoleErrors,
    });

    if (opts.json) {
      console.log(JSON.stringify({ url: opts.url, target: opts.selector ?? opts.text, ...report }));
      return 0;
    }
    console.log(chalk.bold(`\n  ${opts.times} clicks on ${opts.selector ?? `"${opts.text}"`}`));
    console.log(
      `  ${report.requests} request(s), ${report.mutations} mutating · disabled after 1st click: ${report.disabledAfterFirstClick ?? "?"}`,
    );
    for (const d of report.duplicates)
      console.log(
        chalk.yellow(
          `  ×${d.count}  ${d.method} ${d.url.slice(0, 110)}  [${d.statuses.join(",")}]`,
        ),
      );
    for (const f of report.failed.filter((f) => !report.duplicates.includes(f)))
      console.log(
        chalk.red(`  failed  ${f.method} ${f.url.slice(0, 110)}  [${f.statuses.join(",")}]`),
      );
    for (const e of report.consoleErrors.slice(0, 5)) console.log(chalk.red(`  console: ${e}`));
    if (opts.screenshot) console.log(chalk.dim(`  final state: ${opts.screenshot}`));
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

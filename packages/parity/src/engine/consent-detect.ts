import type { Browser, BrowserContext, Page } from "playwright";
import type { Viewport } from "../types/schema.ts";
import { newContext } from "./browser.ts";
import type { ConsentEntry } from "./capture-options.ts";
import { acceptCookieBanner, clickRejectByText, presetConsent } from "./cookie-banner.ts";

/**
 * Where a site keeps the answer to its consent banner, so a capture can start with it given (`--consent`) instead of
 * clicking the banner away on every load.
 *
 * What changed when the banner was accepted only NAMES candidates: analytics ids are written at the same moment. What
 * settles it is the proof, one candidate at a time: a fresh visitor with only that entry sees no banner, and a fresh
 * one without it does. Anything short of that is `found: false` with the reason, and captures click as they always did.
 */
export interface ConsentFinding {
  version: 1;
  url: string;
  checkedAt: string;
  found: boolean;
  where?: ConsentEntry["where"];
  name?: string;
  /** Its value after the banner was accepted. */
  accept?: string;
  /** After it was rejected; null when there is no reject button, or rejecting does not write this entry. */
  reject?: string | null;
  /** How it was settled, in words. */
  reason: string;
}

/** Each candidate costs a load of production. */
const MAX_TRIES = 6;
const CONSENT_NAME = /consent|cookie|lgpd|gdpr|privac|accept|aceit|banner/i;

interface Visit {
  ctx: BrowserContext;
  page: Page;
  /** Why the page cannot be judged: a page that failed has no banner either. */
  failed?: string;
  /** ms until the banner showed; null = it did not within the wait. */
  banner: number | null;
}

type Entries = Map<string, ConsentEntry>;

async function entriesOf(v: Visit): Promise<Entries> {
  const stored = await v.page.evaluate(() => Object.entries({ ...localStorage }));
  const all: ConsentEntry[] = [
    ...stored.map(([name, value]) => ({ where: "storage" as const, name, value: String(value) })),
    ...(await v.ctx.cookies(v.page.url())).map((c) => ({
      where: "cookie" as const,
      name: c.name,
      value: c.value,
    })),
  ];
  return new Map(all.map((e) => [`${e.where}:${e.name}`, e]));
}

/** After a click: some banners reload the page, so the read is tried again once it is back. */
async function entriesAfter(v: Visit): Promise<Entries> {
  await v.page.waitForTimeout(1_000);
  await v.page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
  return entriesOf(v).catch(async () => {
    await v.page.waitForTimeout(2_000);
    return entriesOf(v);
  });
}

/** `browser`: launched with `--block-tags`, as the captures that will use the finding are. */
export async function detectConsent(
  browser: Browser,
  url: string,
  o: { viewport?: Viewport; waitMs?: number; budgetMs?: number } = {},
): Promise<ConsentFinding> {
  const waitMs = o.waitMs ?? 12_000;
  const until = Date.now() + (o.budgetMs ?? 180_000);
  const base = { version: 1 as const, url, checkedAt: new Date().toISOString() };
  const not = (reason: string): ConsentFinding => ({ ...base, found: false, reason });
  const open: BrowserContext[] = [];

  /** A fresh visitor. */
  const visit = async (preset: ConsentEntry | null, wait: number): Promise<Visit> => {
    const ctx = await newContext(browser, { viewport: o.viewport ?? "desktop" });
    open.push(ctx);
    if (preset) await presetConsent(ctx, preset, [url]);
    const page = await ctx.newPage();
    const v: Visit = { ctx, page, banner: null };
    const res = await page
      .goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
      .catch((e: Error) => e);
    if (res instanceof Error) v.failed = res.message.split("\n")[0];
    else if (!res || res.status() >= 400) v.failed = `HTTP ${res?.status() ?? "?"}`;
    if (v.failed) return v;
    const t0 = Date.now();
    while (v.banner === null && Date.now() - t0 < wait) {
      if (await acceptCookieBanner(page, { look: true })) v.banner = Date.now() - t0;
      else await page.waitForTimeout(250);
    }
    const text = await page.evaluate(() => document.body?.innerText.trim() ?? "").catch(() => "");
    if (!text) v.failed = "the page is blank";
    return v;
  };

  try {
    const first = await visit(null, waitMs);
    if (first.failed) return not(`the page did not load (${first.failed})`);
    if (first.banner === null)
      return not("no consent banner was found with the tag manager blocked");
    const before = await entriesOf(first);
    await acceptCookieBanner(first.page);
    const after = await entriesAfter(first);
    const changed = [...after.entries()]
      .filter(([k, e]) => before.get(k)?.value !== e.value)
      .map(([, e]) => e)
      // `--consent` is written `name=value`.
      .filter((e) => e.value !== "" && !e.name.includes("="))
      .sort((a, b) => Number(CONSENT_NAME.test(b.name)) - Number(CONSENT_NAME.test(a.name)));
    if (changed.length === 0)
      return not("accepting the banner wrote no cookie and no localStorage entry");

    // As long as the banner took, and then some: absent sooner than that proves nothing.
    const proofMs = first.banner * 2 + 3_000;
    let tried = 0;
    let unread = "";
    for (const c of changed.slice(0, MAX_TRIES)) {
      if (Date.now() > until) break;
      tried++;
      const seen = await visit(c, proofMs);
      if (seen.failed) unread = seen.failed;
      if (seen.failed || seen.banner !== null) continue;
      const control = await visit(null, Math.max(waitMs, proofMs));
      if (control.failed || control.banner === null)
        return not(
          `not proven: a visitor without ${c.where}:${c.name} saw no banner either${control.failed ? ` (${control.failed})` : ""}`,
        );
      let reject: string | null = null;
      if (await control.page.evaluate(clickRejectByText).catch(() => false)) {
        const was = await entriesAfter(control).catch(() => null);
        reject = was?.get(`${c.where}:${c.name}`)?.value ?? null;
      }
      return {
        ...base,
        ...{ found: true, where: c.where, name: c.name, accept: c.value, reject },
        reason: `a fresh visitor with only ${c.where}:${c.name} sees no banner, and one without it does`,
      };
    }
    return not(
      `not proven: with each of ${tried} of the ${changed.length} entries that changed on accept, alone, the banner stayed${unread ? ` or the page did not load (${unread})` : ""}`,
    );
  } catch (err) {
    return not(`could not be read (${(err as Error).message.split("\n")[0]})`);
  } finally {
    await Promise.all(open.map((c) => c.close().catch(() => undefined)));
  }
}

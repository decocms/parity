/**
 * Which kind of login a storefront has, per side.
 *
 *  - `platform`: the commerce platform serves the login UI (VTEX IO login app, or the vtexid UI
 *    reached through a proxy route). Nothing of it is migrated code, so there is little to compare.
 *  - `site-code`: the storefront's own code renders the form and calls the auth API. That IS the
 *    migrated code, so it gets compared in full.
 *  - `none`: no login entry found. `unknown`: an entry exists but the evidence does not say.
 *
 * Classification is dry on purpose: it reads the login page and the requests it makes while loading,
 * and never submits anything. A submit would burn an attempt against a real account just to label it.
 */
import type { Page } from "playwright";

export type LoginMode = "platform" | "site-code" | "none" | "unknown";

export interface LoginEvidence {
  /** The page the login entry led to (after redirects). */
  finalUrl: string;
  /** Host the run is testing; a different final host is the signal, not the host's spelling. */
  siteHost: string;
  /** An email/password/code input or a login iframe was on the page. */
  hasForm: boolean;
  /** VTEX IO runtime markers (`__RUNTIME__`, render-runtime, `/_v/` routes). */
  ioRuntime: boolean;
  /** The login lives in an iframe / vtexid UI rather than the page's own DOM. */
  vtexidUi: boolean;
  /** The entry answered with an error status or an empty shell. */
  entryMissing: boolean;
  /**
   * The page fetched the IO login app's own bundles (`vtex.my-authentication`, `vtex.react-vtexid`,
   * `vtex.login`). Only the platform serves those, so it holds even when the form mounts late or
   * behind a trigger. The vtexid API alone does not count: site-code logins call that too.
   */
  platformAssets?: boolean;
}

/** Pure, so every branch is a fixture. Order matters: host first (hardest signal), runtime second. */
export function classifyLoginMode(e: LoginEvidence): LoginMode {
  if (e.entryMissing && !e.hasForm) return "none";
  let host = "";
  try {
    host = new URL(e.finalUrl).host;
  } catch {
    return "unknown";
  }
  const siteBare = e.siteHost.replace(/^www\./, "");
  const offSite = host.replace(/^www\./, "") !== siteBare && !host.endsWith(`.${siteBare}`);
  // Another host that is the platform's own (vtexid, myvtex, commerce-stable) is the platform's UI.
  // An unrelated host (an SSO provider) says nothing about who serves the form.
  if (offSite && /vtexid|myvtex|vtexcommercestable|vtex\.com/i.test(host)) return "platform";
  if (e.platformAssets) return "platform";
  if (!e.hasForm) return e.entryMissing ? "none" : "unknown";
  if (e.vtexidUi) return "platform";
  if (e.ioRuntime) return "platform";
  return "site-code";
}

/** Read the evidence off a page that is already on the login entry. */
export async function readLoginEvidence(
  page: Page,
  siteHost: string,
  status: number,
): Promise<LoginEvidence> {
  const dom = await page
    .evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      // A newsletter's text input named email is not a login form: only email/password types count.
      const html = document.documentElement.outerHTML;
      const vis = (el: Element) => (el as HTMLElement).getClientRects().length > 0;
      const inputs = Array.from(
        document.querySelectorAll("input[type=email], input[type=password]"),
      ).filter(vis);
      const iframes = Array.from(document.querySelectorAll("iframe")).map((f) => f.src);
      return {
        inputs: inputs.length,
        iframes,
        io:
          // NOT bare `__RUNTIME__`: deco storefronts define it too (found on a TanStack candidate).
          "__RENDER_8_RUNTIME__" in w ||
          /vtex\.render-runtime|\/_v\/segment|vtex-io|vtex\.react-vtexid/i.test(
            html.slice(0, 400_000),
          ),
        bodyLen: (document.body?.innerText ?? "").trim().length,
      };
    })
    .catch(() => null);
  const vtexidFrame = dom?.iframes.some((s) => /vtexid|\/login|authentication/i.test(s)) ?? false;
  return {
    finalUrl: page.url(),
    siteHost,
    hasForm: (dom?.inputs ?? 0) > 0 || vtexidFrame,
    ioRuntime: dom?.io ?? false,
    vtexidUi: vtexidFrame,
    entryMissing: status >= 400 || (dom?.bodyLen ?? 0) === 0,
  };
}

const ENTRY_PATHS = ["/login", "/account", "/minha-conta"];

/**
 * Open the login entry and classify it. Leaves the page ON the login entry when one was found, and
 * back on the home page when none was, so the caller's form lookup starts from a sane place.
 */
export async function detectLoginMode(
  page: Page,
  baseUrl: string,
): Promise<{ mode: LoginMode; url: string }> {
  const siteHost = new URL(baseUrl).host;
  let last: LoginEvidence | null = null;
  let platformAssets = false;
  const onReq = (r: { url(): string }) => {
    if (/vtex\.(my-authentication|react-vtexid|login)@/i.test(r.url())) platformAssets = true;
  };
  page.on("request", onReq);
  try {
    return await scan();
  } finally {
    page.off("request", onReq);
  }

  async function scan(): Promise<{ mode: LoginMode; url: string }> {
  for (const path of ENTRY_PATHS) {
    const res = await page
      .goto(new URL(path, baseUrl).toString(), { timeout: 20_000, waitUntil: "domcontentloaded" })
      .catch(() => null);
    // A login UI that mounts late (IO login app, client-rendered form) needs more than one look.
    let ev = await readLoginEvidence(page, siteHost, res?.status() ?? 0);
    for (let i = 0; i < 4 && !ev.hasForm; i++) {
      await page.waitForTimeout(1_500);
      ev = await readLoginEvidence(page, siteHost, res?.status() ?? 0);
    }
    ev.platformAssets = platformAssets;
    last = ev;
    if (ev.hasForm || classifyLoginMode(ev) === "platform") {
      return { mode: classifyLoginMode(ev), url: page.url() };
    }
  }
  await page.goto(baseUrl, { timeout: 20_000 }).catch(() => undefined);
  // No entry path rendered a form. A store whose entry is a header trigger is `unknown`, not `none`:
  // only an error on every entry path counts as no login.
  return { mode: last?.entryMissing ? "none" : "unknown", url: page.url() };
}
}

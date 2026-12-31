/**
 * Which kind of login a storefront has, per side.
 *
 *  - `platform`: the commerce platform serves the login UI (VTEX IO login app, or the vtexid UI
 *    reached through a proxy route). Nothing of it is migrated code, so there is little to compare.
 *  - `site-code`: the storefront's own code renders the form and calls the auth API. That IS the
 *    migrated code, so it gets compared in full.
 *  - `broken-proxy`: the storefront serves `/login` itself (not the platform) and the page only
 *    drags in the IO login bundles: no form ever mounts, so nobody can log in. Judged dry.
 *  - `none`: no login entry found. `unknown`: an entry exists but the evidence does not say.
 *
 * Classification is dry on purpose: it reads the login page and the requests it makes while loading,
 * and never submits anything. A submit would burn an attempt against a real account just to label it.
 */
import type { Page } from "playwright";
import { LOGIN_ADAPTERS } from "../platforms/index.ts";
import { openEmailPasswordForm } from "./io-form.ts";

export type LoginMode = "platform" | "site-code" | "none" | "unknown" | "broken-proxy";

export interface LoginEvidence {
  /** The page the login entry led to (after redirects). */
  finalUrl: string;
  /** Host the run is testing; a different final host is the signal, not the host's spelling. */
  siteHost: string;
  /** An email/password/code input or a login iframe was on the page. */
  hasForm: boolean;
  /** A platform's storefront runtime is on the page (VTEX IO: render-runtime, `/_v/` routes). */
  ioRuntime: boolean;
  /** The login lives in a platform's iframe (VTEX: vtexid UI) rather than the page's own DOM. */
  vtexidUi: boolean;
  /** The entry answered with an error status or an empty shell. */
  entryMissing: boolean;
  /**
   * The page fetched a platform login app's own bundles (VTEX: `vtex.my-authentication`,
   * `vtex.react-vtexid`, `vtex.login`). Only the platform serves those, so it holds even when the
   * form mounts late or behind a trigger. The vtexid API alone does not count: site-code logins call
   * that too.
   */
  platformAssets?: boolean;
  /**
   * The login document itself came from the platform: its response headers (VTEX: `x-vtex-*` /
   * `powered-by: vtex`). Bundles alone prove nothing: a storefront-served page can load them and
   * still have no login behind it.
   */
  platformServed?: boolean;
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
  if (offSite && LOGIN_ADAPTERS.some((a) => a.host.test(host))) return "platform";
  if (e.platformAssets) {
    if (e.platformServed || e.ioRuntime || e.vtexidUi) return "platform";
    // Bundles requested, but the document is the storefront's and no form mounted: a login route
    // the migration never proxied to the platform.
    if (!e.hasForm) return "broken-proxy";
  }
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
  // Regexes do not cross into the page: their sources do.
  const runtime = {
    globals: LOGIN_ADAPTERS.map((a) => a.runtimeGlobal),
    html: LOGIN_ADAPTERS.map((a): [string, string] => [a.runtimeHtml.source, a.runtimeHtml.flags]),
  };
  const dom = await page
    .evaluate((runtime) => {
      const w = window as unknown as Record<string, unknown>;
      // A newsletter's text input named email is not a login form: only email/password types count.
      const html = document.documentElement.outerHTML;
      const vis = (el: Element) => (el as HTMLElement).getClientRects().length > 0;
      const inputs = Array.from(
        document.querySelectorAll("input[type=email], input[type=password]"),
      ).filter(vis);
      const iframes = Array.from(document.querySelectorAll("iframe")).map((f) => f.src);
      const head = html.slice(0, 400_000);
      return {
        inputs: inputs.length,
        iframes,
        io:
          runtime.globals.some((g) => g in w) ||
          runtime.html.some(([src, flags]) => new RegExp(src, flags).test(head)),
        bodyLen: (document.body?.innerText ?? "").trim().length,
      };
    }, runtime)
    .catch(() => null);
  const platformFrame =
    dom?.iframes.some((s) => LOGIN_ADAPTERS.some((a) => a.frame.test(s))) ?? false;
  return {
    finalUrl: page.url(),
    siteHost,
    hasForm: (dom?.inputs ?? 0) > 0 || platformFrame,
    ioRuntime: dom?.io ?? false,
    vtexidUi: platformFrame,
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
): Promise<{ mode: LoginMode; url: string; formOpen: boolean }> {
  const siteHost = new URL(baseUrl).host;
  let last: LoginEvidence | null = null;
  let platformAssets = false;
  const onReq = (r: { url(): string }) => {
    if (LOGIN_ADAPTERS.some((a) => a.asset.test(r.url()))) platformAssets = true;
  };
  page.on("request", onReq);
  try {
    return await scan();
  } finally {
    page.off("request", onReq);
  }

  async function scan(): Promise<{ mode: LoginMode; url: string; formOpen: boolean }> {
    let broken = false;
    for (const path of ENTRY_PATHS) {
      platformAssets = false;
      const res = await page
        .goto(new URL(path, baseUrl).toString(), { timeout: 20_000, waitUntil: "domcontentloaded" })
        .catch(() => null);
      const headers = res?.headers() ?? {};
      const platformServed = LOGIN_ADAPTERS.some((a) => a.servedBy(headers));
      const samePath = () => {
        try {
          return new URL(page.url()).pathname === path;
        } catch {
          return false;
        }
      };
      const read = async () => {
        const ev = await readLoginEvidence(page, siteHost, res?.status() ?? 0);
        ev.platformAssets = platformAssets;
        // The headers describe the document we asked for: a client-side redirect to another route
        // (storefront /account -> storefront /login) leaves them describing a page we are no longer on.
        ev.platformServed = platformServed && samePath();
        return ev;
      };
      // A login UI that mounts late (IO login app, client-rendered form) needs more than one look,
      // and the IO one needs its "email and password" option picked before it has inputs at all.
      let ev = await read();
      for (let i = 0; i < 4 && !ev.hasForm; i++) {
        await page.waitForTimeout(1_500);
        if (platformAssets || platformServed) await openEmailPasswordForm(page);
        ev = await read();
      }
      last = ev;
      const mode = classifyLoginMode(ev);
      if (mode === "broken-proxy") broken = true;
      else if (ev.hasForm || mode === "platform") {
        return { mode, url: page.url(), formOpen: ev.hasForm };
      }
    }
    await page.goto(baseUrl, { timeout: 20_000 }).catch(() => undefined);
    if (broken) return { mode: "broken-proxy", url: page.url(), formOpen: false };
    // No entry path rendered a form. A store whose entry is a header trigger is `unknown`, not `none`:
    // only an error on every entry path counts as no login.
    return { mode: last?.entryMissing ? "none" : "unknown", url: page.url(), formOpen: false };
  }
}

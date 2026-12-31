/**
 * Platform adapters: what is true of one commerce platform and that generic code needs to read a
 * page (#916). One module per platform; generic code asks this registry instead of naming one.
 */
import type { Platform } from "../../learned/platform.ts";
import { vtexLogin } from "./vtex.ts";

/** The signals that a login is served by the platform, not by the storefront's own code. */
export interface LoginAdapter {
  platform: Platform;
  /** An off-site host that is the platform's own login UI. */
  host: RegExp;
  /** A window global only the platform's storefront runtime defines. */
  runtimeGlobal: string;
  /** The same runtime, as it shows in the page's HTML. */
  runtimeHtml: RegExp;
  /** An iframe `src` that is the platform's login UI. */
  frame: RegExp;
  /** That iframe in raw HTML, for a fetched page with no DOM. */
  frameHtml: RegExp;
  /** A request only the platform's login app makes. */
  asset: RegExp;
  /** The response headers of a document the platform served. */
  servedBy: (headers: Record<string, string>) => boolean;
}

/**
 * Every login adapter, ALWAYS, whatever the detected platform. The login flow runs on both sides and
 * the platform is detected on prod only, so cand would lose its adapter; and VTEX sits behind deco
 * and FastStore storefronts, so a detected frontend does not name the login's platform. The
 * evidence picks the adapter: the one whose signals the page shows.
 */
export const LOGIN_ADAPTERS: readonly LoginAdapter[] = [vtexLogin];

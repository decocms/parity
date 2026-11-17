import type { ParityRc } from "../types/schema.ts";
import { parseCookieFlags } from "./ab-detect.ts";

/**
 * What pins one side of a run to one variant: cookies + request headers that
 * reach every browser context and plain fetch of that side. A store that A/B
 * tests two builds on its production domain serves each fresh context a random
 * one, so without a pin `parity run` compares a different reference page by
 * page (see `engine/variant.ts`).
 *
 * Values are often a bypass token. They live only here and in the browser;
 * anything that prints or persists a pin goes through `pinNames`/`describePin`.
 */
export interface SidePin {
  cookies: Array<{ name: string; value: string; domain: string; path: string }>;
  headers: Record<string, string>;
}

/** `"Name: value"` → header map. Throws on a missing colon so a typo exits 2 before any capture. */
export function parseHeaderFlags(values: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values ?? []) {
    const colon = v.indexOf(":");
    const name = colon > 0 ? v.slice(0, colon).trim() : "";
    // The error names the flag shape, never echoes `v`: it may be a token.
    if (!name) throw new Error('header pin expects "Name: value"');
    out[name] = v.slice(colon + 1).trim();
  }
  return out;
}

/**
 * The pin for one side: `.parityrc.json` `pin.<side>` first, CLI flags after,
 * so a flag overrides a file entry of the same name. Cookies are deduped by
 * name here, not left to the jar: a plain fetch's `Cookie` header would carry
 * both, and servers read the FIRST — the file's, not the flag's.
 */
export function resolveSidePin(
  url: string,
  fromRc: NonNullable<ParityRc["pin"]>["prod"] | undefined,
  cookieFlags: string[] | undefined,
  headerFlags: string[] | undefined,
): SidePin {
  const cookies = parseCookieFlags([...(fromRc?.cookies ?? []), ...(cookieFlags ?? [])], url);
  return {
    cookies: [...new Map(cookies.map((c) => [c.name, c])).values()],
    headers: parseHeaderFlags([...(fromRc?.headers ?? []), ...(headerFlags ?? [])]),
  };
}

export function isEmptyPin(pin: SidePin): boolean {
  return pin.cookies.length === 0 && Object.keys(pin.headers).length === 0;
}

/** Headers for a plain `fetch()` of this side: the pin headers plus its cookies as a `Cookie` header. */
export function pinFetchHeaders(pin: SidePin): Record<string, string> {
  const cookie = pin.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return { ...pin.headers, ...(cookie ? { Cookie: cookie } : {}) };
}

export function pinNames(pin: SidePin): { cookies: string[]; headers: string[] } {
  return { cookies: pin.cookies.map((c) => c.name), headers: Object.keys(pin.headers) };
}

/** Log line form: `cookie _deco_bucket=***, header X-Variant: ***`. */
export function describePin(pin: SidePin): string {
  return [
    ...pin.cookies.map((c) => `cookie ${c.name}=***`),
    ...Object.keys(pin.headers).map((h) => `header ${h}: ***`),
  ].join(", ");
}

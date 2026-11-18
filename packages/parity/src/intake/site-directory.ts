/**
 * Brand/site autocomplete for the wizard, from two providers. Nothing here
 * calls a private API or the web: the hub implements the providers and the
 * wizard only sees this shape.
 *
 *  - `fleet`: the deco sites the operator can see. The real source is the
 *    control plane's `SITE_LIST` / `SITE_FLEET_LIST`, queried by the hub with
 *    the operator's own login.
 *  - `web`: for a brand that is not in the fleet. Given a brand name it looks
 *    the domain up on the web (the hub's job; a search needs a key and a
 *    quota). Given a URL or hostname no lookup is needed: see `domainFromInput`.
 */
export type SiteProvider = "fleet" | "web";

export interface SiteDirectoryEntry {
  provider: SiteProvider;
  /** deco site name (fleet only). */
  site?: string;
  brand?: string;
  /** Production hostname when known. */
  host?: string;
  org?: string;
}

export interface SiteDirectory {
  provider: SiteProvider;
  search(query: string, limit?: number): Promise<SiteDirectoryEntry[]>;
}

/** Knows no sites: the wizard falls back to free text plus `parity intake detect`. */
export const stubDirectory = (provider: SiteProvider): SiteDirectory => ({
  provider,
  search: async () => [],
});

/**
 * A URL or bare hostname typed into the brand box, as a prod URL; null when it
 * is a brand name that needs a lookup. A single word is a brand, not a host:
 * `acme` is never turned into `acme`, and `acme.com.br` always is.
 */
export function domainFromInput(input: string): string | null {
  const t = input.trim();
  if (!t || /\s/.test(t)) return null;
  const candidate = /^https?:\/\//i.test(t) ? t : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t) ? `https://${t}` : null;
  if (!candidate) return null;
  try {
    return new URL(candidate).origin;
  } catch {
    return null;
  }
}

/** Fleet first, then web; one entry per host (the fleet's wins); a directory that fails contributes nothing. */
export async function searchSites(
  dirs: SiteDirectory[],
  query: string,
  limit = 10,
): Promise<SiteDirectoryEntry[]> {
  const typed = domainFromInput(query);
  const results = await Promise.all(dirs.map((d) => d.search(query, limit).catch(() => [])));
  const seen = new Set<string>();
  const out: SiteDirectoryEntry[] = [];
  const ordered = dirs
    .map((d, i) => ({ d, r: results[i] ?? [] }))
    .sort((a, b) => Number(b.d.provider === "fleet") - Number(a.d.provider === "fleet"))
    .flatMap((x) => x.r);
  if (typed) out.push({ provider: "web", host: new URL(typed).host });
  for (const e of ordered) {
    const key = (e.host ?? e.site ?? e.brand ?? "").toLowerCase();
    if (key && seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.slice(0, limit);
}

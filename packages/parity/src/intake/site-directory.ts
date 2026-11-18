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
  /** A lookup, not a fact: the host was probed from the brand name, nobody confirmed it is the store. */
  guess?: boolean;
  /** The page's <title>, for judging a guess. */
  title?: string;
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

/** The deco control plane, over MCP-on-HTTP, with the operator's own credentials. Null = no credentials here. */
export function fleetDirectoryFromEnv(env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = (...a) => fetch(...a)): SiteDirectory | null {
  const url = env.PARITY_FLEET_URL;
  const token = env.PARITY_FLEET_TOKEN;
  if (!url || !token) return null;
  return {
    provider: "fleet",
    async search(query, limit = 10) {
      const r = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SITE_FLEET_LIST", arguments: {} } }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`fleet: HTTP ${r.status}`);
      const body = (await r.json()) as { result?: { content?: Array<{ text?: string }> } };
      let rows: unknown;
      try {
        rows = JSON.parse(body.result?.content?.[0]?.text ?? "[]");
      } catch {
        return [];
      }
      const list = Array.isArray(rows) ? rows : ((rows as { sites?: unknown[] })?.sites ?? []);
      const q = query.trim().toLowerCase();
      const out: SiteDirectoryEntry[] = [];
      for (const raw of list as Array<Record<string, unknown>>) {
        const site = String(raw.site ?? raw.name ?? raw.slug ?? "");
        const domains = Array.isArray(raw.domains) ? (raw.domains as unknown[]).map(String) : [];
        const host = String(raw.host ?? raw.domain ?? domains[0] ?? "");
        const org = typeof raw.org === "string" ? raw.org : undefined;
        if (!site) continue;
        if (q && !`${site} ${host} ${org ?? ""} ${domains.join(" ")}`.toLowerCase().includes(q)) continue;
        out.push({ provider: "fleet", site, host: host || undefined, org });
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}

const TITLE = /<title[^>]*>([^<]{1,160})<\/title>/i;

/**
 * Brand name -> candidate domains. A GUESS, and says so: `<brand>.com.br` and `<brand>.com` are
 * probed, and a host that answers is offered with its page title for the person to judge. A URL or
 * hostname needs no lookup (`searchSites` adds it itself).
 */
export function webDirectory(fetchFn: typeof fetch = (...a) => fetch(...a)): SiteDirectory {
  return {
    provider: "web",
    async search(query, limit = 5) {
      const brand = query.trim();
      if (!brand || domainFromInput(brand)) return [];
      const slug = brand.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[^a-z0-9]/g, "");
      if (slug.length < 2) return [];
      const hosts = [`www.${slug}.com.br`, `www.${slug}.com`];
      const found = await Promise.all(
        hosts.map(async (host): Promise<SiteDirectoryEntry | null> => {
          try {
            const r = await fetchFn(`https://${host}/`, { redirect: "follow", signal: AbortSignal.timeout(4000), headers: { "user-agent": "Mozilla/5.0 (parity site lookup)" } });
            if (!r.ok) return null;
            const html = (await r.text()).slice(0, 65536);
            const title = TITLE.exec(html)?.[1]?.trim().replace(/\s+/g, " ");
            return { provider: "web", brand, host: new URL(r.url).host, title, guess: true };
          } catch {
            return null;
          }
        }),
      );
      return found.filter((x): x is SiteDirectoryEntry => x !== null).slice(0, limit);
    },
  };
}

/**
 * Brand/site autocomplete for the wizard. The real source is deco's control plane
 * (`SITE_LIST` / `SITE_FLEET_LIST`), queried by the hub with the operator's own
 * login; nothing here calls a private API. A hub implements `SiteDirectory` and the
 * wizard only sees this shape, so the stub below is what runs without one.
 */
export interface SiteDirectoryEntry {
  /** deco site name. */
  site: string;
  brand?: string;
  /** Production hostname when known. */
  host?: string;
  org?: string;
}

export interface SiteDirectory {
  search(query: string, limit?: number): Promise<SiteDirectoryEntry[]>;
}

/** Knows no sites: the wizard falls back to free text plus `parity intake detect`. */
export const stubSiteDirectory: SiteDirectory = { search: async () => [] };

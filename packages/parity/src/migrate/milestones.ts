/**
 * Milestones: what the owner wants shipped first. A milestone names pages (a path, or a page KIND
 * that is resolved against the plan) and the flows that must pass on the candidate. Pure and
 * dependency-free: the cockpit wizard imports the default from here.
 */
export interface Milestone {
  id: string;
  name: string;
  /** Paths (`/cart`) or page kinds (`home`, `plp`, `pdp`, `cart`, `checkout`). */
  pages: string[];
  flows: string[];
}

/** What a store ships first when the owner did not say: the path from the home page to payment. */
export const DEFAULT_MILESTONE: Milestone = {
  id: "purchase",
  name: "Fluxo de compra",
  pages: ["home", "plp", "pdp", "cart", "checkout"],
  // `checkout` is judged up to `select-payment`: placing an order is never automated.
  flows: ["purchase-journey", "checkout"],
};

export interface ResolvedMilestone extends Milestone {
  /** The plan's page paths the entries resolved to, in entry order. */
  resolved: string[];
  /**
   * Entries that matched no plan page (a kind the crawl never found, a path not in the plan).
   * Kept and listed, never dropped: a checkout that cannot be crawled is a gap the owner must
   * see, not a milestone that quietly closes without it.
   */
  missing: string[];
}

/** Entries starting with `/` are paths; anything else is a page kind. A kind can match several pages. */
export function resolveMilestone(plan: { pages: Array<{ path: string; kind: string }> }, m: Milestone): ResolvedMilestone {
  const resolved: string[] = [];
  const missing: string[] = [];
  for (const entry of m.pages) {
    const hit = plan.pages.filter((p) => (entry.startsWith("/") ? p.path === entry : p.kind === entry)).map((p) => p.path);
    if (!hit.length) missing.push(entry);
    for (const p of hit) if (!resolved.includes(p)) resolved.push(p);
  }
  return { ...m, resolved, missing };
}

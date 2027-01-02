/**
 * Commerce for a VTEX store whose account nobody gave us: what any shopper's browser already reaches. Product,
 * listing, search and cart are the store's public endpoints (`/pub/`), keyed by nothing but the account name, which
 * the detection reads off the live site (`intake/detect.ts`, `vtexAccountIn`). No app key, no token, so nothing to
 * ask the owner for.
 *
 * What holds:
 *   - The account comes from what was recorded or seen, in that order (the run's state, the intake, the hosts in the
 *     capture's block tree), and says which. None found is said, never a placeholder passed off as the store.
 *   - What needs a shopper's or the store's credential (login, order history) is an open item. The journey up to the
 *     cart does not depend on either: the cart is an anonymous `orderForm`, and checkout is the store's own.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { vtexAccountIn } from "../../intake/detect.ts";

export interface VtexAccount {
  account: string;
  /** Where it was read: `state` (source.vtexAccount), `intake` (source.vtexAccount), `capture` (blocks.json hosts). */
  from: "state" | "intake" | "capture";
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ok = (v: unknown): v is string => typeof v === "string" && NAME.test(v);

/** The store's VTEX account for this migration, or null when nothing recorded or seen names one. */
export function vtexAccountOf(
  dir: string,
  state: { source?: { vtexAccount?: unknown; prodUrl?: unknown } } | null,
): VtexAccount | null {
  if (ok(state?.source?.vtexAccount)) return { account: state.source.vtexAccount, from: "state" };
  try {
    const intake = JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"));
    if (ok(intake?.source?.vtexAccount))
      return { account: intake.source.vtexAccount, from: "intake" };
  } catch {}
  const prod = state?.source?.prodUrl;
  const host = typeof prod === "string" && URL.canParse(prod) ? new URL(prod).host : "";
  const blocks = join(dir, "migrate", host, "blocks.json");
  if (host && existsSync(blocks)) {
    const seen = vtexAccountIn(readFileSync(blocks, "utf8"));
    if (ok(seen)) return { account: seen, from: "capture" };
  }
  return null;
}

/** The public endpoints of the account, as templates (`{slug}`), and what stays open without a credential. */
export function vtexPublicCommerce(account: string) {
  const api = `https://${account}.vtexcommercestable.com.br/api`;
  const search = `${api}/catalog_system/pub/products/search`;
  return {
    account,
    endpoints: {
      product: `${search}/{slug}/p`,
      listing: `${search}/{category-path}?_from={from}&_to={to}&O={orderBy}`,
      collection: `${search}?fq=productClusterIds:{collection}&_from=0&_to={count-1}`,
      search: `${search}?ft={term}&_from={from}&_to={to}`,
      cart: `${api}/checkout/pub/orderForm`,
      addToCart: `${api}/checkout/pub/orderForm/{orderFormId}/items`,
    },
    open: [
      "login: the shopper signs in on the store's own VTEX ID; the run has no credential to build or test it here",
      "order history: it needs a signed-in shopper's session; link to the store's own account page instead",
    ],
  };
}

/** One line for a porter's brief: where commerce data comes from, and what is not to be built. */
export function commerceBrief(a: VtexAccount): string {
  const c = vtexPublicCommerce(a.account);
  const e = c.endpoints;
  return `the store's public VTEX APIs of account ${a.account} (from ${a.from}), no secret: product ${e.product}, listing ${e.listing}, collection ${e.collection}, search ${e.search}, cart ${e.cart} and ${e.addToCart}. Call them from the server (a route handler), not the browser of another domain. Open, not to be built: ${c.open.join("; ")}.`;
}

/**
 * `discovery.config.js` with the account as its `api.storeId` fallback: the template's line is
 * `storeId: process.env.VTEX_STORE_ID || 'your-vtex-account'`. A file without that line is an error, so a template
 * that changed shape is said rather than left with its placeholder. The value is public: the file is client-bundled.
 */
export function setStoreId(
  text: string,
  account: string,
): { text: string; changed: boolean } | { error: string } {
  const re = /(storeId:\s*process\.env\.VTEX_STORE_ID\s*\|\|\s*)(['"])([^'"]*)\2/;
  const m = re.exec(text);
  if (!m) return { error: "no `storeId: process.env.VTEX_STORE_ID || '<account>'` line to set" };
  if (m[3] === account) return { text, changed: false };
  return { text: text.replace(re, `$1$2${account}$2`), changed: true };
}

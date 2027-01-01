import { launchBrowser } from "../engine/browser.ts";
import { type BuyVerdict, type BuyWalk, judgeBuy, walkBuyPath } from "../engine/buy-path.ts";
import { loadParityRc } from "../ignore/parser.ts";
import type { Viewport } from "../types/schema.ts";

export interface BuyOptions {
  cand: string;
  base: string;
  page?: string;
  product?: string;
  viewports: string;
  json?: boolean;
  /** Smaller in tests (`BuyWalkOptions.waitMs`). */
  waitMs?: number;
}

export interface BuyReport extends BuyVerdict {
  cand: string;
  base: string;
  /** Always false: the walk stops at the cart, and a pass must not read as a checkout that works. */
  checkoutWalked: false;
  viewports: Array<BuyVerdict & { viewport: Viewport; pr: BuyWalk; base: BuyWalk }>;
}

const NOT_WALKED = "The checkout itself was not walked: this stops at the cart";

/** Both viewports in one answer: one refusal refuses, and a pass needs both. */
export function buyReport(
  sides: { cand: string; base: string },
  viewports: BuyReport["viewports"],
): BuyReport {
  const worst = (["changes", "inconclusive"] as const).find((v) =>
    viewports.some((x) => x.verdict === v),
  );
  const verdict = worst ?? (viewports.length ? "ok" : "inconclusive");
  // The reason is cut at 600 characters where the hub keeps it: what decided goes first, and the limit before the rest.
  const said = viewports
    .filter((v) => v.verdict === verdict)
    .map((v) => `${v.viewport}: ${v.reason}`);
  const reason =
    verdict === "ok" ? [NOT_WALKED, ...said].join(". ") : [...said, NOT_WALKED].join(". ");
  return { ...sides, verdict, reason, checkoutWalked: false, viewports };
}

export async function buyPath(o: BuyOptions): Promise<BuyReport> {
  const rc = loadParityRc();
  const browser = await launchBrowser();
  try {
    const out: BuyReport["viewports"] = [];
    for (const viewport of o.viewports.split(",") as Viewport[]) {
      const walk = (base: string) =>
        walkBuyPath(browser, {
          ...{ base, page: o.page, product: o.product, viewport, rc, waitMs: o.waitMs },
        });
      const [base, first] = await Promise.all([walk(o.base), walk(o.cand)]);
      // A refusal sends a fixer to work: seen twice, or it is not one.
      const pr = judgeBuy(base, first).verdict === "changes" ? await walk(o.cand) : first;
      out.push({ viewport, ...judgeBuy(base, pr), pr, base });
    }
    return buyReport({ cand: o.cand, base: o.base }, out);
  } finally {
    await browser.close();
  }
}

/** 0 the PR adds to the cart as the base does, 1 the base does and the PR does not, 2 could not tell (never a pass). */
export async function buyCommand(o: BuyOptions): Promise<number> {
  const vps = o.viewports.split(",");
  const wrong =
    !o.page && !o.product
      ? "give --page (a page with a shelf), --product (a product page), or both"
      : [o.cand, o.base].some((u) => !URL.canParse(u))
        ? "--cand and --base must be absolute URLs"
        : vps.some((v) => !/^(mobile|tablet|desktop)$/.test(v))
          ? `--viewports takes mobile, tablet and desktop, not "${o.viewports}"`
          : undefined;
  if (wrong) {
    console.error(`[parity buy] ${wrong}`);
    return 2;
  }
  const r = await buyPath(o);
  console.log(o.json ? JSON.stringify(r) : `${r.verdict}: ${r.reason}`);
  return r.verdict === "ok" ? 0 : r.verdict === "changes" ? 1 : 2;
}

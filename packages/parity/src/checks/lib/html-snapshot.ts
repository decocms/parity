import { hasDocument } from "../../storage/packed-html.ts";
import type { CheckResult, Issue, PageCapture, Side } from "../../types/schema.ts";
import type { Check, CheckContext } from "../index.ts";
import { addWithheld } from "./counts.ts";
import { captureKey, pairCaptures } from "./pairing.ts";

/**
 * True when this capture carries no HTML to judge. `page.content()` never serializes a live
 * document to "" — even a blank page is `<html><head></head><body></body></html>` — so an empty
 * string means the read failed (capture budget spent, navigation mid-flight), not that the page
 * is empty. `htmlSnapshotFailed` is the capture saying so explicitly.
 */
export function htmlUnread(page: PageCapture): boolean {
  return page.htmlSnapshotFailed === true || !hasDocument(page, "html");
}

/**
 * Wrap a check that reads `PageCapture.html` so an unread snapshot is never judged.
 *
 * Read as-is, an empty cand snapshot is a page with 0 links, 0 buttons, no title and no
 * canonical: three `high` findings on a page whose screenshot shows it fully rendered (store-d,
 * /roupas/camisetas-off mobile). The guard sits here, once, rather than in each check, so a new
 * HTML check cannot forget it. A page key whose HTML was not read on either side is withheld
 * from the check on BOTH sides — judging the readable side alone is a one-sided verdict — and is
 * reported as inconclusive instead, so "nothing compared" never renders as a clean pass.
 */
export function withHtmlSnapshot(check: Check): Check {
  const guarded = async (ctx: CheckContext): Promise<CheckResult> => {
    const unread = new Map<string, { sides: Side[]; page: PageCapture }>();
    for (const [side, pages] of [
      ["prod", ctx.prodPages],
      ["cand", ctx.candPages],
    ] as const) {
      const readKeys = new Set(pages.filter((p) => !htmlUnread(p)).map(captureKey));
      for (const p of pages) {
        const key = captureKey(p);
        if (readKeys.has(key)) continue;
        const entry = unread.get(key) ?? { sides: [], page: p };
        if (!entry.sides.includes(side)) entry.sides.push(side);
        unread.set(key, entry);
      }
    }
    if (unread.size === 0) return check(ctx);

    const keep = (pages: PageCapture[]) => pages.filter((p) => !unread.has(captureKey(p)));
    const result = await check({
      ...ctx,
      prodPages: keep(ctx.prodPages),
      candPages: keep(ctx.candPages),
    });
    const issues: Issue[] = [...unread].map(([key, { sides, page }]) => ({
      id: `${result.name}:snapshot-missing:${key}`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: key,
      check: result.name,
      summary: `HTML não capturado em ${sides.join(" e ")} (${key}) — página não comparada por ${result.name}`,
      details:
        "The page answered but its HTML snapshot came back empty (capture budget spent or the read failed), so this check had nothing to judge on that side. Not a finding: re-run the page, or capture it with `parity html --url`.",
      evidence: page.screenshotPath ? [{ kind: "screenshot", path: page.screenshotPath }] : [],
    }));
    // Only a withheld key that is a PAIR was a unit this check would have judged; an unread page
    // with no counterpart was never going to be compared, so it must not inflate `inconclusive`.
    const pairKeys = new Set(pairCaptures(ctx.prodPages, ctx.candPages).pairs.map((p) => p.key));
    const withheld = [...unread.keys()].filter((k) => pairKeys.has(k)).length;
    return addWithheld(
      {
        ...result,
        status: result.status === "pass" ? "warn" : result.status,
        issues: [...result.issues, ...issues],
      },
      withheld,
    );
  };
  Object.defineProperty(guarded, "name", { value: check.name });
  return guarded;
}

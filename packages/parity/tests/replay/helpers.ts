import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CheckContext, runAllChecks } from "../../src/checks/index.ts";
import { recordFetch, saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

export const META = { prodUrl: "https://example.com", candUrl: "https://candidate.example.com" };
export const FOUR = [
  "meta-seo-parity",
  "html-structural-diff",
  "http-status-parity",
  "image-loading-health",
];

export const PROD_HTML =
  '<html><head><title>Shop</title><meta name="description" content="d"></head><body><h1>Shop</h1><img src="a.jpg"></body></html>';
export const CAND_HTML_DIFFERENT =
  '<html><head><title>Other</title></head><body><h1>Shop</h1><img src="a.jpg" loading="lazy"></body></html>';

/** A context with one real (home) page pair; screenshots are written under `dir`. */
export function pairCtx(dir: string, prodHtml: string, candHtml: string): CheckContext {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "p.png"), PNG);
  writeFileSync(join(dir, "c.png"), PNG);
  const { prod, cand } = makePairedPages({
    prodHtml,
    candHtml,
    prodOver: { screenshotPath: join(dir, "p.png") },
    candOver: { screenshotPath: join(dir, "c.png") },
  });
  return makeContext({ prodPages: [prod], candPages: [cand], outDir: join(dir, "out") });
}

/** Saves `ctx` the way `parity run --record` does: the context first, then the checks' fetches. */
export async function record(
  recDir: string,
  ctx: CheckContext,
  checkNames?: string[],
  fetchStub?: (url: string) => Response,
): Promise<void> {
  saveCheckContext(recDir, ctx, { ...META, ...(checkNames ? { checkNames } : {}) });
  const run = () => runAllChecks(ctx, undefined, checkNames ? new Set(checkNames) : undefined);
  if (fetchStub) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (i: RequestInfo | URL) => fetchStub(String(i))) as typeof fetch;
    try {
      const { log } = await recordFetch(run);
      saveFetchLog(recDir, log);
    } finally {
      globalThis.fetch = orig;
    }
  } else {
    saveFetchLog(recDir, (await recordFetch(run)).log);
  }
}

/**
 * `favicon-parity` catches its own failed fetch and reports `pass` (verified: same status with the
 * fetch answered and with it throwing), so it is the check that proves a swallowed unrecorded
 * request is still caught by the replay.
 */
export const ICON_HTML =
  '<html><head><title>x</title><link rel="icon" href="/f.ico"></head><body>x</body></html>';

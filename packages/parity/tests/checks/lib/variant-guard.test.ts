import { describe, expect, it } from "vitest";
import { getCheckByName } from "../../../src/checks/index.ts";
import { variantMismatches } from "../../../src/checks/lib/variant-guard.ts";
import { networkSummaryDelta as networkRaw } from "../../../src/checks/network-summary.ts";
import { detectRunCaveats } from "../../../src/engine/run-context.ts";
import { fingerprintVariant } from "../../../src/engine/variant.ts";
import type { NetworkEntry, PageCapture, ServingStack } from "../../../src/types/schema.ts";
import { makeContext } from "../../helpers/make-context.ts";
import { makePageCapture } from "../../helpers/make-page-capture.ts";

/**
 * store-d: prod A/B-splits between the legacy Fresh build and the new TanStack
 * one (`_deco_bucket`). A run drew Fresh on some prod pages and TanStack on
 * others, and every Fresh pair reported framework differences as regressions.
 */

const FRESH_HTML =
  '<html><head><script src="/_frsh/js/abc/main.js"></script></head><body><script id="__FRSH_STATE">{}</script></body></html>';
const TANSTACK_HTML =
  '<html><head><script type="module" src="/assets/main-x1.js"></script></head><body><script>$_TSR={}</script></body></html>';

const req = (i: number): NetworkEntry => ({
  url: `https://x/r${i}.js`,
  method: "GET",
  status: 200,
  resourceType: "script",
  fromCache: false,
  bytes: 1000,
  durationMs: 10,
  cacheControl: null,
  serverTiming: null,
  decoSection: null,
});
const reqs = (n: number) => Array.from({ length: n }, (_, i) => req(i));

function page(side: "prod" | "cand", path: string, stack: ServingStack, n: number): PageCapture {
  const host = side === "prod" ? "https://www.acme.com" : "https://acme.deco.site";
  const html = stack === "fresh" ? FRESH_HTML : TANSTACK_HTML;
  return makePageCapture({
    url: `${host}${path}`,
    finalUrl: `${host}${path}`,
    side,
    html,
    network: reqs(n),
    variant: fingerprintVariant(html, {}, ["_deco_bucket"]),
  });
}

describe("fingerprintVariant", () => {
  it("reads Fresh and TanStack markers, A/B cookie names, never cookie values", () => {
    const fresh = fingerprintVariant(FRESH_HTML, { "x-powered-by": "deco" }, ["_deco_bucket", "sid"]);
    expect(fresh.stack).toBe("fresh");
    expect(fresh.signals).toEqual(
      expect.arrayContaining(["x-powered-by=deco", "fresh:__FRSH_STATE", "fresh:/_frsh/js", "cookie:_deco_bucket"]),
    );
    expect(fresh.signals).not.toContain("cookie:sid");
    const tsr = fingerprintVariant(TANSTACK_HTML, {}, []);
    expect(tsr).toEqual({ stack: "tanstack", signals: ["tanstack:$_TSR", "bundle:/assets/*.js"] });
  });

  it("stays unknown on no markers, a bare /assets bundle, or both families", () => {
    expect(fingerprintVariant("<html></html>", {}, []).stack).toBe("unknown");
    expect(fingerprintVariant('<script src="/assets/a.js"></script>', {}, []).stack).toBe("unknown");
    expect(fingerprintVariant(FRESH_HTML + TANSTACK_HTML, {}, []).stack).toBe("unknown");
  });
});

describe("mixed prod variants", () => {
  // prod: / Fresh, /roupas TanStack; cand TanStack everywhere. Every pair has a volume gap.
  const ctx = () =>
    makeContext({
      // The candidate makes MORE requests: fewer is a note on any pair (network-summary.ts).
      prodPages: [page("prod", "/", "fresh", 5), page("prod", "/roupas", "tanstack", 5)],
      candPages: [page("cand", "/", "tanstack", 20), page("cand", "/roupas", "tanstack", 20)],
    });

  it("adds a run caveat naming the split and how to pin it", () => {
    const { prodPages, candPages } = ctx();
    const caveats = detectRunCaveats({
      prodUrl: "https://www.acme.com",
      candUrl: "https://acme.deco.site",
      prodPages,
      candPages,
      llmEnabled: true,
    });
    const mixed = caveats.find((c) => c.id === "prod-mixed-variants");
    expect(mixed?.summary).toBe(
      "prod served mixed variants: 1 page Fresh, 1 TanStack — pin with --prod-cookie/--prod-header",
    );
    expect(caveats.some((c) => c.id === "prod-ab-unpinned")).toBe(false);
  });

  it("makes stack-sensitive checks inconclusive for the cross-stack pair only", async () => {
    const result = await getCheckByName("network-summary-delta")!(ctx());
    const home = result.issues.filter((i) => i.page === "/::mobile");
    expect(home).toHaveLength(1);
    expect(home[0]).toMatchObject({ inconclusive: true, severity: "low" });
    expect(home[0]?.details).toContain("pin with --prod-cookie/--prod-header");
    // The same-stack pair is still judged — the guard withholds, it does not blank the check.
    expect(result.issues.some((i) => i.page === "/roupas::mobile" && !i.inconclusive)).toBe(true);
  });

  it("guards html-structural-diff and web-vitals-mobile too", async () => {
    for (const name of ["html-structural-diff", "web-vitals-mobile"]) {
      const r = await getCheckByName(name)!(ctx());
      expect(r.issues.some((i) => i.page === "/::mobile" && i.inconclusive), name).toBe(true);
    }
  });
});

describe("false-positive guard: one variant per side", () => {
  it.each([
    ["Fresh prod vs TanStack cand (the normal migration)", "fresh", "tanstack"],
    ["same stack on both sides", "tanstack", "tanstack"],
  ] as const)("%s → checks unchanged, no caveat", async (_label, prodStack, candStack) => {
    const c = makeContext({
      prodPages: [page("prod", "/", prodStack, 20), page("prod", "/roupas", prodStack, 20)],
      candPages: [page("cand", "/", candStack, 5), page("cand", "/roupas", candStack, 5)],
    });
    expect(variantMismatches(c.prodPages, c.candPages)).toBeNull();
    const guarded = await getCheckByName("network-summary-delta")!(c);
    const raw = networkRaw(c);
    expect(raw.issues.length).toBeGreaterThan(0); // floor: there was something to keep
    expect({ ...guarded, durationMs: 0 }).toEqual({ ...raw, durationMs: 0 });
    const caveats = detectRunCaveats({
      prodUrl: "https://www.acme.com",
      candUrl: "https://acme.deco.site",
      prodPages: c.prodPages,
      candPages: c.candPages,
      llmEnabled: true,
      prodPinned: true,
    });
    expect(caveats.filter((cv) => cv.id.includes("variant") || cv.id.includes("ab-"))).toEqual([]);
  });

  it("an unpinned prod carrying an A/B cookie gets an info caveat, not a warn", () => {
    const caveats = detectRunCaveats({
      prodUrl: "https://www.acme.com",
      candUrl: "https://acme.deco.site",
      prodPages: [page("prod", "/", "fresh", 1)],
      candPages: [page("cand", "/", "tanstack", 1)],
      llmEnabled: true,
    });
    expect(caveats.find((c) => c.id === "prod-ab-unpinned")?.level).toBe("info");
  });
});

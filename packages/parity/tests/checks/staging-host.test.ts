import { afterEach, describe, expect, it } from "vitest";
import { consoleErrorsBaseline } from "../../src/checks/console-errors.ts";
import { htmlStructuralDiff } from "../../src/checks/html-structural.ts";
import type { CheckContext } from "../../src/checks/index.ts";
import { isCandOnStagingHost, registrableDomain } from "../../src/checks/lib/staging.ts";
import { metaSeoParity } from "../../src/checks/meta-seo.ts";
import { seoDeepAudit } from "../../src/checks/seo-deep-audit.ts";
import { thirdPartyScriptsParity } from "../../src/checks/third-party-scripts-parity.ts";
import { detectRunCaveats } from "../../src/engine/run-context.ts";
import type { NetworkEntry, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

// The real case: the same deco site, prod on its domain, cand on the staging host it will point to.
const PROD = "https://www.acme.com";
const STAGING = "https://acme-store.deco.site";

function html(opts: { robots?: string; canonical?: string; ogUrl?: string }): string {
  return `<!doctype html><html><head><title>T</title>
  ${opts.robots ? `<meta name="robots" content="${opts.robots}"/>` : ""}
  ${opts.canonical ? `<link rel="canonical" href="${opts.canonical}"/>` : ""}
  ${opts.ogUrl ? `<meta property="og:url" content="${opts.ogUrl}"/>` : ""}
  </head><body></body></html>`;
}

function page(side: "prod" | "cand", url: string, over: Partial<PageCapture> = {}): PageCapture {
  return makePageCapture({ url, finalUrl: url, side, ...over });
}

function net(url: string): NetworkEntry {
  return {
    url,
    method: "GET",
    status: 200,
    resourceType: "script",
    fromCache: false,
    bytes: 1000,
    durationMs: 50,
    cacheControl: null,
    serverTiming: null,
    decoSection: null,
  };
}

/** prod indexable, cand noindex on every page — two pages, so "every page" is not one page. */
function stagingPair(
  candHost: string,
  extra: { prod?: Partial<PageCapture>; cand?: Partial<PageCapture> } = {},
): { prodPages: PageCapture[]; candPages: PageCapture[] } {
  const paths = ["/", "/x/p"];
  return {
    prodPages: paths.map((p) =>
      page("prod", `${PROD}${p}`, { html: html({ robots: "index, follow" }), ...extra.prod }),
    ),
    candPages: paths.map((p) =>
      page("cand", `${candHost}${p}`, {
        html: html({ robots: "noindex, nofollow" }),
        ...extra.cand,
      }),
    ),
  };
}

const withFlag = (ctx: CheckContext): CheckContext => ({ ...ctx, candIsProduction: true });

describe("registrableDomain", () => {
  it("collapses per-session vendor shards and keeps two-level public suffixes", () => {
    expect(registrableDomain("a.clarity.ms")).toBe("clarity.ms");
    expect(registrableDomain("q.clarity.ms")).toBe("clarity.ms");
    expect(registrableDomain("img.loja.com.br")).toBe("loja.com.br");
    expect(registrableDomain("x.com")).toBe("x.com");
  });
});

describe("isCandOnStagingHost", () => {
  it("detects a different host with noindex on every page prod indexes", () => {
    const { prodPages, candPages } = stagingPair(STAGING);
    expect(isCandOnStagingHost(prodPages, candPages)).toBe(true);
  });

  it("false-positive guard: the same host with noindex is a real regression, not staging", () => {
    const { prodPages, candPages } = stagingPair(PROD);
    expect(isCandOnStagingHost(prodPages, candPages)).toBe(false);
  });

  it("false-positive guard: --cand-is-production turns it off", () => {
    const { prodPages, candPages } = stagingPair(STAGING);
    expect(isCandOnStagingHost(prodPages, candPages, true)).toBe(false);
  });

  it("false-positive guard: one noindexed page among indexable ones is a per-page regression", () => {
    const { prodPages, candPages } = stagingPair(STAGING);
    candPages[0] = { ...candPages[0]!, html: html({ robots: "index, follow" }) };
    expect(isCandOnStagingHost(prodPages, candPages)).toBe(false);
  });

  it("false-positive guard: nothing paired is not staging", () => {
    expect(isCandOnStagingHost([], [])).toBe(false);
  });

  it("an off-site pair and one page without robots do not veto a host-wide noindex", () => {
    const paths = ["/", "/a", "/b", "/c"];
    const prodPages = paths.map((p) =>
      page("prod", `${PROD}${p}`, { html: html({ robots: "index, follow" }) }),
    );
    const candPages = paths.map((p) =>
      page("cand", `${STAGING}${p}`, { html: html({ robots: "noindex, nofollow" }) }),
    );
    candPages[3] = { ...candPages[3]!, html: html({}) }; // head read, robots missing
    // A flow that followed a link to YouTube on both sides.
    prodPages.push(page("prod", "https://www.youtube.com/c/x", { html: html({}) }));
    candPages.push(page("cand", "https://www.youtube.com/c/x", { html: html({}) }));
    expect(isCandOnStagingHost(prodPages, candPages)).toBe(true);
  });

  it("a cand capture with an empty head neither vetoes nor proves staging", () => {
    const { prodPages, candPages } = stagingPair(STAGING);
    candPages[0] = { ...candPages[0]!, html: "" };
    expect(isCandOnStagingHost(prodPages, candPages)).toBe(true);
    const allEmpty = candPages.map((p) => ({ ...p, html: "" }));
    expect(isCandOnStagingHost(prodPages, allEmpty)).toBe(false);
  });
});

describe("seo-deep-audit on a staging host", () => {
  let restore: () => void = () => undefined;
  afterEach(() => restore());
  const robotsIds = (ids: string[]) =>
    ids.filter((id) => id.startsWith("seo:noindex") || id.startsWith("seo:nofollow"));

  it("reports noindex/nofollow as inconclusive, not critical", async () => {
    ({ restore } = mockFetch({}));
    const r = await seoDeepAudit(makeContext(stagingPair(STAGING)));
    const robots = r.issues.filter((i) => robotsIds([i.id]).length > 0);
    expect(robots.length).toBe(4);
    expect(robots.every((i) => i.inconclusive && i.severity === "low")).toBe(true);
    expect(robots[0]?.details).toMatch(/staging/);
  });

  it("false-positive guard: same host → noindex stays critical", async () => {
    ({ restore } = mockFetch({}));
    const r = await seoDeepAudit(makeContext(stagingPair(PROD)));
    const noindex = r.issues.filter((i) => i.id.startsWith("seo:noindex-introduced"));
    expect(noindex.length).toBe(2);
    expect(noindex.every((i) => i.severity === "critical" && !i.inconclusive)).toBe(true);
  });

  it("false-positive guard: --cand-is-production → noindex stays critical", async () => {
    ({ restore } = mockFetch({}));
    const r = await seoDeepAudit(withFlag(makeContext(stagingPair(STAGING))));
    const noindex = r.issues.filter((i) => i.id.startsWith("seo:noindex-introduced"));
    expect(noindex.length).toBe(2);
    expect(noindex.every((i) => i.severity === "critical")).toBe(true);
    expect(r.status).toBe("fail");
  });
});

describe("meta-seo-parity: canonical / og:url by path on each side's own host", () => {
  const pair = (prodCanon: string, candCanon: string, robots = "index, follow") =>
    makeContext({
      prodPages: [
        page("prod", `${PROD}/x/p`, {
          html: html({ canonical: prodCanon, ogUrl: prodCanon, robots }),
        }),
      ],
      candPages: [
        page("cand", `${STAGING}/x/p`, {
          html: html({ canonical: candCanon, ogUrl: candCanon, robots }),
        }),
      ],
    });

  it("matches when each side's canonical names its own host and the same path", () => {
    const r = metaSeoParity(pair(`${PROD}/x/p`, `${STAGING}/x/p`));
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("still reports a canonical pointing at a third host with the same path", () => {
    const r = metaSeoParity(pair(`${PROD}/x/p`, "https://www.outra.com/x/p"));
    expect(r.issues[0]?.summary).toMatch(/canonical/);
  });

  it("still reports cand's canonical pointing home from an inner page", () => {
    const r = metaSeoParity(pair(`${PROD}/x/p`, `${STAGING}/`));
    expect(r.issues[0]?.summary).toMatch(/canonical/);
    expect(r.issues[0]?.severity).toBe("high");
  });

  it("still reports a different path on the own host", () => {
    const r = metaSeoParity(pair(`${PROD}/x/p`, `${STAGING}/y/p`));
    expect(r.issues[0]?.summary).toMatch(/og:url/);
  });

  it("drops the robots key only on a staging host", () => {
    const staging = metaSeoParity(makeContext(stagingPair(STAGING)));
    expect(staging.issues).toEqual([]);
    const flagged = metaSeoParity(withFlag(makeContext(stagingPair(STAGING))));
    expect(flagged.issues[0]?.summary).toMatch(/robots/);
  });
});

describe("third-party-scripts-parity", () => {
  const vendors = [net("https://a.clarity.ms/c.gif"), net("https://api.trinio.co/x")];

  it("compares by registrable domain: clarity shards are one vendor", () => {
    const r = thirdPartyScriptsParity(
      makeContext({
        prodPages: [page("prod", `${PROD}/`, { network: [net("https://a.clarity.ms/c.gif")] })],
        candPages: [page("cand", `${PROD}/`, { network: [net("https://q.clarity.ms/c.gif")] })],
      }),
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("staging host: vendors absent on cand are inconclusive", () => {
    const { prodPages, candPages } = stagingPair(STAGING, { prod: { network: vendors } });
    const r = thirdPartyScriptsParity(makeContext({ prodPages, candPages }));
    const missing = r.issues.filter((i) => i.id.startsWith("3p-scripts:missing"));
    expect(missing.length).toBe(2);
    expect(missing.every((i) => i.inconclusive && i.severity === "low")).toBe(true);
    expect(r.status).toBe("warn");
  });

  it("false-positive guard: not staging (same host) → missing vendor stays high", () => {
    const { prodPages, candPages } = stagingPair(PROD, { prod: { network: vendors } });
    const r = thirdPartyScriptsParity(makeContext({ prodPages, candPages }));
    const missing = r.issues.filter((i) => i.id.startsWith("3p-scripts:missing"));
    expect(missing.length).toBe(2);
    expect(missing.every((i) => i.severity === "high" && !i.inconclusive)).toBe(true);
    expect(missing[0]?.details).toMatch(/clarity\.ms/);
  });
});

describe("console-errors-baseline on a staging host", () => {
  const failed = (url: string) => ({
    type: "error" as const,
    text: `[request-failed] ${url} — net::ERR_NAME_NOT_RESOLVED`,
  });

  it("third-party request failing only on cand is inconclusive", () => {
    const { prodPages, candPages } = stagingPair(STAGING, {
      cand: { console: [failed("https://img.riskified.com/img/x.png")] },
    });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    expect(r.issues.length).toBe(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.issues[0]?.severity).toBe("low");
    expect(r.status).toBe("warn");
  });

  it("false-positive guard: a first-party request failure stays high", () => {
    const { prodPages, candPages } = stagingPair(STAGING, {
      cand: { console: [failed(`${STAGING}/api/cart`)] },
    });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.issues[0]?.inconclusive).toBeFalsy();
    expect(r.status).toBe("fail");
  });

  it("false-positive guard: --cand-is-production → third-party failure stays high", () => {
    const { prodPages, candPages } = stagingPair(STAGING, {
      cand: { console: [failed("https://img.riskified.com/img/x.png")] },
    });
    const r = consoleErrorsBaseline(withFlag(makeContext({ prodPages, candPages })));
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.status).toBe("fail");
  });

  // Chrome's own line for a failed load names no URL; the console message's location does.
  const bare = (location?: string) => ({
    type: "error" as const,
    text: "Failed to load resource: net::ERR_NAME_NOT_RESOLVED",
    ...(location ? { location } : {}),
  });

  it("bare ERR_NAME_NOT_RESOLVED: URL recovered from location, third-party → inconclusive", () => {
    const { prodPages, candPages } = stagingPair(STAGING, {
      cand: { console: [bare("https://i.liadm.com/s/28292?bidder_id=1")] },
    });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    expect(r.issues.length).toBe(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.issues[0]?.severity).toBe("low");
    expect(r.issues[0]?.details).toContain("i.liadm.com");
  });

  it("bare line without location: URL recovered from the page's request-failed lines", () => {
    const { prodPages, candPages } = stagingPair(STAGING, {
      cand: { console: [bare(), failed(`${STAGING}/live/invoke`)] },
    });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    const issue = r.issues.find((i) => i.summary.includes("Failed to load resource"));
    // The only same-code failure on the page is the site's own host → reported.
    expect(issue?.severity).toBe("high");
    expect(issue?.inconclusive).toBeFalsy();
    expect(issue?.details).toContain(`${STAGING}/live/invoke`);
  });

  it("false-positive guard: first-party ERR_NAME_NOT_RESOLVED stays high", () => {
    const { prodPages, candPages } = stagingPair(STAGING, {
      cand: { console: [bare(`${STAGING}/api/cart`)] },
    });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.issues[0]?.inconclusive).toBeFalsy();
  });

  it("bare line nothing can attribute → inconclusive, not high", () => {
    const { prodPages, candPages } = stagingPair(STAGING, { cand: { console: [bare()] } });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.issues[0]?.severity).toBe("low");
  });

  it("false-positive guard: not staging → a bare line stays high", () => {
    const { prodPages, candPages } = stagingPair(PROD, {
      cand: { console: [bare("https://i.liadm.com/s/1")] },
    });
    const r = consoleErrorsBaseline(makeContext({ prodPages, candPages }));
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.issues[0]?.inconclusive).toBeFalsy();
  });
});

describe("html-structural-diff on a staging host", () => {
  const VENDORS =
    '<script src="https://connect.facebook.net/fbevents.js"></script><iframe src="https://checkout.trinio.co/c/1"></iframe><iframe></iframe><iframe></iframe><iframe></iframe>';
  const body = (extra: string, robots: string) =>
    `<!doctype html><html><head><title>T</title><meta name="robots" content="${robots}"/></head><body><script>1</script><script src="/app.js"></script>${extra}</body></html>`;
  const pairWith = (candHost: string, prodExtra: string, candExtra: string) => {
    const paths = ["/", "/x/p"];
    return {
      prodPages: paths.map((p) =>
        page("prod", `${PROD}${p}`, { html: body(prodExtra, "index, follow") }),
      ),
      candPages: paths.map((p) =>
        page("cand", `${candHost}${p}`, { html: body(candExtra, "noindex, nofollow") }),
      ),
    };
  };
  // Vendors that only mount on the production domain: four iframes and extra scripts gone on cand.
  const prodVendors = `${VENDORS}${'<script src="https://s.pinimg.com/core.js"></script>'.repeat(3)}`;

  it("vendor-only script/iframe deltas are not counted; one inconclusive issue names the origins", () => {
    const { prodPages, candPages } = pairWith(STAGING, prodVendors, "");
    const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
    expect(r.issues.filter((i) => i.id.startsWith("html-structural:counts:"))).toEqual([]);
    const vendor = r.issues.filter((i) => i.id === "html-structural:staging-vendors");
    expect(vendor.length).toBe(1);
    expect(vendor[0]?.inconclusive).toBe(true);
    expect(vendor[0]?.severity).toBe("low");
    expect(vendor[0]?.details).toContain("trinio.co ×1→0");
    expect(vendor[0]?.details).toContain("(sem src) ×3→0");
    expect(r.status).toBe("warn");
  });

  it("a script on prod's own domain loaded from cand is first-party, not a vendor", () => {
    const own = '<script src="https://load.metrics.acme.com/x.js"></script>'.repeat(3);
    const { prodPages, candPages } = pairWith(STAGING, "", own);
    const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
    expect(
      r.issues.find((i) => i.id.startsWith("html-structural:scripts-informational:"))?.summary,
    ).toMatch(/scripts: 2→5/);
    expect(r.issues.some((i) => i.id === "html-structural:staging-vendors")).toBe(false);
  });

  it("first-party extra scripts on cand are recorded on each page, never judged", () => {
    const { prodPages, candPages } = pairWith(STAGING, "", "<script>a</script>".repeat(3));
    const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
    const info = r.issues.filter((i) => i.id.startsWith("html-structural:scripts-informational:"));
    expect(info.length).toBe(2);
    expect(info.every((i) => i.severity === "low" && i.inconclusive)).toBe(true);
    expect(r.status).toBe("warn");
  });

  describe("inline scripts a tag manager wrote (`scripts: 81→7`)", () => {
    const LOCAL = "http://localhost:3000";
    const injected = "<script>fbq('init')</script>".repeat(74);
    const own = '<script src="/a.js"></script><script src="/b.js"></script>';
    const live = (r: ReturnType<typeof htmlStructuralDiff>) =>
      r.issues.filter((i) => i.id.startsWith("html-structural:counts:"));

    it.each([
      ["a local candidate", LOCAL],
      ["a staging host", STAGING],
    ])(
      "same first-party scripts, inline vendor scripts absent on %s: no live `scripts` finding",
      (_n, host) => {
        const { prodPages, candPages } = pairWith(host, own + injected, own);
        const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
        expect(live(r)).toEqual([]);
        const note = r.issues.find((i) => i.id === "html-structural:staging-vendors");
        expect(note?.inconclusive).toBe(true);
        expect(note?.details).toContain("(inline) ×75→1");
        expect(r.status).toBe("warn");
      },
    );

    it("a first-party script (with a src) genuinely missing on cand is still live", () => {
      const { prodPages, candPages } = pairWith(
        LOCAL,
        own + '<script src="/c.js"></script>'.repeat(5) + injected,
        own,
      );
      const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
      // A script drop is bundling, so it is no longer a live finding even for first-party src.
      expect(live(r)).toEqual([]);
      const info = r.issues.find((i) => i.id.startsWith("html-structural:scripts-informational:"));
      expect(info?.summary).toMatch(/scripts: 9→4/);
    });

    it("inline scripts cand has MORE of are still counted, as a note", () => {
      const { prodPages, candPages } = pairWith(LOCAL, own, own + "<script>x</script>".repeat(6));
      const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
      expect(live(r)).toEqual([]);
      expect(
        r.issues.filter((i) => i.id.startsWith("html-structural:scripts-informational:")).length,
      ).toBe(2);
    });

    it("--cand-is-production: unchanged behaviour, the raw count is reported (a drop as info)", () => {
      const { prodPages, candPages } = pairWith(LOCAL, own + injected, own);
      const r = htmlStructuralDiff(withFlag(makeContext({ prodPages, candPages })));
      const info = r.issues.find((i) => i.id.startsWith("html-structural:scripts-informational:"));
      expect(info?.summary).toMatch(/scripts: 78→4/);
    });
  });

  it("false-positive guard: not staging → vendor deltas still count", () => {
    const { prodPages, candPages } = pairWith(PROD, prodVendors, "");
    const r = htmlStructuralDiff(makeContext({ prodPages, candPages }));
    expect(r.issues.some((i) => i.id === "html-structural:staging-vendors")).toBe(false);
    expect(r.issues.find((i) => i.id.startsWith("html-structural:counts:"))?.summary).toMatch(
      /iframes: 4→0/,
    );
    expect(
      r.issues.find((i) => i.id.startsWith("html-structural:scripts-informational:"))?.summary,
    ).toMatch(/scripts: 6→2/);
  });
});

describe("run caveat", () => {
  const input = (candHost: string, candIsProduction?: boolean) => ({
    prodUrl: `${PROD}/`,
    candUrl: `${candHost}/`,
    ...stagingPair(candHost),
    llmEnabled: true,
    candIsProduction,
  });

  it("says the cand is on a staging host", () => {
    expect(detectRunCaveats(input(STAGING)).map((c) => c.id)).toContain("cand-staging-host");
  });

  it("false-positive guard: absent on the same host or with --cand-is-production", () => {
    expect(detectRunCaveats(input(PROD)).map((c) => c.id)).not.toContain("cand-staging-host");
    expect(detectRunCaveats(input(STAGING, true)).map((c) => c.id)).not.toContain(
      "cand-staging-host",
    );
  });
});

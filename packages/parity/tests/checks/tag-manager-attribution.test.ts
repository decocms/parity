import { describe, expect, it } from "vitest";
import { analyticsBeaconParity } from "../../src/checks/analytics-beacon-parity.ts";
import { htmlStructuralDiff } from "../../src/checks/html-structural.ts";
import { ALL_CHECKS_BY_NAME, type CheckContext } from "../../src/checks/index.ts";
import { isCandOnStagingHost } from "../../src/checks/lib/staging.ts";
import { thirdPartyScriptsParity } from "../../src/checks/third-party-scripts-parity.ts";
import type { NetworkEntry, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const PROD = "https://www.shop.com.br";
const PREVIEW = "https://shop-preview.deco.site";
const LOCAL = "http://localhost:5173";

const net = (url: string): NetworkEntry => ({
  url,
  method: "GET",
  status: 200,
  resourceType: "script",
  fromCache: false,
  bytes: 1,
  durationMs: 1,
  cacheControl: null,
  serverTiming: null,
  decoSection: null,
});

const GTM = "https://www.googletagmanager.com/gtm.js?id=GTM-ABC123";
const GA4 = "https://analytics.google.com/g/collect?v=2";
const PIXEL = "https://connect.facebook.net/en_US/fbevents.js";
const STRIPE = "https://js.stripe.com/v3/";
const CLARITY = "https://www.clarity.ms/tag/x";

const PATHS = ["/", "/p/x"];
function sides(candHost: string, prodUrls: string[], candUrls: string[]) {
  const mk = (side: "prod" | "cand", host: string, urls: string[]) =>
    PATHS.map((p) =>
      makePageCapture({
        side,
        url: `${host}${p}`,
        finalUrl: `${host}${p}`,
        network: urls.map(net),
      }),
    );
  return {
    prodPages: mk("prod", PROD, prodUrls),
    candPages: mk("cand", candHost, candUrls),
  };
}
const ctx = (s: ReturnType<typeof sides>, candIsProduction = false): CheckContext => ({
  ...makeContext(s),
  candIsProduction,
});

describe("analytics-beacon-parity: one finding per cause", () => {
  it("container absent on cand: one finding per page naming it and the tags it takes along", () => {
    const r = analyticsBeaconParity(ctx(sides(PREVIEW, [GTM, GA4, PIXEL], [])));
    expect(r.issues.map((i) => i.id).sort()).toEqual([
      "analytics-beacon:tag-manager-absent:/::mobile",
      "analytics-beacon:tag-manager-absent:/p/x::mobile",
    ]);
    const [issue] = r.issues;
    expect(issue?.severity).toBe("high");
    expect(issue?.summary).toMatch(/GTM-ABC123/);
    expect(issue?.details).toMatch(/GA4 collect beacon/);
    expect(issue?.details).toMatch(/Meta \(Facebook\) Pixel/);
    expect(issue?.details).toMatch(/presumida/);
    expect(r.status).toBe("fail");
  });

  it("false-positive guard: container present on cand, one tag missing -> its own finding", () => {
    const r = analyticsBeaconParity(ctx(sides(PREVIEW, [GTM, GA4, PIXEL], [GTM, GA4])));
    expect(r.issues.map((i) => i.id)).toEqual([
      "analytics-beacon:missing:meta-pixel:/::mobile",
      "analytics-beacon:missing:meta-pixel:/p/x::mobile",
    ]);
  });

  it("false-positive guard: no container in prod -> hard-coded tags stay per-tag", () => {
    const r = analyticsBeaconParity(ctx(sides(PREVIEW, [GA4, PIXEL], [])));
    expect(r.issues.map((i) => i.id).filter((id) => id.includes("tag-manager"))).toEqual([]);
    expect(r.issues.length).toBe(4);
  });

  it("local dev server: the consolidated finding is informational, and still there", () => {
    const r = analyticsBeaconParity(ctx(sides(LOCAL, [GTM, GA4], [])));
    expect(r.issues.length).toBe(2);
    expect(r.issues.every((i) => i.severity === "low" && i.inconclusive)).toBe(true);
    expect(r.status).toBe("warn");
  });

  it("false-positive guard: --cand-is-production on localhost keeps it high", () => {
    const r = analyticsBeaconParity(ctx(sides(LOCAL, [GTM, GA4], []), true));
    expect(r.issues.every((i) => i.severity === "high" && !i.inconclusive)).toBe(true);
  });

  it("false-positive guard: a real preview host keeps it high", () => {
    const r = analyticsBeaconParity(ctx(sides(PREVIEW, [GTM, GA4], [])));
    expect(r.issues.every((i) => i.severity === "high" && !i.inconclusive)).toBe(true);
  });
});

describe("third-party-scripts-parity: tag-manager vendors are the same cause", () => {
  it("container absent: analytics vendors alone -> low + inconclusive, still listed", () => {
    const r = thirdPartyScriptsParity(ctx(sides(PREVIEW, [GTM, GA4, PIXEL, CLARITY], [])));
    const missing = r.issues.filter((i) => i.id.startsWith("3p-scripts:missing"));
    expect(missing.length).toBe(2);
    expect(missing.every((i) => i.severity === "low" && i.inconclusive)).toBe(true);
    expect(missing[0]?.details).toMatch(/clarity\.ms/);
    expect(missing[0]?.details).toMatch(/analytics-beacon:tag-manager-absent/);
  });

  it("false-positive guard: a missing payment vendor stays high next to them", () => {
    const r = thirdPartyScriptsParity(ctx(sides(PREVIEW, [GTM, PIXEL, STRIPE], [])));
    const [issue] = r.issues.filter((i) => i.id.startsWith("3p-scripts:missing"));
    expect(issue?.severity).toBe("high");
    expect(issue?.details?.split("\n\n")[0]).toBe("stripe.com");
    expect(issue?.details).toMatch(/facebook\.net/);
  });

  it("false-positive guard: container present on cand -> missing vendors stay high", () => {
    const r = thirdPartyScriptsParity(ctx(sides(PREVIEW, [GTM, PIXEL, CLARITY], [GTM])));
    const [issue] = r.issues.filter((i) => i.id.startsWith("3p-scripts:missing"));
    expect(issue?.severity).toBe("high");
    expect(issue?.details).not.toMatch(/Explicadas/);
  });

  it("a google.* origin used for recaptcha is not swallowed", () => {
    const r = thirdPartyScriptsParity(
      ctx(sides(PREVIEW, [GTM, "https://www.google.com/recaptcha/api.js"], [])),
    );
    const [issue] = r.issues.filter((i) => i.id.startsWith("3p-scripts:missing"));
    expect(issue?.severity).toBe("high");
    expect(issue?.details?.split("\n\n")[0]).toBe("google.com");
  });
});

describe("html-structural-diff: tag-manager vendor scripts", () => {
  const page = (scripts: string) =>
    `<html><head><title>T</title></head><body>${scripts}<h1>x</h1></body></html>`;
  const vendorUrls = [
    "https://www.googletagmanager.com/gtag/js?id=1",
    "https://www.clarity.ms/tag/x",
    "https://connect.facebook.net/fbevents.js",
    "https://scripts.clarity.ms/c.js",
  ];
  const vendorScripts = vendorUrls.map((s) => `<script src="${s}"></script>`).join("");
  const build = (
    candHost: string,
    prodHtml: string,
    candHtml: string,
    prodUrls: string[],
    candUrls: string[],
  ) => {
    const s = sides(candHost, prodUrls, candUrls);
    return makeContext({
      prodPages: s.prodPages.map((p) => ({ ...p, html: prodHtml })),
      candPages: s.candPages.map((p) => ({ ...p, html: candHtml })),
    });
  };

  it("vendor-only script delta is not counted when the container is absent; listed once", () => {
    const r = htmlStructuralDiff(
      build(PREVIEW, page(vendorScripts), page(""), [GTM, ...vendorUrls], []),
    );
    expect(r.issues.filter((i) => i.id.startsWith("html-structural:counts:"))).toEqual([]);
    const note = r.issues.filter((i) => i.id === "html-structural:tag-manager-scripts");
    expect(note.length).toBe(1);
    expect(note[0]?.inconclusive).toBe(true);
    expect(note[0]?.details).toMatch(/clarity\.ms ×2→0/);
  });

  it("inline scripts the container wrote cannot be attributed and still fail", () => {
    const r = htmlStructuralDiff(
      build(
        PREVIEW,
        page(vendorScripts + "<script>a</script>".repeat(5)),
        page(""),
        [GTM, ...vendorUrls],
        [],
      ),
    );
    // Inline scripts stay counted (not attributed away); the remaining drop is info, not high.
    expect(
      r.issues.find((i) => i.id.startsWith("html-structural:scripts-informational:"))?.summary,
    ).toMatch(/scripts: 5→0/);
  });

  it("false-positive guard: container present on cand -> the script delta counts", () => {
    const r = htmlStructuralDiff(
      build(PREVIEW, page(vendorScripts), page(""), [GTM, ...vendorUrls], [GTM]),
    );
    expect(
      r.issues.filter((i) => i.id.startsWith("html-structural:scripts-informational:")).length,
    ).toBe(2);
    expect(r.issues.some((i) => i.id === "html-structural:tag-manager-scripts")).toBe(false);
  });
});

describe("uncaptured pair is withheld before the tag-manager logic (registered checks)", () => {
  it("a status-0 cand capture is not 'the container is absent'; the captured page still is", async () => {
    const s = sides(PREVIEW, [GTM, GA4, PIXEL], []);
    // "/" never answered: empty network, status 0 — exactly what looks like "does not load the container".
    s.candPages[0] = makePageCapture({
      side: "cand",
      url: `${PREVIEW}/`,
      finalUrl: `${PREVIEW}/`,
      status: 0,
      network: [],
    });
    for (const name of ["analytics-beacon-parity", "third-party-scripts-parity"]) {
      const r = await ALL_CHECKS_BY_NAME[name]?.(ctx(s));
      const ids = r?.issues.map((i) => i.id) ?? [];
      expect(ids, name).toContain(`${name}:not-captured:/::mobile`);
      expect(
        ids.filter((id) => id.includes("tag-manager-absent") && id.endsWith(":/::mobile")),
        name,
      ).toEqual([]);
    }
    const beacon = await ALL_CHECKS_BY_NAME["analytics-beacon-parity"]?.(ctx(s));
    expect(beacon?.issues.map((i) => i.id)).toContain(
      "analytics-beacon:tag-manager-absent:/p/x::mobile",
    );
  });
});

describe("isCandOnStagingHost: local dev server", () => {
  const stagingOf = (candHost: string, flag = false, prodHost = PROD) => {
    const s = sides(candHost, [], []);
    const prodPages: PageCapture[] = s.prodPages.map((p) => ({
      ...p,
      url: p.url.replace(PROD, prodHost),
      finalUrl: p.finalUrl.replace(PROD, prodHost),
    }));
    return isCandOnStagingHost(prodPages, s.candPages, flag);
  };

  it.each([LOCAL, "http://127.0.0.1:3000", "http://[::1]:3000", "http://shop.localhost:3000"])(
    "%s is a staging host without any noindex signal",
    (host) => expect(stagingOf(host)).toBe(true),
  );

  it("false-positive guard: --cand-is-production turns it off", () => {
    expect(stagingOf(LOCAL, true)).toBe(false);
  });

  it("false-positive guard: a preview host with indexable pages is not staging", () => {
    expect(stagingOf(PREVIEW)).toBe(false);
  });

  it("false-positive guard: both sides local is not 'cand stands in for prod'", () => {
    expect(stagingOf(LOCAL, false, "http://localhost:3000")).toBe(false);
  });

  it("false-positive guard: a private LAN address is not assumed to be a dev server", () => {
    expect(stagingOf("http://192.168.0.5:3000")).toBe(false);
  });

  it("false-positive guard: nothing captured is not staging", () => {
    expect(isCandOnStagingHost([], [])).toBe(false);
  });
});

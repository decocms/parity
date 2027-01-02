import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCheckByName } from "../../../src/checks/index.ts";
import { htmlUnread } from "../../../src/checks/lib/html-snapshot.ts";
import { lazyField, packFields } from "../../../src/storage/packed-html.ts";
import { makeContext } from "../../helpers/make-context.ts";
import { makePageCapture } from "../../helpers/make-page-capture.ts";
import { mockFetch } from "../../helpers/mock-fetch.ts";

/**
 * store-d, /roupas/camisetas-off mobile: cand's HTML snapshot came back "" while its screenshot
 * showed the page fully rendered. Read as-is that was three `high` findings — "links 126→0",
 * "title/description/canonical differ", "canonical gone on cand".
 */

// Every check registered behind withHtmlSnapshot in src/checks/index.ts.
const HTML_CHECKS = [
  "a11y-structure",
  "banner-aspect-ratio",
  "content-structure",
  "cookie-cep-modal-cls",
  "favicon-parity",
  "font-parity",
  "footer-links-health",
  "html-structural-diff",
  "image-loading-health",
  "lazy-section-presence",
  "meta-seo-parity",
  "nav-links-health",
  "not-found-parity",
  "pdp-breadcrumbs",
  "pdp-gallery-related",
  "picture-missing-dims",
  "section-order-parity",
  "seo-deep-audit",
];

const URL = "https://www.acme.com/roupas/camisetas-off";
const RICH = `<html lang="pt-BR"><head><title>Camisetas</title>
<meta name="description" content="Camisetas off">
<link rel="canonical" href="${URL}"><link rel="icon" href="/favicon.ico"></head>
<body><header><nav><a href="/a">A</a><a href="/b">B</a></nav></header>
<main><h1>Camisetas</h1>${'<a href="/p1/p"><picture><img src="x.jpg"></picture></a><button>Comprar</button>'.repeat(10)}</main>
<footer><a href="/f1">F1</a><a href="/f2">F2</a></footer></body></html>`;

const prod = () => makePageCapture({ url: URL, finalUrl: URL, side: "prod", html: RICH });
const cand = (over = {}) =>
  makePageCapture({
    url: URL.replace("www.acme.com", "acme-store.deco.site"),
    finalUrl: URL.replace("www.acme.com", "acme-store.deco.site"),
    side: "cand",
    screenshotPath: "/tmp/plp-mobile-cand.png",
    ...over,
  });

let restore: () => void;
beforeEach(() => {
  restore = mockFetch(() => ({ error: "ENETUNREACH" })).restore;
});
afterEach(() => restore());

describe("htmlUnread", () => {
  it("is true for an empty snapshot or an explicit failure, false for any real document", () => {
    expect(htmlUnread(cand({ html: "" }))).toBe(true);
    expect(htmlUnread(cand({ html: undefined }))).toBe(true);
    expect(htmlUnread(cand({ html: RICH, htmlSnapshotFailed: true }))).toBe(true);
    expect(htmlUnread(cand({ html: "<html><head></head><body></body></html>" }))).toBe(false);
  });

  // Asked of every page before each HTML check: opening them all was a gunzip per page per check.
  it("reads a packed page without opening it, and a packed empty one as unread", () => {
    const gz = gzipSync(RICH);
    const trailerOnly = Buffer.concat([Buffer.alloc(gz.length - 4), gz.subarray(-4)]);
    const held = cand({ html: undefined });
    lazyField(held, "html", () => trailerOnly);
    expect(htmlUnread(held)).toBe(false);
    const emptied = packFields(cand({ html: RICH }));
    emptied.html = "";
    expect(htmlUnread(emptied)).toBe(true);
  });
});

describe("withHtmlSnapshot — an unread cand snapshot is inconclusive in every HTML check", () => {
  it("covers the registered HTML checks", () => {
    expect(HTML_CHECKS.length).toBe(18);
    for (const name of HTML_CHECKS) expect(getCheckByName(name), name).toBeDefined();
  });

  it.each(HTML_CHECKS)("%s", async (name) => {
    const ctx = makeContext({
      prodPages: [prod()],
      candPages: [cand({ html: "", htmlSnapshotFailed: true })],
    });
    const r = await getCheckByName(name)!(ctx);
    expect(
      r.issues.some((i) => i.id.endsWith(":snapshot-missing:/roupas/camisetas-off::mobile")),
    ).toBe(true);
    const judged = r.issues.filter((i) => !i.inconclusive && i.severity !== "low");
    expect(judged).toEqual([]);
    expect(r.status).not.toBe("pass");
  });

  it("prod side unread is withheld too — no one-sided verdict on cand", async () => {
    const ctx = makeContext({
      prodPages: [makePageCapture({ url: URL, finalUrl: URL, side: "prod", html: "" })],
      candPages: [cand({ html: RICH })],
    });
    const r = await getCheckByName("picture-missing-dims")!(ctx);
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.inconclusive).toBe(true);
    expect(r.issues[0]!.summary).toMatch(/HTML não capturado em prod/);
  });
});

describe("false-positive guard — a cand page that really rendered empty is still reported", () => {
  // A real error page serializes to a non-empty document: the guard must not swallow it.
  const ERROR_PAGE =
    "<html><head><title>Erro</title></head><body><h1>Algo deu errado</h1></body></html>";

  it("html-structural-diff still files the lost links/buttons as high", async () => {
    const r = await getCheckByName("html-structural-diff")!(
      makeContext({ prodPages: [prod()], candPages: [cand({ html: ERROR_PAGE })] }),
    );
    const counts = r.issues.find((i) => i.id.startsWith("html-structural:counts:"));
    expect(counts?.severity).toBe("high");
    expect(counts?.inconclusive).toBeFalsy();
    expect(counts?.summary).toMatch(/links: 14→0/);
  });

  it("meta-seo-parity still files the lost canonical/description", async () => {
    const r = await getCheckByName("meta-seo-parity")!(
      makeContext({ prodPages: [prod()], candPages: [cand({ html: ERROR_PAGE })] }),
    );
    expect(r.issues.some((i) => !i.inconclusive && i.severity !== "low")).toBe(true);
  });
});

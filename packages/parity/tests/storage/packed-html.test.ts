import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { snapshotDom } from "../../src/diff/dom.ts";
import { extractJsonLd } from "../../src/diff/jsonld.ts";
import {
  copyPacked,
  fromDocument,
  hasDocument,
  isPacked,
  lazyField,
  packFields,
  packedField,
  withoutPacked,
} from "../../src/storage/packed-html.ts";

const big = `<html><body>é\u{1F600}${'<div class="row">texto</div>'.repeat(200_000)}</body></html>`;

describe("HTML held compressed", () => {
  it("reads back the same string, is small in memory, and keeps the capture's shape", () => {
    const cap = packFields({ url: "https://example.com/", html: big, serverHtml: "<p>s</p>" });
    // Held packed, and not only packed when asked: `packedField` compresses on the fly what is still a string.
    expect(isPacked(cap, "html")).toBe(true);
    expect(packedField(cap, "html")!.length).toBeLessThan(big.length / 10);
    expect(cap.html).toBe(big);
    expect(Object.keys(cap)).toEqual(["url", "html", "serverHtml"]);
    expect(JSON.parse(JSON.stringify(cap)).serverHtml).toBe("<p>s</p>");
  });

  it("an unread document stays unread: neither empty nor absent becomes something else", () => {
    const cap: { html: string; serverHtml?: string } = packFields({ html: "" });
    expect(cap.html).toBe("");
    expect(cap.serverHtml).toBeUndefined();
    expect(packedField(cap, "html")).toBeUndefined();
    expect("serverHtml" in cap).toBe(false);
  });

  it("an assignment replaces it, and a copy without HTML opens none", () => {
    const cap = packFields({ url: "u", html: "a" });
    cap.html = "b";
    expect(cap.html).toBe("b");
    let reads = 0;
    lazyField(cap, "html", () => {
      reads++;
      return gzipSync("c");
    });
    expect(withoutPacked(cap)).toEqual({ url: "u" });
    expect(reads).toBe(0);
    expect(cap.html + cap.html).toBe("cc");
    expect(reads).toBe(1);
  });

  // A spread opens every field and keeps them open: merging a recording into a run did that to all its pages at once.
  it("a copy with a change opens nothing, and its fields stay packed", () => {
    let reads = 0;
    const cap: Record<string, unknown> = { url: "u", boxTree: undefined };
    for (const f of ["html", "boxTree"] as const)
      lazyField(cap, f, () => {
        reads++;
        return gzipSync(f === "html" ? "h" : '{"found":true}');
      });
    const copy = copyPacked(cap, { url: "v" });
    expect(reads).toBe(0);
    expect(copy).toEqual({ url: "v", html: "h", boxTree: { found: true } });
    expect(cap.url).toBe("u");
  });

  // A run holds every capture to its end: what one costs is what decides whether 42 pages fit.
  it("many captures of a heavy page cost a fraction of their strings", () => {
    const caps = Array.from({ length: 20 }, (_, i) => packFields({ html: `${big}${i}` }));
    const held = caps.reduce((n, c) => n + packedField(c, "html")!.length, 0);
    expect(caps).toHaveLength(20);
    expect(caps.every((c) => isPacked(c, "html"))).toBe(true);
    expect(held).toBeLessThan((big.length * 2 * 20) / 20);
    expect(caps[7]!.html.endsWith("7")).toBe(true);
  });

  // The HTML guard asked `!page.html` of every page before each check: a full gunzip per page per check.
  it("says whether a document is there without opening it", () => {
    const gz = gzipSync("<html></html>");
    // Only the trailer is real: anything that gunzips this throws.
    const trailerOnly = Buffer.concat([Buffer.alloc(gz.length - 4), gz.subarray(-4)]);
    const cap: { html?: string; serverHtml?: string } = {};
    lazyField(cap, "html", () => trailerOnly);
    expect(hasDocument(cap, "html")).toBe(true);
    expect(() => cap.html).toThrow();

    // The setter packs "", so packed is not the same as present.
    const emptied = packFields({ html: "a" });
    emptied.html = "";
    expect(packedField(emptied, "html")).toBeDefined();
    expect(hasDocument(emptied, "html")).toBe(false);
    expect(hasDocument({ html: "" }, "html")).toBe(false);
    expect(hasDocument({ html: "<p>" }, "html")).toBe(true);
    expect(hasDocument(cap, "serverHtml")).toBe(false);
  });

  it("derives from a document once per capture, and again when the document changes", () => {
    let calls = 0;
    const count = (doc: string) => {
      calls++;
      return { length: doc.length };
    };
    const a = packFields({ html: `${big}a` });
    const b = packFields({ html: `${big}b` });
    const first = fromDocument(a.html, count);
    expect(fromDocument(a.html, count)).toBe(first);
    expect(calls).toBe(1);
    expect(fromDocument(b.html, count)).not.toBe(first);
    expect(calls).toBe(2);
    a.html = "<p>new</p>";
    expect(fromDocument(a.html, count)).toEqual({ length: 10 });
    expect(calls).toBe(3);
    // A plain string is not this module's: computed every time, nothing kept.
    const plain = `${big}c`;
    fromDocument(plain, count);
    fromDocument(plain, count);
    expect(calls).toBe(5);
  });

  // Shared between the checks that ask for the page, so it must be exactly what a fresh parse gives.
  it("a page's snapshot and JSON-LD are the same as parsing it fresh", () => {
    const html = `<html><head><title>T</title><meta name="robots" content="noindex"><script type="application/ld+json">{"@type":"Product","sku":"1"}</script></head><body><h1>x</h1><img src="/a.png" width="1200" height="400"></body></html>`;
    const cap = packFields({ html: html + big });
    const snap = snapshotDom(cap.html);
    expect(snapshotDom(cap.html)).toBe(snap);
    expect(snap).toEqual(snapshotDom(`${html}${big}`));
    expect(snap.meta.robots).toBe("noindex");
    expect(snap.counts.h1).toBe(1);
    const ld = extractJsonLd(cap.html);
    expect(extractJsonLd(cap.html)).toBe(ld);
    expect(ld.get("Product")).toEqual([{ "@type": "Product", sku: "1" }]);
  });
});

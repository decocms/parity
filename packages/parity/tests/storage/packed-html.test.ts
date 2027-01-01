import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { lazyHtml, packHtml, packedHtml, withoutHtml } from "../../src/storage/packed-html.ts";

const big = `<html><body>é\u{1F600}${'<div class="row">texto</div>'.repeat(200_000)}</body></html>`;

describe("HTML held compressed", () => {
  it("reads back the same string, is small in memory, and keeps the capture's shape", () => {
    const cap = packHtml({ url: "https://example.com/", html: big, serverHtml: "<p>s</p>" });
    expect(packedHtml(cap, "html")!.length).toBeLessThan(big.length / 10);
    expect(cap.html).toBe(big);
    expect(Object.keys(cap)).toEqual(["url", "html", "serverHtml"]);
    expect(JSON.parse(JSON.stringify(cap)).serverHtml).toBe("<p>s</p>");
  });

  it("an unread document stays unread: neither empty nor absent becomes something else", () => {
    const cap: { html: string; serverHtml?: string } = packHtml({ html: "" });
    expect(cap.html).toBe("");
    expect(cap.serverHtml).toBeUndefined();
    expect(packedHtml(cap, "html")).toBeUndefined();
    expect("serverHtml" in cap).toBe(false);
  });

  it("an assignment replaces it, and a copy without HTML opens none", () => {
    const cap = packHtml({ url: "u", html: "a" });
    cap.html = "b";
    expect(cap.html).toBe("b");
    let reads = 0;
    lazyHtml(cap, "html", () => {
      reads++;
      return gzipSync("c");
    });
    expect(withoutHtml(cap)).toEqual({ url: "u" });
    expect(reads).toBe(0);
    expect(cap.html + cap.html).toBe("cc");
    expect(reads).toBe(1);
  });

  // A run holds every capture to its end: what one costs is what decides whether 42 pages fit.
  it("many captures of a heavy page cost a fraction of their strings", () => {
    const caps = Array.from({ length: 20 }, (_, i) => packHtml({ html: `${big}${i}` }));
    const held = caps.reduce((n, c) => n + packedHtml(c, "html")!.length, 0);
    expect(caps).toHaveLength(20);
    expect(held).toBeLessThan((big.length * 2 * 20) / 20);
    expect(caps[7]!.html.endsWith("7")).toBe(true);
  });
});

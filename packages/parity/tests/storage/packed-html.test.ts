import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { copyPacked, isPacked, lazyField, packFields, packedField, withoutPacked } from "../../src/storage/packed-html.ts";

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
});

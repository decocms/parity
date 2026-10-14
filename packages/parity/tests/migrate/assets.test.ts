import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FetchBytesOrReason,
  aggregateIcons,
  cssUrls,
  downloadComponentImages,
  newComponentImageBudget,
  pickLargestImage,
} from "../../src/migrate/assets.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("pickLargestImage (#466)", () => {
  it("keeps the widest srcset candidate and lists the rest, src included", () => {
    expect(pickLargestImage("/s.jpg", "/a.jpg 320w, /c.jpg 1280w, /b.jpg 640w")).toEqual({
      keep: "/c.jpg",
      smaller: ["/a.jpg", "/b.jpg", "/s.jpg"],
    });
  });

  it("falls back to x descriptors, a bare candidate counting as 1x", () => {
    expect(pickLargestImage(null, "/a.jpg, /b.jpg 2x")).toEqual({
      keep: "/b.jpg",
      smaller: ["/a.jpg"],
    });
  });

  it("no srcset: src is the one to download", () => {
    expect(pickLargestImage("/s.jpg", null)).toEqual({ keep: "/s.jpg", smaller: [] });
    expect(pickLargestImage(null, null)).toEqual({ keep: null, smaller: [] });
  });
});

describe("downloadComponentImages (#466)", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => tmp.cleanup());

  const page = "https://shop.test/home";
  const ok = (body: string): FetchBytesOrReason =>
    vi.fn(async () => ({ buf: Buffer.from(body), contentType: "image/png" }));

  it("saves one file per URL across components and points both at it", async () => {
    const fetch = ok("png");
    const budget = newComponentImageBudget();
    const a = join(tmp.path, "components", "01-banner");
    const b = join(tmp.path, "components", "02-shelf");
    const first = await downloadComponentImages(
      ["/img/hero.png", "https://shop.test/img/hero.png", "data:image/png;base64,AAAA"],
      page,
      a,
      tmp.path,
      fetch,
      budget,
    );
    const second = await downloadComponentImages(
      ["https://shop.test/img/hero.png"],
      page,
      b,
      tmp.path,
      fetch,
      budget,
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    // Relative src resolved against the page; data: URI skipped (bytes already in the HTML).
    expect(first).toEqual([
      { url: "https://shop.test/img/hero.png", path: "components/01-banner/images/hero.png" },
    ]);
    expect(second).toEqual(first);
    expect(readFileSync(join(tmp.path, first[0]!.path!), "utf8")).toBe("png");
    expect(existsSync(join(b, "images"))).toBe(false);
  });

  it("smaller srcset widths are listed as skipped — not fetched, not errors", async () => {
    const fetch = ok("big");
    const out = await downloadComponentImages(
      ["/big.jpg"],
      page,
      join(tmp.path, "c"),
      tmp.path,
      fetch,
      newComponentImageBudget(),
      ["/small.jpg", "/big.jpg"],
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(out).toEqual([
      { url: "https://shop.test/big.jpg", path: "c/images/big.jpg" },
      { url: "https://shop.test/small.jpg", skipped: "smaller srcset width, not downloaded" },
    ]);
  });

  it("a failed download carries its reason and no path", async () => {
    const fetch: FetchBytesOrReason = async (url) =>
      url.endsWith("gone.png")
        ? { error: "HTTP 404" }
        : { buf: Buffer.from("x"), contentType: null };
    const out = await downloadComponentImages(
      ["https://cdn.test/gone.png", "https://cdn.test/ok.png"],
      page,
      join(tmp.path, "c"),
      tmp.path,
      fetch,
      newComponentImageBudget(),
    );
    expect(out[0]).toEqual({ url: "https://cdn.test/gone.png", error: "HTTP 404" });
    expect(out[1]!.path).toBeDefined();
    expect(readdirSync(join(tmp.path, "c", "images"))).toEqual(["ok.png"]);
  });

  it("hitting the per-run cap records each refused URL instead of dropping it", async () => {
    const fetch = ok("12345");
    const budget = newComponentImageBudget(10, 8); // 8 bytes: the 2nd file crosses it
    const urls = ["a.png", "b.png", "c.png", "d.png"].map((n) => `https://cdn.test/${n}`);
    const out = await downloadComponentImages(
      urls,
      page,
      join(tmp.path, "c"),
      tmp.path,
      fetch,
      budget,
    );

    expect(out.filter((f) => f.path)).toHaveLength(2);
    const refused = out.filter((f) => !f.path);
    expect(refused.map((f) => f.url)).toEqual(urls.slice(2));
    for (const f of refused) expect(f.error).toMatch(/per-run cap reached/);
    expect(budget.capped).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("cssUrls pulls url() targets and ignores gradients", () => {
    expect(
      cssUrls(`linear-gradient(red, blue), url("https://cdn.test/bg.jpg"), url(/x.png)`),
    ).toEqual(["https://cdn.test/bg.jpg", "/x.png"]);
    expect(cssUrls("linear-gradient(red, blue)")).toEqual([]);
  });
});

describe("aggregateIcons", () => {
  it("dedupes by kind+id and sums counts, ranked desc", () => {
    const out = aggregateIcons([
      { kind: "svg-use", id: "cart", count: 1 },
      { kind: "svg-use", id: "cart", count: 1 },
      { kind: "svg-use", id: "cart", count: 1 },
      { kind: "icon-font", id: "fa-search", count: 1 },
      { kind: "svg-use", id: "user", count: 1 },
    ]);
    expect(out[0]).toEqual({ kind: "svg-use", id: "cart", count: 3 });
    expect(out).toHaveLength(3);
  });

  it("does not merge same id across different kinds, drops empties", () => {
    const out = aggregateIcons([
      { kind: "svg-use", id: "cart", count: 1 },
      { kind: "inline-svg", id: "cart", count: 1 },
      { kind: "icon-font", id: "  ", count: 1 },
    ]);
    expect(out).toHaveLength(2);
  });
});

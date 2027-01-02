import { describe, expect, it } from "vitest";
import { bannerAspectRatio } from "../../src/checks/banner-aspect-ratio.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

function html(body: string): string {
  return `<html><body>${body}</body></html>`;
}

function banner(opts: { src: string; width?: number; height?: number; section?: string }) {
  const wAttr = opts.width !== undefined ? `width="${opts.width}"` : "";
  const hAttr = opts.height !== undefined ? `height="${opts.height}"` : "";
  const img = `<img src="${opts.src}" ${wAttr} ${hAttr}>`;
  return opts.section ? `<div data-section="${opts.section}">${img}</div>` : img;
}

describe("bannerAspectRatio", () => {
  it("passa quando prod e cand têm os mesmos banners e mesmos dims", () => {
    const b = banner({ src: "/hero.jpg", width: 1440, height: 600, section: "Images/Carousel" });
    const { prod, cand } = makePairedPages({ prodHtml: html(b), candHtml: html(b) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues).toHaveLength(0);
  });

  it("detecta atributos width/height ausentes em cand (CLS risk)", () => {
    const prodB = banner({ src: "/hero.jpg", width: 1440, height: 600, section: "Carousel" });
    const candB = banner({ src: "/hero.jpg", section: "Carousel" });
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    const issue = r.issues.find((i) => i.id.startsWith("banner-aspect:missing-dims"));
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe("medium");
    expect(issue?.summary).toMatch(/1440×600/);
  });

  it("flag HIGH quando aspect ratio mobile/desktop trocado (wide → tall)", () => {
    // Prod: 1440x600 (wide hero, ratio 2.4)
    // Cand: 600x800 (mobile asset rendered at mobile width 600 — ratio 0.75 "tall")
    const prodB = banner({ src: "/hero.jpg", width: 1440, height: 600, section: "Carousel" });
    const candB = banner({ src: "/hero.jpg", width: 600, height: 800, section: "Carousel" });
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    const issue = r.issues.find((i) => i.id.startsWith("banner-aspect:ratio"));
    expect(issue?.severity).toBe("high");
    expect(issue?.summary).toMatch(/variante mobile\/desktop/);
  });

  it("tolera variações pequenas (<15%) no aspect ratio", () => {
    const prodB = banner({ src: "/hero.jpg", width: 1440, height: 600, section: "Carousel" });
    // 1500x600 — 4% wider, same overall shape
    const candB = banner({ src: "/hero.jpg", width: 1500, height: 600, section: "Carousel" });
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    expect(r.issues.filter((i) => i.id.startsWith("banner-aspect:ratio"))).toHaveLength(0);
  });

  it("flag MEDIUM quando ratio diverge ≥15% mas as duas formas continuam wide", () => {
    // Both wide (ratio > 1.5) but ratios differ by ~25%
    const prodB = banner({ src: "/hero.jpg", width: 1600, height: 600, section: "Carousel" }); // ~2.67
    const candB = banner({ src: "/hero.jpg", width: 1600, height: 800, section: "Carousel" }); // 2.0
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    const issue = r.issues.find((i) => i.id.startsWith("banner-aspect:ratio"));
    expect(issue?.severity).toBe("medium");
  });

  it("cubic #30: shape muda mas NÃO é wide↔tall → MEDIUM (não escala pra high)", () => {
    // wide (ratio 2.0) → near-square (ratio 1.0) é mudança de bucket mas
    // não orientation-flip. Severity HIGH é reservado pra wide↔tall apenas.
    const prodB = banner({ src: "/hero.jpg", width: 1600, height: 800, section: "Carousel" }); // 2.0 wide
    const candB = banner({ src: "/hero.jpg", width: 800, height: 800, section: "Carousel" }); // 1.0 near-square
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    const issue = r.issues.find((i) => i.id.startsWith("banner-aspect:ratio"));
    expect(issue?.severity).toBe("medium");
    expect(issue?.summary).not.toMatch(/variante mobile\/desktop/);
  });

  it("flag MEDIUM quando contagem de banners é diferente", () => {
    const prodB =
      banner({ src: "/a.jpg", width: 1440, height: 600, section: "Carousel" }) +
      banner({ src: "/b.jpg", width: 1440, height: 600, section: "Carousel" });
    const candB = banner({ src: "/a.jpg", width: 1440, height: 600, section: "Carousel" });
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    const issue = r.issues.find((i) => i.id.startsWith("banner-aspect:count"));
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe("medium");
  });

  it("ignora imagens pequenas (product thumbs, shelf cards)", () => {
    // 300x300 thumbs — well below BANNER_WIDTH_THRESHOLD (600) and no banner section
    const prodB = `<img src="/p.jpg" width="300" height="300">`;
    const candB = `<img src="/p.jpg" width="300" height="450">`; // different ratio
    const { prod, cand } = makePairedPages({ prodHtml: html(prodB), candHtml: html(candB) });
    const r = bannerAspectRatio(
      makeContext({ prodPages: [prod], candPages: [cand], outDir: "/tmp" }),
    );
    expect(r.issues).toHaveLength(0);
    expect(r.status).toBe("pass");
  });
});

import { bannerKey, pairBanners } from "../../src/checks/banner-aspect-ratio.ts";
describe("pairBanners: same image, not same position", () => {
  const img = (src: string, w: number, h: number) => ({
    src,
    width: w,
    height: h,
    aspectRatio: w / h,
    sectionName: null,
  });
  it("an extra tile earlier on cand does not shift the banner onto it (false-positive fixture)", () => {
    const prod = [img("https://cdn/a/hero.jpg", 1920, 440), img("https://cdn/a/conserto.jpg", 1920, 440)];
    const cand = [
      img("/_next/image?url=%2Fimg%2Ftile.png&w=256", 185, 324),
      img("/_next/image?url=https%3A%2F%2Fcdn%2Fa%2Fhero.webp&w=1920", 1920, 440),
      img("/_next/image?url=https%3A%2F%2Fcdn%2Fa%2Fconserto.jpg&w=1920", 1920, 440),
    ];
    const pairs = pairBanners(prod, cand);
    expect(pairs).toHaveLength(2);
    expect(pairs.every((p) => p.prod.aspectRatio === p.cand.aspectRatio)).toBe(true);
  });
  it("unnamed leftovers still pair by position when they line up, so a real swap is caught", () => {
    const pairs = pairBanners([img("/x?id=1", 1920, 440)], [img("/y?id=2", 400, 800)]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.cand.height).toBe(800);
  });
  it("bannerKey sees through optimizers and format changes", () => {
    expect(bannerKey("/_next/image?url=https%3A%2F%2Fcdn%2FHero.JPG&w=1")).toBe("hero");
    expect(bannerKey("https://cdn/x/hero.webp?v=2")).toBe("hero");
  });
});

describe("banner census of 0 on a side with large images", () => {
  const banners = (n: number) =>
    Array.from({ length: n }, (_, i) => banner({ src: `/b${i}.jpg`, width: 1920, height: 600 })).join("");
  const run = (
    prodHtml: string,
    candHtml: string,
    boxes: { prod?: [number, number][]; cand?: [number, number][] } = {},
    pageWidth = 1440,
    truncated = false,
  ) => {
    const { prod, cand } = makePairedPages({
      prodHtml: html(prodHtml),
      candHtml: html(candHtml),
      prodOver: { screenshotPath: "/p.png" },
      candOver: { screenshotPath: "/c.png" },
    });
    const node = (tag: string, width: number, height: number) => ({
      key: tag, tag, depth: 0, label: null, text: null, styles: {}, rect: { x: 0, y: 0, width, height },
    });
    const visualProbes: NonNullable<Parameters<typeof bannerAspectRatio>[0]["visualProbes"]> = new Map();
    for (const s of ["prod", "cand"] as const) {
      if (!boxes[s]) continue;
      const nodes = [node("body", pageWidth, 5000), ...boxes[s].map(([w, h]) => node("img", w, h))];
      visualProbes.set(s === "prod" ? "/p.png" : "/c.png", {
        side: {} as never,
        repeatScreenshot: null,
        boxTree: { found: true, truncated, nodes },
      });
    }
    return bannerAspectRatio(makeContext({ prodPages: [prod], candPages: [cand], visualProbes }));
  };
  const unjudged = (r: ReturnType<typeof run>) => {
    expect(r.issues.map((i) => i.id.split(":")[1])).toEqual(["count-unjudged"]);
    expect(r.issues[0]).toMatchObject({ severity: "low", inconclusive: true });
    expect(r).toMatchObject({ status: "warn", compared: 0, passed: 0, inconclusive: 1 });
  };
  const counted = (r: ReturnType<typeof run>) => {
    expect(r.issues.map((i) => i.id.split(":")[1])).toEqual(["count"]);
    expect(r.issues[0]?.severity).toBe("medium");
    expect(r.issues[0]?.inconclusive).toBeUndefined();
  };
  const plain = '<img src="/hero.jpg">';

  it("FALSE POSITIVE: prod rendered a 1440px image it declares no width for → inconclusive", () =>
    unjudged(run(plain, banners(21), { prod: [[1440, 480]] })));
  it("FALSE POSITIVE: on a phone the full width of the page is large", () =>
    unjudged(run(plain, banners(3), { prod: [[390, 200]] }, 390)));
  it.each([
    ["srcset", '<img src="/h.jpg" srcset="/h-400.jpg 400w, /h-1920.jpg 1920w">'],
    ["a width param", '<img src="https://cdn.example.com/h.jpg?width=1920&aspect=true">'],
    ["a VTEX size", '<img src="https://cdn.example.com/arquivos/ids/155400-1920-600/h.jpg">'],
  ])("FALSE POSITIVE: no visual pass, but the image asks for a banner's width by %s", (_n, img) =>
    unjudged(run(img, banners(21))));

  it("FALSE POSITIVE: a tree cut short still shows the large images it got to", () =>
    unjudged(run(plain, banners(7), { prod: [[738, 492]] }, 1440, true)));
  it("a tree cut short with no large image proves nothing: counted as today", () =>
    counted(run(plain, banners(7), { prod: [[200, 200]] }, 1440, true)));

  it("prod whose images are all small really has no banner: counted", () =>
    counted(run(plain, banners(21), { prod: [[200, 200], [1440, 2]] })));
  it("unknown is not evidence: an image that says nothing of its width is counted as today", () =>
    counted(run(plain, banners(21))));
  it("cand lost the banners: counted, also when fewer large images are left than prod had banners", () => {
    counted(run(banners(5), plain, { cand: [[200, 200]] }));
    counted(run(banners(5), plain, { cand: [[1440, 480]] }));
  });
});

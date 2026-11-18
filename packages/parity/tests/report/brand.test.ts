import { describe, expect, it } from "vitest";
import {
  type Brand,
  brandCss,
  brandFromCapture,
  contrast,
  ensureContrast,
  fillFromLive,
  finalizeBrand,
  nameFromDomain,
  nameFromTitles,
  parseFontFaces,
  resolveBrand,
  toHex,
} from "../../src/report/brand.ts";
import { renderDeckHtml } from "../../src/report/deck-html.ts";
import type { DeckModel } from "../../src/report/deck-model.ts";

// Synthetic brand: "Acme" does not exist. Nothing here is derived from a client.
const HOME = `<html><head>
<meta property="og:image" content="/img/og.png"/>
<link rel="stylesheet" href="/s.css"/>
<style>:root{--brand-primary:#c2185b;--accent:#ffd54f}</style></head>
<body><header><img src="/img/acme-logo.svg"/></header></body></html>`;
const SHEET = `@font-face{font-family:"Acme Sans";src:url(/f/acme.woff) format("woff"),url(/f/acme.woff2) format("woff2")}`;
const fetchText = async (u: string) => (u.endsWith("/s.css") ? SHEET : HOME);

const cap = (over = {}) =>
  ({
    theme: {
      colors: {
        primary: "rgb(194, 24, 91)",
        secondary: null,
        background: "rgb(255, 255, 255)",
        text: "rgb(34, 34, 34)",
      },
      typography: { fontFamilies: ['"Acme Sans", Arial, sans-serif'] },
    },
    assets: { logoSource: null, ogImage: null },
    ...over,
  }) as unknown as Parameters<typeof brandFromCapture>[0] & object;

const model = {
  prodUrl: "https://prod.example/",
  candUrl: "https://cand.example/",
  timestamp: "2026-01-01T00:00:00Z",
  runId: "r",
  score: 90,
  status: "pass",
  caveats: [],
  headline: [],
  modules: [],
  findings: [],
  findingsOmitted: 0,
  visual: null,
  blocks: null,
} as DeckModel;

describe("brand resolver", () => {
  it("takes colours/font from the plan and fills logo + font src live", async () => {
    const b = await resolveBrand({
      capture: cap(),
      prodUrl: "https://prod.example/",
      fetchText,
      styles: async () => ({}),
    });
    expect(b.colors.primary).toBe("#c2185b");
    expect(b.fonts.body).toEqual({
      family: "Acme Sans",
      src: ["https://prod.example/f/acme.woff2", "https://prod.example/f/acme.woff"],
    });
    expect(b.logo).toBe("https://prod.example/img/acme-logo.svg");
    expect(b.provenance["colors.primary"]).toBe("capture.theme");
    expect(b.provenance.logo).toBe("live:header img");
  });

  it("falls back to og:image when the header has no logo", async () => {
    const b = await fillFromLive(
      { colors: {}, fonts: {}, provenance: {}, flags: [] },
      "https://prod.example/",
      async () => HOME.replace(/<header>.*<\/header>/, ""),
    );
    expect(b.logo).toBe("https://prod.example/img/og.png");
    expect(b.colors.primary).toBe("#c2185b");
  });

  it("darkens a primary that fails AA and says so", () => {
    const b = finalizeBrand({
      colors: { primary: "#ffd54f", background: "#ffffff" },
      fonts: {},
      provenance: {},
      flags: [],
    });
    expect(contrast(b.colors.primary!, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(b.flags.join()).toMatch(/AA/);
    expect(ensureContrast("#000000", "#ffffff")).toBe("#000000");
  });

  it("keeps a light surface for a dark brand background, flagged", () => {
    const b = finalizeBrand({
      colors: { background: "#101010" },
      fonts: {},
      provenance: {},
      flags: [],
    });
    expect(b.colors.background).toBe("#ffffff");
    expect(b.flags.join()).toMatch(/dark/);
  });

  it("a font with no source gets the fallback stack and a flag", async () => {
    const b = await resolveBrand({
      capture: cap(),
      prodUrl: "https://prod.example/",
      styles: async () => ({}),
      fetchText: async () => {
        throw new Error("blocked");
      },
    });
    expect(b.flags.join(" ")).toMatch(/no source URL/);
    const css = brandCss(b);
    expect(css).not.toContain("@font-face");
    expect(css).toContain('"Acme Sans",-apple-system');
  });

  it("owner file wins over the capture", async () => {
    const dir = (await import("node:fs")).mkdtempSync("/tmp/brand-");
    const f = `${dir}/b.json`;
    (await import("node:fs")).writeFileSync(
      f,
      JSON.stringify({ colors: { primary: "#004488" }, logo: "https://x.example/l.png" }),
    );
    const b = await resolveBrand({
      capture: cap(),
      prodUrl: "https://prod.example/",
      file: f,
      live: false,
    });
    expect(b.colors.primary).toBe("#004488");
    expect(b.logo).toBe("https://x.example/l.png");
    expect(b.provenance["colors.primary"]).toBe("owner");
  });

  it("derives colours, fonts and an inline-svg logo from rendered styles when there is no capture", async () => {
    const b = await resolveBrand({
      capture: null,
      prodUrl: "https://prod.example/",
      fetchText: async () => "<html></html>",
      styles: async () => ({
        theme: cap().theme,
        headingFamily: '"Acme Serif", serif',
        bodyFamily: "Acme Sans, sans-serif",
        logo: "data:image/svg+xml;utf8,%3Csvg%2F%3E",
      }),
    });
    expect(b.colors.primary).toBe("#c2185b");
    expect(b.fonts.heading?.family).toBe("Acme Serif");
    expect(b.provenance["fonts.body"]).toBe("live:computed body");
    expect(b.logo).toMatch(/^data:image\/svg/);
  });

  it("converts oklch() and falls back to ink for a monochrome brand", () => {
    expect(toHex("oklch(1 0 0)")).toBe("#ffffff");
    expect(toHex("oklch(0.31 0 0)")).toMatch(/^#(3[0-9a-f]){3}$/);
    const b = finalizeBrand({ colors: { text: "#333333" }, fonts: {}, provenance: {}, flags: [] });
    expect(b.colors.primary).toBe("#333333");
  });

  it("drops an accent that is invisible on the surface", () => {
    const b = finalizeBrand({
      colors: { accent: "#fefefe" },
      fonts: {},
      provenance: {},
      flags: [],
    });
    expect(b.colors.accent).toBeUndefined();
    expect(b.flags.join()).toMatch(/invisible/);
  });

  it("parseFontFaces ignores non-web-font sources", () => {
    expect(
      parseFontFaces("@font-face{font-family:A;src:url(a.eot)}", "https://p.example/").get("A"),
    ).toBeUndefined();
  });

  it("brandFromCapture with no plan yields nothing, not a guess", () => {
    expect(brandFromCapture(null).colors).toEqual({});
  });
});

describe("deck wears the brand", () => {
  const brand: Brand = {
    colors: { primary: "#c2185b", accent: "#ffd54f", background: "#ffffff", text: "#222222" },
    fonts: { body: { family: "Acme Sans", src: ["https://prod.example/f/acme.woff2"] } },
    logo: "https://prod.example/img/acme-logo.svg",
    provenance: {},
    flags: [],
  };
  it("emits variables, font-face, logo and the neutral footer mark", () => {
    const html = renderDeckHtml(model, "en", brand);
    expect(html).toContain("--forest:#c2185b");
    expect(html).toContain('@font-face{font-family:"Acme Sans"');
    expect(html).toContain("acme-logo.svg");
    expect(html).toContain("powered by deco");
    expect(html).toContain("h1,h2,h3,.num");
  });
  it("without a brand the output is the neutral kit", () => {
    expect(renderDeckHtml(model, "en")).not.toContain("powered by");
  });
});

describe("brand name", () => {
  const page = (head: string, body = "") => `<html><head>${head}</head><body>${body}</body></html>`;
  const prod = "https://www.acme-shop.example/";
  const live =
    (home: string, other = page("<title>Other</title>")) =>
    async (u: string) =>
      u === prod ? home : other;
  const resolve = (home: string, extra: object = {}, other?: string) =>
    resolveBrand({
      capture: null,
      prodUrl: prod,
      fetchText: live(home, other),
      styles: async () => ({}),
      ...extra,
    });

  it("owner file wins over every other source", async () => {
    const fs = await import("node:fs");
    const f = `${fs.mkdtempSync("/tmp/brand-")}/b.json`;
    fs.writeFileSync(f, JSON.stringify({ name: "Owner Co" }));
    const b = await resolve(page('<meta property="og:site_name" content="Og"/>'), {
      file: f,
      nameHints: { intake: "Intake" },
    });
    expect([b.name, b.provenance.name]).toEqual(["Owner Co", "owner"]);
  });

  it("intake beats migration beats the live page", async () => {
    const home = page('<meta property="og:site_name" content="Og"/>');
    expect((await resolve(home, { nameHints: { intake: "Intake", migration: "Mig" } })).name).toBe(
      "Intake",
    );
    const m = await resolve(home, { nameHints: { migration: "Mig" } });
    expect([m.name, m.provenance.name]).toEqual(["Mig", "migration.json"]);
  });

  it("reads JSON-LD (also in @graph) before og:site_name", async () => {
    const ld =
      '<script type="application/ld+json">{"@graph":[{"@type":"Thing","name":"No"},{"@type":"WebSite","name":"Acme Shop"}]}</script>';
    const b = await resolve(page(`${ld}<meta property="og:site_name" content="Og"/>`));
    expect([b.name, b.provenance.name]).toEqual(["Acme Shop", "live:json-ld name"]);
  });

  it("reads og:site_name before the title", async () => {
    const b = await resolve(
      page('<title>Home | Zed</title><meta property="og:site_name" content="Acme"/>'),
    );
    expect([b.name, b.provenance.name]).toEqual(["Acme", "live:og:site_name"]);
  });

  it("title: the segment repeated across pages is the brand, not the page", async () => {
    const b = await resolve(
      page("<title>Big sale on shoes | Acme</title>", '<a href="/p/boots">x</a>'),
      {},
      page("<title>Boots – Acme</title>"),
    );
    expect([b.name, b.provenance.name]).toEqual(["Acme", "live:<title>"]);
  });

  it("title with nothing to compare: the shortest segment, not the tagline", () => {
    expect(nameFromTitles(["Acme - The best shoes in town for everyone"])).toBe("Acme");
    expect(nameFromTitles([])).toBeNull();
  });

  it("falls back to the capitalised registrable domain label", async () => {
    const b = await resolve(page(""));
    expect([b.name, b.provenance.name]).toEqual(["Acme-shop", "domain"]);
    expect(nameFromDomain("https://www.technos.com.br/")).toBe("Technos");
    expect(nameFromDomain("https://shop.example.co.uk/")).toBe("Example");
    expect(nameFromDomain("https://acme.com/")).toBe("Acme");
  });

  it("a cached domain guess does not freeze out a real source", async () => {
    const fs = await import("node:fs");
    const f = `${fs.mkdtempSync("/tmp/brand-")}/b.json`;
    fs.writeFileSync(f, JSON.stringify({ name: "Acme-shop", provenance: { name: "domain" } }));
    const b = await resolve(page('<meta property="og:site_name" content="Acme"/>'), { file: f });
    expect(b.name).toBe("Acme");
  });
});

describe("brand logo lookup", () => {
  const find = async (body: string, head = "") =>
    (
      await fillFromLive(
        { colors: {}, fonts: {}, provenance: {}, flags: [] },
        "https://p.example/",
        async () => `<html><head>${head}</head><body>${body}</body></html>`,
      )
    ).logo;
  const og = '<meta property="og:image" content="/og.png"/>';

  it("prefers the alt=logo image over a home link image and og:image", async () => {
    expect(
      await find(
        '<header><a href="/"><img src="/home.png"/></a><img alt="Acme Logo" src="/alt.png"/></header>',
        og,
      ),
    ).toBe("https://p.example/alt.png");
  });
  it("uses the image inside the home link", async () => {
    expect(
      await find(
        '<header><img src="/banner.png"/><a href="/"><img src="/home.png"/></a></header>',
        og,
      ),
    ).toBe("https://p.example/home.png");
  });
  it("uses an image inside a logo-classed wrapper", async () => {
    expect(
      await find('<header><div class="site-logo"><img src="/w.png"/></div></header>', og),
    ).toBe("https://p.example/w.png");
  });
  it("og:image only when the header has no logo", async () => {
    expect(await find("<header><nav>x</nav></header>", og)).toBe("https://p.example/og.png");
  });
});

describe("deck title", () => {
  const b: Brand = { colors: {}, fonts: {}, name: "Acme", provenance: {}, flags: [] };
  it("titles the cover with the brand name and keeps the hosts as a subtitle", () => {
    const html = renderDeckHtml(model, "en", b);
    expect(html).toContain('<h1 class="cover-h1">Acme</h1>');
    expect(html).toContain("Migration report</span> — Acme");
    expect(html).toContain('<p class="cover-hosts"><span class="dim">prod.example</span>');
  });
  it("without a name the host title stays", () => {
    expect(renderDeckHtml(model, "en", { ...b, name: undefined })).not.toContain(
      '<p class="cover-hosts"',
    );
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseRobots } from "../../src/diff/robots.ts";
import { siteProfileWithEvidence } from "../../src/learned/platform.ts";

const fetchText = vi.fn<(page: unknown, url: string) => Promise<string | null>>();
vi.mock("../../src/migrate/browser-fetch.ts", () => ({
  browserFetchText: (page: unknown, url: string) => fetchText(page, url),
}));

const {
  decidePageKind,
  discoverRoutesFromLinks,
  extractSameOriginLinks,
  groupTemplates,
  isDisallowedByRobots,
  templateOf,
} = await import("../../src/migrate/routes.ts");

const HOME = "https://site.test/";

function nav(paths: string[]): string {
  return `<header><nav>${paths.map((p) => `<a href="${p}">x</a>`).join("")}</nav></header>`;
}

beforeEach(() => fetchText.mockReset().mockResolvedValue(null));

describe("extractSameOriginLinks", () => {
  const html = `
    <main><a href="/blog/post-a">in content</a><a href="https://other.test/x">offsite</a></main>
    <footer><a href="/privacidade">priv</a></footer>
    <header><nav><a href="/sobre?utm=1#top">about</a><a href="https://www.site.test/contato/">contact (www)</a>
      <a href="mailto:a@b.c">m</a><a href="tel:1">t</a><a href="#x">h</a><a href="/files/guide.pdf">pdf</a><a href="/">home</a><a href="/sobre">dup</a></nav></header>`;
  const links = extractSameOriginLinks(html, HOME);

  it("orders nav, then footer, then content; first sighting wins", () => {
    expect(links.map((l) => [l.path, l.zone])).toEqual([
      ["/sobre", "nav"],
      ["/contato", "nav"],
      ["/privacidade", "footer"],
      ["/blog/post-a", "content"],
    ]);
  });
  it("treats www and the bare host as one site, drops other origins, mail/tel/hash/assets/home, query and fragment", () => {
    expect(links.map((l) => l.path)).not.toContain("/files/guide.pdf");
    expect(links.map((l) => l.path)).not.toContain("/");
    expect(links.some((l) => l.path.includes("other"))).toBe(false);
    expect(links.find((l) => l.path === "/sobre")).toBeDefined();
  });
});

describe("isDisallowedByRobots", () => {
  const robots = parseRobots(
    [
      "User-agent: *",
      "Disallow: /busca",
      "Disallow: /account/",
      "Disallow: /*?utm_source=",
      "Disallow: /private$",
      "Allow: /busca/livre",
      "Disallow:",
    ].join("\n"),
  );
  it("applies prefix, wildcard and $ rules, and Allow wins when it is the longer match", () => {
    expect(isDisallowedByRobots("/busca", robots)).toBe(true);
    expect(isDisallowedByRobots("/buscar/x", robots)).toBe(true);
    expect(isDisallowedByRobots("/account/orders", robots)).toBe(true);
    expect(isDisallowedByRobots("/private", robots)).toBe(true);
    expect(isDisallowedByRobots("/private/ok", robots)).toBe(false);
    expect(isDisallowedByRobots("/busca/livre", robots)).toBe(false);
    expect(isDisallowedByRobots("/sobre", robots)).toBe(false);
  });
  it("an absent robots.txt forbids nothing", () => {
    expect(isDisallowedByRobots("/anything", null)).toBe(false);
  });
});

describe("templates", () => {
  it("groups a section's pages under one template; one-segment pages stand alone", () => {
    expect(templateOf("/blog/a")).toBe("/blog/*");
    expect(templateOf("/blog/a/b")).toBe("/blog/*");
    expect(templateOf("/sobre")).toBe("/sobre");
    const t = groupTemplates(
      ["/blog/a", "/blog/b", "/blog/c", "/blog/d", "/sobre"].map((path) => ({
        path,
        zone: "content" as const,
      })),
    );
    expect(t).toEqual([
      {
        template: "/blog/*",
        count: 4,
        examples: ["/blog/a", "/blog/b", "/blog/c"],
        zone: "content",
      },
      { template: "/sobre", count: 1, examples: ["/sobre"], zone: "content" },
    ]);
  });
});

describe("discoverRoutesFromLinks — no sitemap", () => {
  it("finds the routes in the nav, one representative per template, records the levels read", async () => {
    // Home links to three one-off pages and a blog section; the blog index links deeper.
    const home = nav(["/sobre", "/contato", "/blog", "/blog/first"]);
    fetchText.mockImplementation(async (_page, url) =>
      (url ?? "").endsWith("/blog")
        ? `<main><a href="/blog/second">s</a><a href="/blog/third">t</a></main>`
        : null,
    );
    const r = await discoverRoutesFromLinks({} as never, HOME, home, null);
    expect(r.representatives.map((x) => [x.path, x.template])).toEqual([
      ["/sobre", "/sobre"],
      ["/contato", "/contato"],
      ["/blog", "/blog"],
      ["/blog/first", "/blog/*"],
    ]);
    expect(r.discovery).toMatchObject({ depth: 2, discovered: 6, fetchedPages: 4 });
    expect(fetchText.mock.calls.map((c) => c[1])).toEqual([
      "https://site.test/sobre",
      "https://site.test/contato",
      "https://site.test/blog",
      "https://site.test/blog/first",
    ]);
    expect(r.discovery.templates.find((t) => t.template === "/blog/*")).toMatchObject({
      count: 3,
      examples: ["/blog/first", "/blog/second", "/blog/third"],
    });
  });

  it("hard-caps captured pages and records exactly what it cut; no second level when already over the cap", async () => {
    const home = nav(Array.from({ length: 30 }, (_, i) => `/page-${i}`));
    const r = await discoverRoutesFromLinks({} as never, HOME, home, null, {
      maxPages: 12,
      maxFetches: 8,
      maxDepth: 2,
    });
    expect(r.representatives).toHaveLength(12);
    expect(r.discovery.cap).toEqual({ limit: 12, templatesDropped: 18 });
    expect(r.discovery.depth).toBe(1);
    expect(fetchText).not.toHaveBeenCalled();
    // nav order is kept: the cut falls on the tail
    expect(r.representatives[0]!.path).toBe("/page-0");
    expect(r.representatives[11]!.path).toBe("/page-11");
  });

  it("caps second-level fetches", async () => {
    const home = nav(["/a", "/b", "/c", "/d", "/e"]);
    await discoverRoutesFromLinks({} as never, HOME, home, null, {
      maxPages: 12,
      maxFetches: 2,
      maxDepth: 2,
    });
    expect(fetchText).toHaveBeenCalledTimes(2);
  });

  it("skips what robots.txt disallows and counts it", async () => {
    const robots = parseRobots("User-agent: *\nDisallow: /account\nDisallow: /busca");
    const r = await discoverRoutesFromLinks(
      {} as never,
      HOME,
      nav(["/sobre", "/account", "/busca"]),
      robots,
      {
        maxPages: 12,
        maxFetches: 0,
        maxDepth: 1,
      },
    );
    expect(r.representatives.map((x) => x.path)).toEqual(["/sobre"]);
    expect(r.discovery.robotsDisallowed).toBe(2);
  });

  it("a page with no internal links yields nothing, and says so (zero discovered), rather than inventing pages", async () => {
    const r = await discoverRoutesFromLinks({} as never, HOME, "<main>no links</main>", null);
    expect(r.representatives).toEqual([]);
    expect(r.discovery.discovered).toBe(0);
  });
});

describe("decidePageKind", () => {
  it("content profile: a blog listing and an about page are NOT a plp, and the decision says why", () => {
    for (const path of ["/blog", "/sobre", "/lookbook", "/vestidos"]) {
      const d = decidePageKind(path, "content", "no commerce signal");
      expect(d.kind).toBe("other");
    }
    expect(decidePageKind("/lookbook", "content", "no commerce signal").evidence).toMatch(
      /reads as plp.*profile is content.*no commerce signal/,
    );
    // a slug ending in digits reads as a pdp by shape; same rule
    expect(decidePageKind("/post-12345", "content", "x").kind).toBe("other");
  });

  it("FALSE POSITIVE: a commerce site's category and product pages keep their storefront kinds", () => {
    expect(decidePageKind("/vestidos", "commerce", "commerce backend: vtex")).toMatchObject({
      kind: "plp",
    });
    expect(decidePageKind("/collections/summer", "commerce", "x").kind).toBe("plp");
    expect(decidePageKind("/produto-azul/p", "commerce", "x").kind).toBe("pdp");
    expect(decidePageKind("/vestidos", "commerce", "commerce backend: vtex").evidence).toMatch(
      /commerce backend: vtex/,
    );
  });

  it("kinds that are not storefront ones are untouched by the profile", () => {
    expect(decidePageKind("/", "content", "x").kind).toBe("home");
    expect(decidePageKind("/busca", "content", "x").kind).toBe("search");
    expect(decidePageKind("/account", "content", "x").kind).toBe("auth");
  });
});

describe("siteProfileWithEvidence", () => {
  it("a htmx/deco page with no commerce backend is content; a vtex asset host makes it commerce", () => {
    const content = siteProfileWithEvidence({
      url: "https://blog.example/",
      html: `<html><body hx-boost="true"><script src="/live/invoke"></script><p>hi</p></body></html>`,
    });
    expect(content.profile).toBe("content");
    expect(content.evidence).toMatch(/no commerce/);
    const commerce = siteProfileWithEvidence({
      url: "https://shop.example/",
      html: `<html><body><img src="https://store.vtexassets.com/arquivos/x.png"></body></html>`,
    });
    expect(commerce.profile).toBe("commerce");
    expect(commerce.evidence).toMatch(/vtex/);
  });
});

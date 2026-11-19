// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  type RawCandidate,
  applyManifestRoles,
  collectCandidatesInPage,
  dedupeByContainment,
  disambiguateLiveRoles,
  roleFromManifestKey,
  sanitizeDetectedComponents,
} from "../../src/extract/detect-components.ts";
import { DEFERRED_TRIGGER_SRC } from "../../src/migrate/deferred.ts";

/**
 * The collector runs in the page; happy-dom has no layout, so every box is
 * 0x0 and these tests look at WHAT is collected (roles, markers, wrappers),
 * not at geometry. Geometry-dependent behaviour is covered with synthetic
 * boxes through `dedupeByContainment` below.
 */
function collect(html: string): RawCandidate[] {
  document.body.innerHTML = html;
  return applyManifestRoles(collectCandidatesInPage(DEFERRED_TRIGGER_SRC));
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("roleFromManifestKey", () => {
  it.each([
    ["site/sections/TextImageSection.tsx", "text-image-section"],
    ["site/sections/CarouselVideo.tsx", "carousel-video"],
    ["site/sections/BlogFeed.tsx", "blog-feed"],
    ["site/sections/MapsInfo/Maps.tsx", "maps"],
    ["site/sections/Hero/index.tsx", "hero"],
    ["site/sections/Header.tsx", "header"],
    ["Plain", "plain"],
  ])("%s -> %s", (key, role) => {
    expect(roleFromManifestKey(key)).toBe(role);
  });
});

describe("collectCandidatesInPage — generated ids are not anchors (#530)", () => {
  it.each([["P0-0219214"], ["P0-12"], [":r1:"], ["radix-:r4:"]])(
    "a carousel with the per-render id %s is anchored on its stable path, same on every capture",
    (id) => {
      const html = (i: string) => `<main><div id="${i}" class="carousel"><ul><li>a</li></ul></div></main>`;
      const a = collect(html(id)).map((x) => x.selector);
      const b = collect(html(id.replace(/\d+/g, "999"))).map((x) => x.selector);
      expect(a).toHaveLength(1);
      expect(a[0]).not.toContain(id);
      expect(a).toEqual(b);
    },
  );

  it("a real, human-authored id is still the anchor", () => {
    const c = collect(`<main><div id="specialties" class="carousel"></div></main>`);
    expect(c.map((x) => x.selector)).toEqual(["#specialties"]);
  });
});

describe("collectCandidatesInPage — section roots the page declares", () => {
  it("names a section from its manifest key and says so; the type is recorded as the live type", () => {
    const c = collect(
      `<main><section id="a" data-manifest-key="site/sections/TextImageSection.tsx"><p>about us</p></section></main>`,
    );
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({
      role: "text-image-section",
      liveType: "site/sections/TextImageSection.tsx",
      liveTypeAttr: "data-manifest-key",
      nameFrom: "manifest",
      selector: "#a",
    });
  });

  it("a wrapper holding only the section is NOT a second component; it is recorded on the section", () => {
    const c = collect(
      `<main><section id="w" data-parity-deferred="fetched" data-manifest-key="website/sections/Rendering/Lazy.tsx"><section id="s" data-manifest-key="site/sections/CarouselVideo.tsx"><ul><li>a</li></ul></section></section></main>`,
    );
    expect(c.map((x) => x.role)).toEqual(["carousel-video"]);
    expect(c[0]).toMatchObject({ selector: "#s", wrapperSelector: "#w", deferred: "fetched" });
  });

  it("a wrapper in a wrapper still resolves to one component, outermost wrapper recorded", () => {
    const c = collect(
      `<main><div id="w1" data-manifest-key="x/Lazy.tsx"><div id="w2" data-manifest-key="x/Lazy.tsx"><div id="s" data-manifest-key="site/sections/Cards.tsx"></div></div></div></main>`,
    );
    expect(c.map((x) => x.selector)).toEqual(["#s"]);
    expect(c[0]!.wrapperSelector).toBe("#w1");
  });

  it("wrapper detection ignores script/style siblings, but a real sibling makes the container content", () => {
    const withScript = collect(
      `<main><section id="w" data-manifest-key="x/Lazy.tsx"><script>1</script><section id="s" data-manifest-key="site/sections/A.tsx"></section></section></main>`,
    );
    expect(withScript.map((x) => x.selector)).toEqual(["#s"]);

    const withSibling = collect(
      `<main><section id="w" data-manifest-key="site/sections/Panel.tsx"><h2>Title</h2><section id="s" data-manifest-key="site/sections/A.tsx"></section></section></main>`,
    );
    expect(withSibling.map((x) => x.selector).sort()).toEqual(["#s", "#w"]);
  });

  it("an UNRESOLVED shell (wrapper still holding a pending placeholder) is not inventoried", () => {
    const c = collect(
      `<main><section id="w" data-manifest-key="website/sections/Rendering/Lazy.tsx"><div hx-get="/deco/render?x=1" hx-trigger="intersect once"><div class="spinner"></div></div></section></main>`,
    );
    expect(c).toEqual([]);
  });

  it("FALSE POSITIVE: a section whose only child loads on click is a real component", () => {
    const c = collect(
      `<main><section id="s" data-manifest-key="site/sections/CartTeaser.tsx"><button hx-get="/cart" hx-trigger="click">Open</button></section></main>`,
    );
    expect(c.map((x) => x.role)).toEqual(["cart-teaser"]);
    expect(c[0]!.deferred).toBeUndefined();
  });

  it("marks what sits inside a declared section by DOM ancestry, wrapper or not", () => {
    const c = collect(
      `<main><div id="w" data-manifest-key="x/Lazy.tsx"><section id="s" data-manifest-key="site/sections/Header.tsx"><nav id="n">x</nav></section></div></main>`,
    );
    expect(c.find((x) => x.selector === "#n")!.within).toBe("#s");
    expect(c.find((x) => x.selector === "#s")!.within).toBeUndefined();
  });

  it("a semantic element that ALSO carries a manifest key takes the page's name", () => {
    const c = collect(
      `<header id="h" data-manifest-key="site/sections/Header.tsx"><nav>x</nav></header>`,
    );
    const header = c.find((x) => x.selector === "#h")!;
    expect(header).toMatchObject({
      role: "header",
      nameFrom: "manifest",
      liveType: "site/sections/Header.tsx",
    });
    expect(header.priority).toBe(100);
  });

  it("data-section keeps the name it has always had, now marked as the page's own", () => {
    const c = collect(`<main><div id="d" data-section="Hero/HeroBannerV2.tsx"></div></main>`);
    expect(c[0]).toMatchObject({
      role: "section-hero-herobannerv2-tsx",
      nameFrom: "manifest",
      liveType: "Hero/HeroBannerV2.tsx",
      liveTypeAttr: "data-section",
    });
  });

  it("FALSE POSITIVE: a page with no markers and no deferral is detected as before, names marked heuristic", () => {
    const c = collect(
      `<header><nav>menu</nav></header><main><div class="hero-carousel-wrap"><div class="carousel-track"></div></div></main><footer>f</footer>`,
    );
    expect(c.map((x) => x.role).sort()).toEqual(
      ["carousel", "carousel", "footer", "header", "nav"].sort(),
    );
    for (const x of c) {
      expect(x.nameFrom).toBe("heuristic");
      expect(x.liveType).toBeUndefined();
      expect(x.deferred).toBeUndefined();
      expect(x.wrapperSelector).toBeUndefined();
    }
  });
});

function box(role: string, y: number, h: number, extra: Partial<RawCandidate> = {}): RawCandidate {
  return {
    role,
    selector: `.${role}-${y}`,
    rect: { x: 0, y, width: 400, height: h },
    priority: 30,
    ...extra,
  };
}

describe("dedupeByContainment — structure inside a declared section", () => {
  it("folds the list and its slides INTO the section as children instead of making siblings", () => {
    const section = box("carousel-video", 0, 600, {
      priority: 100,
      liveType: "site/sections/CarouselVideo.tsx",
      liveTypeAttr: "data-manifest-key",
      nameFrom: "manifest",
    });
    const list = box("carousel", 40, 500, { priority: 40 });
    const slide1 = box("carousel", 40, 480, { priority: 40, selector: ".slide-1" });
    const slide2 = box("carousel", 60, 440, { priority: 40, selector: ".slide-2" });
    const out = dedupeByContainment([section, list, slide1, slide2]);
    expect(out.map((c) => c.role)).toEqual(["carousel-video"]);
    expect(out[0]!.children!.map((c) => c.selector)).toEqual([
      ".carousel-40",
      ".slide-1",
      ".slide-2",
    ]);
  });

  it("two declared sections stay two components even when one is nested in the other", () => {
    const outer = box("panel", 0, 800, {
      priority: 100,
      liveType: "a/Panel.tsx",
      liveTypeAttr: "data-manifest-key",
    });
    const inner = box("cards", 50, 300, {
      priority: 100,
      liveType: "a/Cards.tsx",
      liveTypeAttr: "data-manifest-key",
    });
    expect(
      dedupeByContainment([outer, inner])
        .map((c) => c.role)
        .sort(),
    ).toEqual(["cards", "panel"]);
  });

  it("a slide that lies OUTSIDE its section's box is still a child, by DOM ancestry; a wide list does not escape it", () => {
    const section = box("carousel", 0, 600, {
      priority: 100,
      selector: "#sec",
      liveType: "site/sections/Carousel.tsx",
      liveTypeAttr: "data-manifest-key",
    });
    // the list is wider/taller than the section, the slide is off to the right
    const list = box("carousel", 0, 900, { priority: 40, selector: "#sec ul", within: "#sec" });
    const slide = {
      ...box("carousel", 0, 500, { priority: 40, selector: "#sec li", within: "#sec" }),
      rect: { x: 900, y: 0, width: 300, height: 500 },
    };
    const out = dedupeByContainment([list, slide, section]);
    expect(out.map((c) => c.selector)).toEqual(["#sec"]);
    expect(out[0]!.children!.map((c) => c.selector).sort()).toEqual(["#sec li", "#sec ul"]);
  });

  it("caps the children list and says how many it omitted", () => {
    const section = box("big", 0, 5000, {
      priority: 100,
      liveType: "a/Big.tsx",
      liveTypeAttr: "data-manifest-key",
    });
    const kids = Array.from({ length: 25 }, (_, i) =>
      box("item", i * 100, 90, { priority: 40, selector: `.i${i}` }),
    );
    const out = dedupeByContainment([section, ...kids]);
    expect(out[0]!.children).toHaveLength(20);
    expect(out[0]!.childrenOmitted).toBe(5);
  });

  it("FALSE POSITIVE: with no declared section, dedup drops contained boxes exactly as before and records nothing", () => {
    const header = box("header", 0, 200, { priority: 100 });
    const nav = box("nav", 10, 100, { priority: 60 });
    const out = dedupeByContainment([header, nav]);
    expect(out.map((c) => c.role)).toEqual(["header"]);
    expect(out[0]!.children).toBeUndefined();
  });
});

describe("roles from the page vs from heuristics", () => {
  it("disambiguates two different types that share a file name; the same type twice is left alone", () => {
    const a = box("banner", 0, 100, {
      liveType: "site/sections/Hero/Banner.tsx",
      liveTypeAttr: "data-manifest-key",
    });
    const b = box("banner", 200, 100, {
      liveType: "site/sections/Footer/Banner.tsx",
      liveTypeAttr: "data-manifest-key",
    });
    expect(disambiguateLiveRoles([a, b]).map((c) => c.role)).toEqual([
      "hero-banner",
      "footer-banner",
    ]);
    const twin = { ...a, selector: ".twin" };
    expect(disambiguateLiveRoles([a, twin]).map((c) => c.role)).toEqual(["banner", "banner"]);
  });

  it("a role the page declared survives the structural-junk filter; a guessed one does not", () => {
    const declared = {
      role: "container",
      selector: "#c",
      boundingBox: null,
      nameFrom: "manifest" as const,
    };
    const guessed = {
      role: "main-wrapper",
      selector: "#m",
      boundingBox: null,
      nameFrom: "heuristic" as const,
    };
    expect(sanitizeDetectedComponents([declared, guessed]).map((c) => c.role)).toEqual([
      "container",
    ]);
  });
});

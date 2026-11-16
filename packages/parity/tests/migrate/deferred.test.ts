// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFERRED_TRIGGER_SRC,
  trackDeferredFromStart,
  isDeferredTrigger,
  resolveDeferredContent,
  sectionMarkupFromRender,
  stripParityMarkers,
} from "../../src/migrate/deferred.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

/**
 * The browser-side half runs through `page.evaluate`. Here `evaluate` simply
 * calls the function inside happy-dom, so the REAL placeholder scan, swap and
 * observer code is exercised against a synthetic DOM — what stays unproven is
 * only a real browser's IntersectionObserver and htmx itself (see the manual
 * check in the PR).
 */
const ORIGIN = "https://site.test";

function fakePage() {
  return {
    url: () => `${ORIGIN}/`,
    evaluate: async (fn: (a: unknown) => unknown, arg?: unknown) => fn(arg),
    addInitScript: async (fn: (a: unknown) => unknown, arg?: unknown) => fn(arg),
    waitForTimeout: async () => undefined,
  } as never;
}

/** A deco-style lazy wrapper: the section shell holding an `hx-get` div. */
function shell(n: number, trigger = "intersect once threshold:0.0", get?: string): string {
  return `<section id="s${n}" data-manifest-key="website/sections/Rendering/Lazy.tsx"><div hx-get="${
    get ?? `/deco/render?n=${n}`
  }" hx-trigger="${trigger}" hx-target="closest section" hx-swap="outerHTML"><div class="spinner"></div></div></section>`;
}

/** What the render endpoint answers: a whole document, section inside the lazy wrapper. */
function render(type: string, inner = "<p>content</p>"): string {
  return `<!DOCTYPE html><html><head><script>boot()</script></head><body><section data-manifest-key="website/sections/Rendering/Lazy.tsx"><section data-manifest-key="${type}">${inner}</section></section><script>late()</script></body></html>`;
}

let restore: () => void;
let calls: string[];
function serve(map: Record<string, { status: number; body: string }>) {
  const m = mockFetch((url) => {
    const u = new URL(url);
    return map[`${u.pathname}${u.search}`];
  });
  restore = m.restore;
  calls = m.calls;
}

beforeEach(() => {
  (
    window as unknown as { __parityDfrObserver?: MutationObserver }
  ).__parityDfrObserver?.disconnect();
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-parity-dfr-next");
  (window as unknown as { __parityDfr?: boolean }).__parityDfr = false;
  (window as unknown as { __parityDfrEarly?: number }).__parityDfrEarly = 0;
});
afterEach(() => restore?.());

describe("isDeferredTrigger", () => {
  it.each([
    ["intersect once threshold:0.0", true],
    ["revealed", true],
    ["load", true],
    ["load delay:1s", true],
    ["click, load", true],
    ["intersect", true],
    // user-driven or timer-driven: never fetched
    ["click", false],
    ["submit", false],
    ["every 2s", false],
    ["mouseenter once", false],
    ["keyup[key=='Enter'] from:body", false],
    ["loaded", false],
    ["", false],
  ])("%s -> %s", (trigger, expected) => {
    expect(isDeferredTrigger(trigger)).toBe(expected);
  });

  it("an absent hx-trigger is htmx's default (click), not deferred", () => {
    expect(isDeferredTrigger(null)).toBe(false);
    expect(isDeferredTrigger(undefined)).toBe(false);
  });

  it("exports the pattern as a source string for in-page use", () => {
    expect(new RegExp(DEFERRED_TRIGGER_SRC, "i").test("revealed")).toBe(true);
  });
});

describe("sectionMarkupFromRender / stripParityMarkers", () => {
  it("returns the body without scripts, and null when there is nothing", () => {
    const html = sectionMarkupFromRender(render("site/sections/A.tsx"));
    expect(html).toContain('data-manifest-key="site/sections/A.tsx"');
    expect(html).not.toContain("<script");
    expect(sectionMarkupFromRender("<html><body></body></html>")).toBeNull();
    expect(sectionMarkupFromRender("<p>fragment</p>")).toBe("<p>fragment</p>");
  });

  it("removes only our own marker attributes", () => {
    expect(
      stripParityMarkers(
        '<html data-parity-dfr-next="3"><section data-parity-deferred="fetched" data-parity-dfr-depth="1" id="a" data-x="1">',
      ),
    ).toBe('<html><section id="a" data-x="1">');
  });
});

describe("resolveDeferredContent", () => {
  it("fetches every placeholder the page never resolved: 4 declared, 4 inventoried, labelled fetched", async () => {
    document.body.innerHTML = [1, 2, 3, 4].map((n) => shell(n)).join("");
    serve(
      Object.fromEntries(
        [1, 2, 3, 4].map((n) => [
          `/deco/render?n=${n}`,
          { status: 200, body: render(`site/sections/Type${n}.tsx`) },
        ]),
      ),
    );
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(report).toMatchObject({
      found: 4,
      resolvedByScroll: 0,
      resolvedByFetch: 4,
      unresolved: [],
      complete: true,
    });
    const sections = Array.from(
      document.querySelectorAll('[data-manifest-key^="site/sections/Type"]'),
    );
    expect(sections.map((s) => s.getAttribute("data-manifest-key"))).toEqual(
      [1, 2, 3, 4].map((n) => `site/sections/Type${n}.tsx`),
    );
    // The labels sit on the wrapper (the response's outermost node); the detector finds them via closest().
    for (const s of sections)
      expect(s.closest("[data-parity-deferred]")?.getAttribute("data-parity-deferred")).toBe(
        "fetched",
      );
    expect(document.querySelectorAll("[hx-get]").length).toBe(0);
  });

  it("follows a nested deferral, one level down", async () => {
    document.body.innerHTML = shell(1);
    serve({
      "/deco/render?n=1": {
        status: 200,
        body: render("site/sections/Outer.tsx", shell(2, "revealed", "/deco/render?n=2")),
      },
      "/deco/render?n=2": { status: 200, body: render("site/sections/Inner.tsx") },
    });
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(report.found).toBe(2);
    expect(report.resolvedByFetch).toBe(2);
    expect(report.complete).toBe(true);
    expect(document.querySelector('[data-manifest-key="site/sections/Inner.tsx"]')).not.toBeNull();
  });

  it("caps nesting depth and REPORTS what it left, instead of looping or dropping it", async () => {
    // Every response defers one more section: unbounded without a cap.
    document.body.innerHTML = shell(0);
    serve(
      Object.fromEntries(
        Array.from({ length: 10 }, (_, n) => [
          `/deco/render?n=${n}`,
          {
            status: 200,
            body: render(
              `site/sections/L${n}.tsx`,
              shell(n + 1, "load", `/deco/render?n=${n + 1}`),
            ),
          },
        ]),
      ),
    );
    const report = await resolveDeferredContent(fakePage(), async () => undefined, {
      budgetMs: 0,
      maxDepth: 2,
    });
    expect(report.resolvedByFetch).toBe(2);
    expect(report.complete).toBe(false);
    expect(report.unresolved).toHaveLength(1);
    expect(report.unresolved[0]!.reason).toMatch(/nesting deeper than 2/);
  });

  it("an unresolvable placeholder is reported with its selector and URL, not dropped", async () => {
    document.body.innerHTML = shell(1) + shell(2);
    serve({ "/deco/render?n=1": { status: 200, body: render("site/sections/Ok.tsx") } }); // n=2 -> 404
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(report.found).toBe(2);
    expect(report.resolvedByFetch).toBe(1);
    expect(report.complete).toBe(false);
    expect(report.unresolved).toEqual([
      expect.objectContaining({
        selector: "#s2",
        url: "/deco/render?n=2",
        reason: expect.stringMatching(/request failed/),
      }),
    ]);
  });

  it("does not request another origin", async () => {
    document.body.innerHTML = shell(1, "intersect", "https://elsewhere.test/render");
    serve({});
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(calls).toEqual([]);
    expect(report.unresolved[0]!.reason).toMatch(/another origin/);
  });

  it("respects the request cap", async () => {
    document.body.innerHTML = [1, 2, 3].map((n) => shell(n)).join("");
    serve(
      Object.fromEntries(
        [1, 2, 3].map((n) => [
          `/deco/render?n=${n}`,
          { status: 200, body: render(`site/sections/T${n}.tsx`) },
        ]),
      ),
    );
    const report = await resolveDeferredContent(fakePage(), async () => undefined, {
      budgetMs: 0,
      maxFetches: 2,
    });
    expect(report.resolvedByFetch).toBe(2);
    expect(report.unresolved).toHaveLength(1);
    expect(report.unresolved[0]!.reason).toMatch(/request cap/);
  });

  it("counts a placeholder the PAGE resolved as resolved-by-scroll, and labels its content rendered", async () => {
    document.body.innerHTML = shell(1) + shell(2);
    serve({ "/deco/render?n=2": { status: 200, body: render("site/sections/Fetched.tsx") } });
    // Stand in for htmx + IntersectionObserver: scrolling placeholder 1 into view swaps it.
    // Only #s1 is wired; #s2 "never fires" and is left for the fetch fallback.
    const proto = Element.prototype as unknown as { scrollIntoView: () => void };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = function (this: Element) {
      const sec = this.closest("#s1");
      if (!sec) return;
      sec.outerHTML = render("site/sections/Rendered.tsx");
    };
    try {
      const report = await resolveDeferredContent(fakePage(), async () => undefined, {
        budgetMs: 150,
      });
      expect(report).toMatchObject({
        found: 2,
        resolvedByScroll: 1,
        resolvedByFetch: 1,
        complete: true,
      });
      const rendered = document.querySelector('[data-manifest-key="site/sections/Rendered.tsx"]');
      expect(
        rendered?.closest("[data-parity-deferred]")?.getAttribute("data-parity-deferred"),
      ).toBe("rendered");
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it("a section the page filled in BEFORE our first look is still counted and labelled rendered", async () => {
    document.body.innerHTML = shell(1) + shell(2);
    serve({ "/deco/render?n=2": { status: 200, body: render("site/sections/Fetched.tsx") } });
    const page = fakePage();
    await trackDeferredFromStart(page); // init script: runs before the page's own scripts
    // htmx swaps #s1 right at load, before capture ever scans.
    document.querySelector("#s1")!.outerHTML = render("site/sections/Early.tsx");
    await Promise.resolve(); // let the MutationObserver deliver
    const report = await resolveDeferredContent(page, async () => undefined, { budgetMs: 0 });
    expect(report).toMatchObject({
      found: 2,
      resolvedByScroll: 1,
      resolvedByFetch: 1,
      complete: true,
    });
    const early = document.querySelector('[data-manifest-key="site/sections/Early.tsx"]');
    expect(early?.closest("[data-parity-deferred]")?.getAttribute("data-parity-deferred")).toBe(
      "rendered",
    );
  });

  it("a placeholder the page resolves WHILE we request it is the page's, not a failure and not a fetch", async () => {
    document.body.innerHTML = shell(1);
    const m = mockFetch(() => {
      // htmx wins the race: the shell is replaced before our swap lands.
      document.querySelector("#s1")?.remove();
      return { status: 200, body: render("site/sections/Late.tsx") };
    });
    restore = m.restore;
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(report).toMatchObject({
      found: 1,
      resolvedByScroll: 1,
      resolvedByFetch: 0,
      unresolved: [],
      complete: true,
    });
  });

  it("FALSE POSITIVE: a button that loads on click is not a deferred section and is never fetched", async () => {
    document.body.innerHTML = `<button hx-get="/cart/open" hx-trigger="click" hx-target="#drawer">Open</button><button hx-get="/cart/open">Default trigger</button><div id="drawer"></div>`;
    serve({ "/cart/open": { status: 200, body: "<p>cart</p>" } });
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(report).toEqual({
      found: 0,
      resolvedByScroll: 0,
      resolvedByFetch: 0,
      unresolved: [],
      complete: true,
    });
    expect(calls).toEqual([]);
    expect(document.querySelector("#drawer")?.innerHTML).toBe("");
    // ...and the page was not decorated with our bookkeeping either.
    expect(document.documentElement.outerHTML).not.toContain("data-parity-dfr-id");
  });

  it("FALSE POSITIVE: a page with no deferred content is left byte-for-byte as it was", async () => {
    document.body.innerHTML = `<main><section data-manifest-key="site/sections/A.tsx"><h1>Hi</h1></section></main>`;
    const before = document.documentElement.outerHTML;
    serve({});
    const report = await resolveDeferredContent(fakePage(), async () => undefined, { budgetMs: 0 });
    expect(report.found).toBe(0);
    expect(report.complete).toBe(true);
    expect(document.documentElement.outerHTML.replace(/ data-parity-dfr-next="\d+"/, "")).toBe(
      before,
    );
    expect(calls).toEqual([]);
  });

  it("runs the caller's settle pass exactly once, after placeholders are marked", async () => {
    document.body.innerHTML = shell(1);
    serve({ "/deco/render?n=1": { status: 200, body: render("site/sections/A.tsx") } });
    let marked = false;
    let runs = 0;
    await resolveDeferredContent(
      fakePage(),
      async () => {
        runs++;
        marked = document.querySelector("[data-parity-dfr-id]") !== null;
      },
      { budgetMs: 0 },
    );
    expect(runs).toBe(1);
    expect(marked).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchText = vi.fn<(page: unknown, url: string) => Promise<string | null>>();
vi.mock("../../src/migrate/browser-fetch.ts", () => ({
  browserFetchText: (page: unknown, url: string) => fetchText(page, url),
}));

const { resolvePages } = await import("../../src/commands/migrate.ts");
const { autoUrlRejection } = await import("../../src/migrate/routes.ts");

const BASE = "https://site.test/";
const TOKENS = ["/", "category-auto", "pdp-auto"];

/** A page whose PLP, once visited, shows `plpHtml`. */
function fakePage(plpHtml = "") {
  return {
    goto: async () => undefined,
    waitForLoadState: async () => undefined,
    content: async () => plpHtml,
  } as never;
}

function run(home: string, profile: "content" | "commerce", plpHtml?: string) {
  return resolvePages(fakePage(plpHtml), BASE, TOKENS, home, "custom", profile, "test evidence");
}

beforeEach(() => {
  fetchText.mockReset().mockResolvedValue("<html></html>");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("autoUrlRejection", () => {
  it.each([
    "https://site.test/${e}",
    "https://site.test/$%7Be%7D",
    "https://site.test/{{x}}",
    "https://site.test/<%= a %>",
  ])("rejects template syntax: %s", (u) =>
    expect(autoUrlRejection(u, "https://site.test")).toMatch(/template/),
  );
  it("rejects another origin, accepts a plain same-origin path", () => {
    expect(autoUrlRejection("https://other.test/x", "https://site.test")).toBe("not same-origin");
    expect(autoUrlRejection("https://site.test/vestidos", "https://site.test")).toBeNull();
  });
});

describe("category-auto / pdp-auto", () => {
  it("content profile: neither auto page is emitted, nothing is fetched, and the skip is recorded", async () => {
    const r = await run(`<a href="/blog">blog</a><a href="/vestidos">x</a>`, "content");
    expect(r.pages.map((p) => p.path)).toEqual(["/"]);
    expect(r.auto.skipped).toMatchObject({ tokens: ["category-auto", "pdp-auto"] });
    expect(r.auto.skipped?.reason).toMatch(/content.*test evidence/);
    expect(r.auto.notFound).toBeUndefined();
    expect(fetchText).not.toHaveBeenCalled();
  });

  it("a templated href inside a script does not become a page; the finding is recorded with what was tried", async () => {
    const home = `<script>const a = \`<a href="/\${e}">\`; el.innerHTML = '<a href="/{{slug}}">'</script>`;
    const r = await run(home, "commerce");
    expect(r.pages.map((p) => p.path)).toEqual(["/"]);
    expect(r.auto.notFound?.map((n) => n.token)).toEqual(["category-auto", "pdp-auto"]);
    expect(r.auto.notFound?.[0]?.reason).toMatch(/no valid category page/);
  });

  it("a candidate that does not answer 2xx is not a page, and the URL tried is recorded", async () => {
    fetchText.mockResolvedValue(null);
    const r = await run(`<a href="/vestidos">v</a>`, "commerce");
    expect(r.pages.map((p) => p.path)).toEqual(["/"]);
    expect(r.auto.notFound?.[0]?.tried[0]).toMatch(/vestidos.*did not answer 2xx/);
  });

  it("content profile: every explicit --pages path is captured, kind other, and only those (#531)", async () => {
    const pages = ["/", "/especialidades", "/blog", "/blog/um-post", "/faq", "/fale-conosco"];
    const r = await resolvePages(
      fakePage(),
      BASE,
      [...pages, "category-auto", "pdp-auto"],
      `<a href="/vestidos">x</a>`,
      "custom",
      "content",
      "test evidence",
    );
    expect(r.pages.map((p) => p.path)).toEqual(pages);
    expect(r.pages.filter((p) => p.path !== "/").every((p) => p.kind === "other")).toBe(true);
    expect(r.auto.skipped?.tokens).toEqual(["category-auto", "pdp-auto"]);
  });

  it("FALSE POSITIVE: a commerce site with a real category link still gets its plp row", async () => {
    const r = await run(`<a href="/vestidos">v</a>`, "commerce", `<a href="/vestido-azul/p">x</a>`);
    const plp = r.pages.find((p) => p.path === "category-auto");
    expect(plp).toMatchObject({ url: "https://site.test/vestidos", kind: "plp" });
    expect(r.auto.skipped).toBeUndefined();
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { linkTargetContent, collectTargets, measureTarget } from "../../src/checks/link-target-content.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const PROD = "https://shop.example.com";
const CAND = "https://cand.example.com";
const home = (side: "prod" | "cand", base: string, links: string) =>
  makePageCapture({
    side,
    url: `${base}/`,
    finalUrl: `${base}/`,
    html: `<html><body><header><nav><a href="/menu">Menu</a></nav></header><main>x</main><footer>${links}</footer></body></html>`,
  });
const stores = (n: number) =>
  `<html><body><main><h1>Onde encontrar</h1><ul>${Array.from({ length: n }, (_, i) => `<li class="store">Loja ${i} Rua Exemplo ${i}, Centro</li>`).join("")}</ul></main></body></html>`;
const ctx = () =>
  makeContext({
    prodPages: [home("prod", PROD, `<a href="/onde-encontrar">Lojas</a><a href="https://other.com/x">ext</a>`)],
    candPages: [home("cand", CAND, `<a href="/onde-encontrar">Lojas</a>`)],
  });

let restore: (() => void) | undefined;
afterEach(() => restore?.());
const serve = (prodBody: string, candBody: string, candStatus = 200) => {
  const m = mockFetch((url) =>
    url.endsWith("/menu")
      ? { status: 200, body: "<main>Menu</main>" }
      : url.startsWith(CAND)
      ? { status: candStatus, body: candBody }
      : url.startsWith(PROD)
        ? { status: 200, body: prodBody }
        : undefined,
  );
  restore = m.restore;
  return m;
};

describe("link-target-content", () => {
  it("measures repeated items and main-content text, ignoring header/footer/nav", () => {
    const m = measureTarget(stores(30).replace("<main>", "<header><a>x</a><a>y</a></header><main>"));
    expect(m.items).toBe(30);
    expect(m.textChars).toBeGreaterThan(300);
  });

  it("collects only internal, bounded, non-file targets", () => {
    const c = home("prod", PROD, `<a href="/a">a</a><a href="/a.pdf">p</a><a href="https://other.com/">e</a><a href="/b#x">b</a>`);
    expect(collectTargets(c, 12).map((t) => t.path)).toEqual(["/a", "/b", "/menu"]);
    expect(collectTargets(c, 2)).toHaveLength(2);
  });

  it("flags the 18-vs-4612 store locator as high, naming the link and both counts", async () => {
    serve(stores(4612), stores(18));
    const r = await linkTargetContent(ctx());
    expect(r.status).toBe("fail");
    const issue = r.issues.find((i) => i.id === "link-target:content-drop:/onde-encontrar");
    expect(issue?.severity).toBe("high");
    expect(issue?.summary).toContain("/onde-encontrar");
    expect(issue?.summary).toContain("4612");
    expect(issue?.summary).toContain("18");
    expect(r).toMatchObject({ compared: 2, passed: 1 }); // /onde-encontrar failed, /menu clean
  });

  it("FALSE POSITIVE: a listing that shrinks within tolerance, or a short page, is clean", async () => {
    serve(stores(100), stores(60));
    expect((await linkTargetContent(ctx())).issues).toEqual([]);
    restore?.();
    serve(stores(4), stores(1)); // 4 -> 1 is design, below the item floor and the text floor
    expect((await linkTargetContent(ctx())).issues).toEqual([]);
  });

  it("FALSE POSITIVE: the shapes of an inlined SVG sprite are not items", async () => {
    const sprite = `<svg>${'<g class="icon"><path d="M0 0"/></g>'.repeat(89)}</svg>`;
    serve(`<main>${sprite}<p>Texto</p></main>`, "<main><p>Texto</p></main>");
    expect(measureTarget(`<main>${sprite}</main>`).items).toBe(0);
    const r = await linkTargetContent(ctx());
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("cards that hold an icon are still counted: a lost listing with a sprite on both sides fails", async () => {
    const page = (n: number) =>
      `<main><svg>${"<g></g>".repeat(89)}</svg><ul>${'<li class="card"><svg><g></g></svg>x</li>'.repeat(n)}</ul></main>`;
    serve(page(60), page(3));
    const r = await linkTargetContent(ctx());
    expect(r.issues.find((i) => i.id === "link-target:content-drop:/onde-encontrar")?.summary).toContain(
      "prod 60 → cand 3",
    );
  });

  it("a target cand does not serve is inconclusive, not a content drop and not a pass", async () => {
    serve(stores(50), "", 500);
    const r = await linkTargetContent(ctx());
    const issue = r.issues.find((i) => i.id.startsWith("link-target:not-fetched:/onde-encontrar"));
    expect(issue?.inconclusive).toBe(true);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.status).not.toBe("fail");
    expect(r.inconclusive).toBeGreaterThanOrEqual(1);
  });

  it("floor: nothing to compare is skipped, never a pass", async () => {
    const r = await linkTargetContent(makeContext({ prodPages: [home("prod", PROD, "")] }));
    expect(r.status).toBe("skipped");
    const none = await linkTargetContent(
      makeContext({
        prodPages: [makePageCapture({ url: `${PROD}/`, html: "<body></body>" })],
        candPages: [makePageCapture({ side: "cand", url: `${CAND}/`, html: "<body></body>" })],
      }),
    );
    expect(none.status).toBe("skipped");
  });
});

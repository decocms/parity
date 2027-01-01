import { afterEach, describe, expect, it } from "vitest";
import { footerLinksHealth } from "../../src/checks/footer-links-health.ts";
import { linkDestination } from "../../src/checks/link-destination.ts";
import { navLinksHealth } from "../../src/checks/nav-links-health.ts";
import type { PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const PROD = "https://www.example.com";
const CAND = "https://cand.example.net";

/** `path: final path` redirects and `path: status` answers, per side. Anything else is a 200 where it was asked. */
type Answers = Record<string, string | number>;
const orig = globalThis.fetch;
let asked: string[] = [];
function serve(prod: Answers = {}, cand: Answers = {}) {
  asked = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    asked.push(u.toString());
    const a = (u.origin === PROD ? prod : cand)[u.pathname];
    const res = new Response(null, { status: typeof a === "number" ? a : 200 });
    Object.defineProperty(res, "url", {
      value: typeof a === "string" ? new URL(a, u).toString() : u.toString(),
    });
    return res;
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = orig;
});

const MENU = '<a href="/sale">Sale</a><a href="/shoes">Shoes</a>';
const html = (o: { nav?: string; main?: string; footer?: string }) =>
  `<html><body><header><nav><ul>${o.nav ?? MENU}</ul></nav></header><main>${o.main ?? ""}</main><footer>${o.footer ?? '<a href="/help">Help</a>'}</footer></body></html>`;
const page = (
  side: "prod" | "cand",
  path: string,
  body: string,
  over: Partial<PageCapture> = {},
) => {
  const url = `${side === "prod" ? PROD : CAND}${path}`;
  return makePageCapture({ side, url, finalUrl: url, html: body, ...over });
};
type Parts = Parameters<typeof html>[0];
const run = (prod: Parts, cand: Parts, paths = ["/"]) =>
  linkDestination(
    makeContext({
      prodPages: paths.map((p) => page("prod", p, html(prod))),
      candPages: paths.map((p) => page("cand", p, html(cand))),
    }),
  );

describe("link-destination: where a link leads, against production's link of the same name", () => {
  it("finds a menu entry that leads somewhere else, and says where it should go", async () => {
    serve();
    const r = await run({}, { nav: '<a href="/shoes">Sale</a><a href="/shoes">Shoes</a>' });
    expect(r.status).toBe("fail");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ severity: "high", page: "/::mobile" });
    expect(r.issues[0]?.summary).toBe('Header link "Sale" should go to /sale, goes to /shoes');
    // Never one that can wait: the wrong place is a defect whatever the state of either page.
    expect(r.issues[0]).not.toHaveProperty("waitsFor");
  });

  it("finds it in the footer (high) and in the content (medium, on the page that has it)", async () => {
    serve();
    const foot = await run({}, { footer: '<a href="/">Help</a>' });
    expect(foot.issues).toMatchObject([{ severity: "high", page: "/::mobile" }]);
    const body = await run(
      { main: '<a href="/sale"><img alt="Winter sale"></a>' },
      { main: '<a href="/shoes"><img alt="Winter sale"></a>' },
      ["/", "/about"],
    );
    expect(body.issues.map((i) => [i.severity, i.page])).toEqual([
      ["medium", "/::mobile"],
      ["medium", "/about::mobile"],
    ]);
  });

  it("a menu defect costs once over three pages and both viewports", async () => {
    serve();
    const bad = html({ nav: '<a href="/shoes">Sale</a><a href="/shoes">Shoes</a>' });
    const at = (side: "prod" | "cand", body: string) =>
      ["/", "/shoes", "/about"].flatMap((p) =>
        (["mobile", "desktop"] as const).map((viewport) => page(side, p, body, { viewport })),
      );
    const r = await linkDestination(
      makeContext({ prodPages: at("prod", html({})), candPages: at("cand", bad) }),
    );
    expect(r.issues.map((i) => i.page)).toEqual(["/::mobile"]);
  });

  it("FALSE POSITIVE: a renamed entry, tracking, a trailing slash, an absolute URL and an encoded path", async () => {
    serve();
    const r = await run(
      {
        nav: `<a href="${PROD}/sale/?utm_source=menu">Sale</a><a href="/caf%C3%A9">Coffee</a><a href="/shoes">Shoes</a>`,
      },
      {
        nav: '<a href="/sale">Sale</a><a href="/café">Coffee</a><a href="/shoes">All our shoes</a>',
      },
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
    expect(r.data?.links).toBe(3); // Sale, Coffee, Help: compared, not skipped
  });

  it("a query that changes the content is another destination", async () => {
    serve();
    const r = await run(
      { nav: '<a href="/shoes?size=40">Size 40</a>' },
      { nav: '<a href="/shoes">Size 40</a>' },
    );
    expect(r.issues[0]?.summary).toContain("should go to /shoes?size=40, goes to /shoes");
  });

  it("FALSE POSITIVE: production's address redirects to the candidate's; to a third one it is still wrong", async () => {
    const nav = { nav: '<a href="/new-sale">Sale</a><a href="/shoes">Shoes</a>' };
    serve({ "/sale": "/new-sale" });
    expect((await run({}, nav)).issues).toEqual([]);
    serve({ "/sale": "/other" });
    expect((await run({}, nav)).issues).toHaveLength(1);
  });

  it("a redirect the recording never asked is asked of production; with no answer it is inconclusive", async () => {
    const answer = (prod: Answers | "down", cand: Answers = {}) => {
      serve(prod === "down" ? {} : prod, cand);
      const inner = globalThis.fetch;
      globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        if (String(i).startsWith(PROD) && (prod === "down" || init?.cache !== "reload"))
          throw new Error("not recorded");
        return inner(i, init);
      }) as typeof fetch;
    };
    const nav = { nav: '<a href="/new-sale">Sale</a><a href="/shoes">Shoes</a>' };
    answer({ "/sale": "/new-sale" });
    expect((await run({}, nav)).issues).toEqual([]);
    answer({});
    const wrong = (await run({}, nav)).issues;
    expect(wrong).toMatchObject([{ severity: "high" }]);
    expect(wrong[0]).not.toHaveProperty("inconclusive");
    // A bot wall is not an answer, and neither is silence: nobody is charged for it.
    for (const silent of ["down", { "/sale": 403 }] as const) {
      answer(silent);
      expect((await run({}, nav)).issues).toMatchObject([{ severity: "low", inconclusive: true }]);
    }
    answer("down", { "/sale": "/new-sale" }); // the candidate carries the redirect itself
    expect((await run({}, nav)).issues).toEqual([]);
  });

  it("FALSE POSITIVE: a shelf with other products, and the page's own filters", async () => {
    serve();
    const shelf = (ids: string[], path: string) =>
      `<h2>For you</h2>${ids.map((i) => `<a href="/${path}-${i}/p"><img alt="Shoe"></a><a href="/x-${i}">Shoe ${i} $ 10</a>`).join("")}`;
    const r = await run(
      { main: `${shelf(["1", "2"], "a")}<a href="/shoes?brand=acme">Acme</a>` },
      { main: `${shelf(["3", "4"], "b")}<a href="/shoes?filter.brand=acme">Acme</a>` },
      ["/shoes"],
    );
    expect(r.issues).toEqual([]);
  });

  it("FALSE POSITIVE: a name repeated with several destinations is left out and counted", async () => {
    serve();
    const r = await run(
      { main: '<a href="/a">See more</a><a href="/b">See more</a>' },
      { main: '<a href="/c">See more</a><a href="/a">See more</a>' },
    );
    expect(r.issues).toEqual([]);
    expect(r.data?.leftOut).toBeGreaterThan(0);
  });

  it("a repeated name is told apart by its menu entry or heading, and the wrong one is found", async () => {
    serve();
    const nav = (women: string) => ({
      nav: `<li><a href="/men">Men</a><ul><li><a href="/men/new">New in</a></li></ul></li><li><a href="/women">Women</a><ul><li><a href="${women}">New in</a></li></ul></li>`,
    });
    expect((await run(nav("/women/new"), nav("/women/new"))).issues).toEqual([]);
    const r = await run(nav("/women/new"), nav("/men/new"));
    expect(r.issues.map((i) => i.summary)).toEqual([
      'Header link "New in" should go to /women/new, goes to /men/new',
    ]);
  });

  it("files a header or footer link that is gone, once, by name", async () => {
    serve();
    const r = await run({}, { nav: '<a href="/shoes">Shoes</a>' });
    expect(r.issues).toMatchObject([
      { id: "link-destination:gone:nav", severity: "high", page: "/::mobile" },
    ]);
    expect(r.issues[0]?.summary).toContain('"Sale"');
  });

  it("FALSE POSITIVE: not gone when it became a button, when production has it broken, or when its menu is closed", async () => {
    serve();
    const button = { nav: '<button>Sale</button><a href="/shoes">Shoes</a>' };
    expect((await run({}, button)).issues).toEqual([]);
    const without = { nav: '<a href="/shoes">Shoes</a>' };
    serve({ "/sale": 404 });
    expect((await run({}, without)).issues).toEqual([]);
    serve();
    const sub = '<li><a href="/shoes">Shoes</a><ul><li><a href="/boots">Boots</a></li></ul></li>';
    const closed = '<li><a href="/shoes" aria-haspopup="true">Shoes</a></li>';
    const r = await run({ nav: sub }, { nav: closed });
    expect(r.issues).toMatchObject([{ id: "link-destination:not-seen:nav", inconclusive: true }]);
    // The same list gone with no menu to open is gone.
    const gone = await run({ nav: sub }, { nav: '<li><a href="/shoes">Shoes</a></li>' });
    expect(gone.issues).toMatchObject([{ id: "link-destination:gone:nav", severity: "high" }]);
  });

  it("a destination production has broken is not a regression when the candidate goes elsewhere", async () => {
    serve({ "/sale": 404 });
    const r = await run({}, { nav: '<a href="/new">Sale</a><a href="/shoes">Shoes</a>' });
    expect(r.issues).toEqual([]);
  });

  it("nothing paired is never a pass", async () => {
    serve();
    const r = await run({ nav: " ", footer: " " }, { nav: " ", footer: " " });
    expect(r.status).toBe("skipped");
    expect(r.summary).toContain("nothing compared");
  });
});

describe("a dead link in the header or the footer is filed under the home", () => {
  const ctx = (cand: Parts = {}) =>
    makeContext({
      prodPages: [page("prod", "/", html({}))],
      candPages: [page("cand", "/", html(cand))],
    });

  it("names the page it waits for; one broken in production too is a note on no page", async () => {
    serve({ "/shoes": 404 }, { "/sale": 404, "/shoes": 404, "/help": 404 });
    const nav = await navLinksHealth(ctx());
    const of = (id: string) => nav.issues.find((i) => i.id === id);
    expect(of("nav:broken:/sale")).toMatchObject({
      severity: "high",
      page: "/::mobile",
      waitsFor: "/sale",
    });
    expect(of("nav:broken:/shoes")?.severity).toBe("low");
    expect(of("nav:broken:/shoes")).not.toHaveProperty("page");
    const footer = await footerLinksHealth(ctx());
    expect(footer.issues[0]).toMatchObject({ page: "/::mobile", waitsFor: "/help" });
  });

  it("one only the candidate has is its own defect, not an old one", async () => {
    serve({}, { "/typo": 404 });
    const nav = await navLinksHealth(ctx({ nav: `${MENU}<a href="/typo">New</a>` }));
    expect(nav.issues).toMatchObject([{ severity: "medium", page: "/::mobile" }]);
  });

  it("FALSE POSITIVE: a server that refuses HEAD and serves the page to a visitor", async () => {
    serve();
    const inner = globalThis.fetch;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "HEAD" && String(i).startsWith(CAND)
        ? new Response(null, { status: 405 })
        : inner(i, init)) as typeof fetch;
    expect((await navLinksHealth(ctx())).issues).toEqual([]);
    expect((await footerLinksHealth(ctx())).issues.filter((i) => i.waitsFor)).toEqual([]);
  });
});

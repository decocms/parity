import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serverHtmlParity } from "../../src/checks/server-html.ts";
import { SERVER_HTML_RULES } from "../../src/diff/server-html.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import { keepsRendering } from "../../src/hub/contract.ts";
import {
  loadCheckContext,
  saveCheckContext,
  saveFetchLog,
} from "../../src/storage/capture-store.ts";
import { writeRunReportJson } from "../../src/storage/fs.ts";
import type { CheckResult, FlowCapture, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const CARDS = Array.from(
  { length: 6 },
  (_, i) =>
    `<li class="card"><a href="/p/shoe-${"abcdef"[i]}"><img src="/img/shoe-${"abcdef"[i]}.jpg" alt="Shoe model ${"abcdef"[i]}"><h3>Shoe model ${"abcdef"[i]}</h3></a><span class="price">R$ 1${i},90</span><button class="buy" type="button">Buy</button></li>`,
).join("");
const HEADER = `<header class="top"><a href="/">Acme</a><nav><a href="/shoes">Shoes</a><a href="/bags">Bags and more</a></nav></header>`;
const SHELF = `<section class="shelf" id="best"><h2>Best sellers</h2><ul>${CARDS}</ul></section>`;
const FAQ = `<section class="faq"><h2>Questions</h2><p>How do I return it?</p><p>Where is my order?</p><p>Which cards do you take?</p></section>`;
const page = (body: string, head = "") =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const PAGE = HEADER + SHELF + FAQ;

type Side = { raw?: string; live?: string; over?: Partial<PageCapture> };
/** `live` is the page once it ran; by default what the server sent. */
function check(prod: Side, cand: Side, keep = true) {
  const side = (s: Side) => ({
    ...(s.raw === undefined ? {} : { serverHtml: page(s.raw) }),
    html: page(s.live ?? s.raw ?? PAGE),
    ...s.over,
  });
  const p = makePairedPages({
    prodOver: side(prod),
    candOver: { finalUrl: "https://candidate.example.com/", ...side(cand) },
  });
  const ctx = makeContext({ prodPages: [p.prod], candPages: [p.cand] });
  return serverHtmlParity({ ...ctx, keepRendering: keep });
}
const ids = (r: ReturnType<typeof check>) =>
  r.issues.map((i) => i.id.split(":").slice(1, 3).join(":"));

describe("a section on the server on one side only", () => {
  const LAZY = `${HEADER}<div class="skeleton"></div>${FAQ}`;

  it("is a failure when the candidate loads later what production's server sends, with the evidence", () => {
    const r = check({ raw: PAGE }, { raw: LAZY, live: PAGE });
    expect(r.status).toBe("fail");
    const [i] = r.issues;
    expect(i).toMatchObject({
      severity: "high",
      id: expect.stringContaining("prod-only:Best sellers"),
    });
    expect(i?.details).toContain("0 are in cand's server HTML");
    expect(i?.details).toContain('"Shoe model a"');
  });

  it("is a finding too when the candidate's server sends what production loads later", () => {
    const r = check({ raw: LAZY, live: PAGE }, { raw: PAGE });
    expect(r.status).toBe("warn");
    expect(r.issues[0]).toMatchObject({ severity: "medium" });
    expect(ids(r)[0]).toBe("cand-only:Best sellers");
  });

  it("is found when the two mark their sections differently", () => {
    const keyed = (body: string) =>
      `${HEADER}<div data-manifest-key="site/sections/Shelf.tsx"><h2>Best sellers</h2><ul>${body}</ul></div>${FAQ}`;
    const r = check({ raw: keyed(CARDS) }, { raw: LAZY, live: PAGE });
    expect(ids(r)[0]).toBe("prod-only:Shelf");
  });

  describe("when the menu has the section's links too", () => {
    const LINKS = `<a href="/shoes">Shoes</a><a href="/bags">Bags and more</a>`;
    const tiles = (extra: string) =>
      `<section class="tiles"><h2>Shop by category</h2>${LINKS}${extra}</section>`;
    const OWN = "<p>New this week</p><p>Made to last</p><p>For every day</p>";
    const moved = (r: ReturnType<typeof check>) => ids(r).filter((x) => x.includes("-only:"));
    const all = HEADER + tiles(OWN) + FAQ;

    it("is still found: the menu's copy is not the section's", () => {
      const r = check({ raw: all }, { raw: LAZY, live: all });
      expect(moved(r)).toEqual(["prod-only:Shop by category"]);
      expect(r.issues[0]?.details).toContain("4 more were not counted");
    });

    it("is not said when the server sent it, or when little but the menu's links is left to tell", () => {
      expect(moved(check({ raw: all }, { raw: all }))).toEqual([]);
      const few = HEADER + tiles("<p>New this week</p><p>Made to last</p>") + FAQ;
      expect(moved(check({ raw: few }, { raw: LAZY, live: few }))).toEqual([]);
      // The links came with the server and some of the words later: not a section that moved.
      const late = all.replace(OWN, "").replace("Shop by category", "Wait for it");
      expect(moved(check({ raw: all }, { raw: late, live: all }))).toEqual([]);
    });
  });

  it("is not said of a section the other side does not have at all: that is not about where it renders", () => {
    const r = check({ raw: PAGE }, { raw: HEADER + FAQ });
    expect(ids(r)).toEqual(["differs:/"].map(() => expect.stringMatching(/^differs:/)));
  });
});

describe("a section nobody can settle", () => {
  const LATE = `<section class="tiles"><h2>Shop by category</h2><a href="/shoes">Shoes</a><a href="/bags">Bags and more</a></section>`;
  const cards = (n: number) => CARDS.split("</li>").slice(0, n).join("</li>") + (n ? "</li>" : "");
  /** The page with only the first `n` cards of the shelf. */
  const partial = (n: number) => PAGE.replace(CARDS, cards(n));
  const unsettled = (r: ReturnType<typeof check>) =>
    r.issues.filter((i) => i.id.startsWith("server-html:sections-unsettled:"));
  const sections = (r: ReturnType<typeof check>) =>
    (r.data?.pages as Array<{ sections: object }>)[0]?.sections;

  it.each([
    ["1 of 6 cards came with the server", PAGE, partial(1), "Best sellers (10 of 14"],
    ["its links are the menu's too", HEADER + LATE + FAQ, HEADER + FAQ, "Shop by category (5 of 5"],
    [
      // More of its own than of the menu's, but not enough of either.
      "half of a section with the menu's links came with the server",
      HEADER +
        LATE.replace("</section>", "<p>New this week</p><p>Made to last</p></section>") +
        FAQ,
      HEADER + LATE.replace(/<a.*<\/a>/, "") + FAQ,
      "Shop by category (6 of 7",
    ],
  ])("is said with its counts and the page is not judged right: %s", (_, all, raw, said) => {
    for (const r of [
      check({ raw: all }, { raw, live: all }),
      check({ raw, live: all }, { raw: all }),
    ]) {
      expect(ids(r).filter((x) => x.includes("-only:"))).toEqual([]);
      expect(unsettled(r)).toMatchObject([{ severity: "low", inconclusive: true }]);
      expect(unsettled(r)[0]?.details).toContain(said);
      expect(r).toMatchObject({ status: "warn", compared: 0, passed: 0, inconclusive: 1 });
      expect(sections(r)).toMatchObject({ judged: false });
    }
    // Nobody asked a plain run for it: a note, and the page still counts as compared.
    const plain = check({ raw: all }, { raw, live: all }, false);
    expect(unsettled(plain)).toHaveLength(1);
    expect(plain).toMatchObject({ status: "pass", compared: 1, passed: 1, inconclusive: 0 });
    expect(sections(plain)).toMatchObject({ judged: false });
  });

  // False positives: what differs on any real page between two visits, on a page both servers send whole.
  it.each([
    ["the same page", PAGE, PAGE],
    ["one card of six later", partial(5), PAGE],
    ["another product in the shelf", PAGE.replaceAll("Shoe model a", "Boot model z"), undefined],
    ["prices and a stock label", PAGE.replaceAll(",90", ",10"), `${PAGE}<p>Only a few left</p>`],
    ["a greeting", PAGE, PAGE.replace("Acme</a>", "Acme</a><p>Hello, Maria</p>")],
    // The browser clones the menu into a drawer and the first slides into a carousel.
    [
      "clones made in the browser",
      PAGE,
      PAGE.replace("</nav>", `</nav>${HEADER.match(/<nav>.*<\/nav>/)?.[0]}`).replace(
        CARDS,
        CARDS + CARDS,
      ),
    ],
  ])("is not said of small differences: %s", (_, raw, live) => {
    const r = check({ raw: PAGE }, { raw, live });
    expect(ids(r).filter((x) => !x.startsWith("differs:"))).toEqual([]);
    expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1 });
    expect(sections(r)).toMatchObject({ judged: true });
  });

  it("is not said of a menu the server sends once and production sends twice in its header", () => {
    const nav = HEADER.match(/<nav>.*<\/nav>/)?.[0] as string;
    const twice = PAGE.replace("</nav>", `</nav>${nav}`);
    const r = check({ raw: twice }, { raw: PAGE, live: twice });
    expect(unsettled(r)).toEqual([]);
  });

  it("is not said of a menu both servers sent whole when a late section repeats 3 of its 10 links", () => {
    const links = Array.from({ length: 10 }, (_, i) => `<a href="/c${i}">Category ${i}</a>`);
    const menu = `<header class="top"><a href="/">Acme</a><nav>${links.join("")}</nav></header>`;
    const tiles = `<section class="tiles"><h2>Shop by category</h2>${links.slice(0, 3).join("")}</section>`;
    const all = menu + tiles + FAQ;
    for (const r of [
      check({ raw: all }, { raw: menu + FAQ, live: all }),
      check({ raw: menu + FAQ, live: all }, { raw: all }),
    ]) {
      expect(unsettled(r)).toHaveLength(1);
      expect(unsettled(r)[0]?.details).toContain("Shop by category (");
      expect(unsettled(r)[0]?.details).not.toContain("Acme");
      expect(sections(r)).toMatchObject({ unsettled: 1 });
    }
  });

  it("names the late tiles, not a header of which only the greeting comes later", () => {
    const links = Array.from({ length: 30 }, (_, i) => `<a href="/c${i}">Category ${i}</a>`);
    const menu = (hi: string) => `<header class="top"><nav>${links.join("")}</nav>${hi}</header>`;
    const tiles = (l: string) => `<section class="tiles"><h2>Shop by category</h2>${l}</section>`;
    const all = menu("<p>Hello, sign in</p>") + tiles(links.slice(0, 4).join("")) + FAQ;
    const r = check({ raw: all }, { raw: menu("") + tiles("") + FAQ, live: all });
    expect(r.status).toBe("warn");
    expect(unsettled(r)[0]?.details).toContain("Shop by category (");
    expect(unsettled(r)[0]?.details).not.toContain("Category 9");
    expect(sections(r)).toMatchObject({ unsettled: 1 });
  });

  it("is not said of the menu when the section that shares its links is a finding already", () => {
    const own = LATE.replace(
      "</section>",
      "<p>New today</p><p>Made to last</p><p>Every day</p></section>",
    );
    const r = check({ raw: HEADER + own + FAQ }, { raw: HEADER + FAQ, live: HEADER + own + FAQ });
    expect(ids(r)[0]).toBe("prod-only:Shop by category");
    expect(unsettled(r)).toEqual([]);
  });

  it("is one finding per page however many there are, and says how many it left out", () => {
    const shelf = (k: number, n: number) =>
      `<section><h2>Shelf number ${"abcdefghijklmnopqrst"[k]}</h2>${cards(n).replaceAll("hoe", `hoe${"abcdefghijklmnopqrst"[k]}`)}</section>`;
    const all = (n: number) => HEADER + Array.from({ length: 20 }, (_, k) => shelf(k, n)).join("");
    const r = check({ raw: all(6) }, { raw: all(1), live: all(6) });
    expect(unsettled(r)).toHaveLength(1);
    expect(unsettled(r)[0]?.summary).toContain("20 section(s)");
    expect(unsettled(r)[0]?.details).toContain("and 10 more");
    expect(sections(r)).toMatchObject({ unsettled: 20 });
  });
});

describe("what the framework adds is not a difference", () => {
  const cases: Array<[keyof typeof SERVER_HTML_RULES, string, string]> = [
    ["comments", PAGE, PAGE.replaceAll("R$ ", "R$ <!-- -->").replace("<ul>", "<!--$--><ul>")],
    ["machinery", PAGE, `${PAGE}<script>self.__STATE__={"a":1}</script><template></template>`],
    [
      "framework-attributes",
      PAGE.replaceAll("<section", `<section hx-get="/x" data-manifest-key="a/B.tsx"`),
      PAGE.replaceAll("<section", `<section data-tsr-x="1"`),
    ],
    [
      "bare-wrappers",
      PAGE,
      `<div id="">${SHELF}</div>`.replace(' id=""', "").replace(SHELF, `<div>${SHELF}</div>`),
    ],
    [
      "generated-ids",
      PAGE.replace("<ul>", `<ul id=":r1:" aria-labelledby="radix-12">`),
      PAGE.replace("<ul>", `<ul id="«r7»" aria-labelledby=":R4:">`),
    ],
    [
      "generated-classes",
      PAGE.replaceAll('"card"', '"css-1x2y3z Card_root__a1B2c"'),
      PAGE.replaceAll('"card"', '"css-9q8w7e Card_root__Zz9y8"'),
    ],
    [
      "asset-names",
      PAGE.replaceAll(".jpg", ".a1b2c3d4.jpg?v=1"),
      PAGE.replaceAll(".jpg", ".ffee0099aa.jpg?v=2"),
    ],
    ["numbers", PAGE, PAGE.replaceAll(",90", ",50").replace("R$ 11", "R$ 1.234")],
  ];

  it("has a case for every rule", () => {
    expect(cases.map((c) => c[0]).sort()).toEqual(Object.keys(SERVER_HTML_RULES).sort());
  });

  it.each(cases)("%s", (rule, prod, cand) => {
    // The wrapper case holds only the shelf: compared with the shelf alone.
    const r = check({ raw: rule === "bare-wrappers" ? SHELF : prod }, { raw: cand });
    expect(r.issues).toEqual([]);
    expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1 });
    const said = (
      r.data?.rules as Array<{ id: string; prod: number; cand: number; what: string }>
    ).find((x) => x.id === rule);
    expect((said?.prod ?? 0) + (said?.cand ?? 0)).toBeGreaterThan(0);
    expect(said?.what).toBe(SERVER_HTML_RULES[rule]);
  });

  it("nor is the order of attributes and classes, how a style is spaced, or the page's own host", () => {
    const a = `<a class="b a" style="color: red; top:0" href="https://example.com/x" disabled>Read more</a>`;
    const b = `<a href="https://candidate.example.com/x" disabled="disabled" style="top:0;color:red;" class="a b">Read more</a>`;
    expect(check({ raw: PAGE + a }, { raw: PAGE + b }).issues).toEqual([]);
  });
});

describe("what is a difference", () => {
  it.each([
    [
      "elements",
      PAGE.replace("<h3>Shoe model a</h3>", "<h4>Shoe model a</h4>"),
      "only on cand: <h4>",
    ],
    ["order", PAGE.replace(HEADER, "") + HEADER, "is at another place"],
    ["classes", PAGE.replace('"faq"', '"faq wide"'), "<section.faq>: +wide"],
    ["attributes", PAGE.replace('href="/bags"', 'href="/other"'), "href prod /bags, cand /other"],
    ["text", PAGE.replace("Questions", "Answers"), 'prod "Questions", cand "Answers"'],
  ])("%s", (kind, cand, example) => {
    const r = check({ raw: PAGE }, { raw: cand });
    expect(r.issues.length).toBe(1);
    expect(r.issues[0]?.details).toContain(`${kind} (`);
    expect(r.issues[0]?.details).toContain(example);
    // The rules are in the finding, so what they hid can be looked for.
    for (const rule of Object.keys(SERVER_HTML_RULES)) expect(r.issues[0]?.details).toContain(rule);
  });

  it("two pages too far apart to line up are said to be, never equal", () => {
    const many = (tag: string) => `<${tag}>x</${tag}>`.repeat(3_000);
    const r = check({ raw: many("p") }, { raw: many("b") });
    expect(r.issues[0]?.summary).toContain("at most 50% of prod's");
    expect(r.issues[0]?.summary).toContain("too different to be lined up");
    expect(r.issues[0]?.inconclusive).toBe(true);
  });
});

describe("when it judges", () => {
  const LAZY = `${HEADER}<div class="skeleton"></div>${FAQ}`;

  /** The headline verdict of a run, with this check in it or not, beside checks that all pass. */
  const verdict = (...of: CheckResult[]) => {
    const { prod, cand } = makePairedPages({});
    const clean = [
      "html-structural-diff",
      "font-parity",
      "meta-seo-parity",
      "http-status-parity",
    ].map(
      (name): CheckResult => ({
        ...{ name, status: "pass", severity: "high", durationMs: 1, summary: "", issues: [] },
        ...{ compared: 1, passed: 1, inconclusive: 0 },
      }),
    );
    const pages = { prodPages: [prod], candPages: [cand] };
    const v = scoreChecks([...clean, ...of], {}, pages).verdict;
    return { status: v.status, score: v.score };
  };
  /** The same page from another framework: other wrappers, tags and classes, everything on the server. */
  const OTHER_STACK = PAGE.replaceAll('class="', 'class="tw-')
    .replaceAll("<ul>", '<ul role="list"><div class="grid">')
    .replaceAll("</ul>", "</div></ul>")
    .replaceAll("<h3>", '<h3 class="t"><b>')
    .replaceAll("</h3>", "</b></h3>");

  it("a correct port to another framework costs no score and does not fail", () => {
    const r = check({ raw: PAGE }, { raw: OTHER_STACK });
    expect(ids(r)).toHaveLength(1);
    expect(r.issues[0]?.id).toContain("server-html:differs:");
    expect(r).toMatchObject({ status: "pass", compared: 1, passed: 1, inconclusive: 0 });
    expect(r.summary).toContain("1 page(s) whose HTML differs otherwise (for information)");
    expect(verdict()).toEqual({ status: "pass", score: 100 });
    expect(verdict(r)).toEqual(verdict());
    // The floor of the two above: the scoring does see this check.
    expect(verdict(check({ raw: PAGE }, { raw: LAZY, live: PAGE }))).toMatchObject({
      status: "fail",
    });
  });

  it("a plain run reports the same and does not change the verdict", () => {
    const r = check({ raw: PAGE }, { raw: LAZY, live: PAGE }, false);
    expect(ids(r)[0]).toBe("prod-only:Best sellers");
    expect(r.issues.length).toBe(2);
    expect(r.issues.every((i) => i.inconclusive && i.severity === "low")).toBe(true);
    expect(r.status).toBe("pass");
    expect(verdict(r)).toEqual(verdict());
    // Nor does one with no server HTML, as a recording from before it existed.
    const none = check({ raw: PAGE }, {}, false);
    expect(none.status).toBe("skipped");
    expect(verdict(none)).toEqual(verdict());
  });

  it("with the contract, a page whose sections could not be judged does not read as right", () => {
    const r = check({ raw: PAGE }, { raw: PAGE, over: { html: "" } });
    expect(r).toMatchObject({ status: "warn", compared: 0, inconclusive: 1 });
    expect(r.issues[0]?.id).toContain("sections-not-judged");
  });

  it("says how much of prod's HTML is the same, 0 to 100, on every page compared", () => {
    const pct = (cand: string) =>
      (check({ raw: PAGE }, { raw: cand }).data?.pages as Array<{ samePct: number }>)[0]?.samePct;
    expect(pct(PAGE)).toBe(100);
    // One node of many is not rounded up to all of them.
    expect(pct(PAGE.replace("Questions", "Answers"))).toBe(98);
    expect(pct("<i>nothing alike</i>")).toBe(0);
    const other = pct(OTHER_STACK) as number;
    expect(other).toBeGreaterThan(20);
    expect(other).toBeLessThan(90);
  });

  it("against a dev server it is inconclusive", () => {
    const over = {
      ...{ url: "http://localhost:5173/", finalUrl: "http://localhost:5173/" },
      html: page(PAGE, '<script src="/@vite/client"></script>'),
    };
    const r = check({ raw: PAGE }, { raw: LAZY, over });
    expect(r.issues.length).toBe(2);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.status).toBe("warn");
  });

  it.each([
    ["a side has no server HTML", {}],
    ["a side's server sent an empty page", { raw: "" }],
  ])("compares nothing, and never passes, when %s", (_, cand) => {
    const r = check({ raw: PAGE }, cand);
    expect(r).toMatchObject({ status: "skipped", compared: 0, inconclusive: 1 });
    expect(r.summary).toContain("nothing compared");
    expect(r.issues).toMatchObject([{ inconclusive: true }]);
  });

  it("a recording keeps the HTML and the setting, and report.json does not carry the HTML", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-server-html-"));
    try {
      const { prod, cand } = makePairedPages({ prodOver: { serverHtml: page(PAGE) } });
      const ctx = { ...makeContext({ prodPages: [prod], candPages: [cand] }), keepRendering: true };
      saveCheckContext(join(dir, "rec"), ctx, { prodUrl: prod.url, candUrl: cand.url });
      saveFetchLog(join(dir, "rec"), { formatVersion: 1, entries: [] });
      const back = loadCheckContext(join(dir, "rec")).ctx;
      expect(back.keepRendering).toBe(true);
      expect(back.prodPages[0]?.serverHtml).toBe(page(PAGE));
      writeRunReportJson(dir, { flowCaptures: [{ pages: [prod] } as unknown as FlowCapture] });
      const report = readFileSync(join(dir, "report.json"), "utf8");
      expect(report).toContain(prod.url);
      expect(report).not.toContain("Best sellers");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the setting from the migration, and only from one", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-server-html-"));
    try {
      expect(keepsRendering(dir)).toBe(false);
      const put = (contract: object) =>
        writeFileSync(join(dir, "migration.json"), JSON.stringify({ autonomy: { contract } }));
      put({});
      expect(keepsRendering(dir)).toBe(true);
      put({ rendering: "free" });
      expect(keepsRendering(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

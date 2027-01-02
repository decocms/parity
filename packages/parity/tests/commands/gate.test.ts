import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BASELINE_FILE,
  type GateBaseline,
  type GateCell,
  type GateEntry,
  type GateObservation,
  type GateReport,
  type ObserveContext,
  gateBrief,
  gateCommand,
  gateErrors,
  gateKey,
  judgeGate,
  observe,
  readBaseline,
  updateRefusal,
  writeBaseline,
} from "../../src/commands/gate.ts";
import { SHORT_MAX } from "../../src/commands/short-output.ts";
import type { OpenCompareReport, OpenComparison } from "../../src/migrate/open-states-compare.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { contentPoint, overlayPoint } from "../helpers/make-click-probe.ts";
import { makeContext } from "../helpers/make-context.ts";
import { content, deferred, probe, section } from "../helpers/make-first-viewport.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const entry = (o: Partial<GateEntry> = {}): GateEntry => ({
  status: 200,
  htmlBytes: 100_000,
  content: null,
  errors: [],
  pageHeight: 5000,
  interactive: 120,
  viewportInteractive: null,
  ssrSections: ["Header", "Hero"],
  deferredSections: [],
  blockedShare: 0,
  jsBytes: null,
  weightDev: null,
  scroll: null,
  ...o,
});
const obs = (e: GateEntry | null, over: Partial<GateObservation> = {}): GateObservation => ({
  key: gateKey("/", "mobile"),
  path: "/",
  viewport: "mobile",
  entry: e,
  ...(e ? {} : { unjudged: "cold" }),
  ...over,
});
const baseline = (e: GateEntry = entry(), key = gateKey("/", "mobile")): GateBaseline => ({
  formatVersion: 1,
  entries: { [key]: e },
});
const judge = (
  cur: Partial<GateEntry>,
  base: Partial<GateEntry> = {},
  golden?: Record<string, number>,
) =>
  judgeGate({
    observations: [obs(entry(cur))],
    baseline: baseline(entry(base)),
    goldenHeights: golden,
  });
const crash = (section: string) => ({
  cls: "section-crash" as const,
  key: `section-crash:${section}`,
  text: "",
});

describe("judgeGate: each regression kind blocks (exit 1)", () => {
  it.each([
    ["status 2xx -> 5xx", { status: 500 }, /status 200 -> 500/],
    ["no answer where it answered", { status: 0 }, /no answer where the baseline answered 200/],
    ["a new section crash", { errors: [crash("ProductShelf")] }, /new section-crash: ProductShelf/],
    ["server HTML collapsed", { htmlBytes: 20_000 }, /server HTML 98 KB -> 20 KB/],
    ["a page 500 px shorter", { pageHeight: 4500 }, /page height 5000 -> 4500 px \(-500\)/],
    ["interactive elements dropped", { interactive: 90 }, /interactive elements 120 -> 90/],
    [
      "a server-rendered first-viewport section is now deferred",
      { ssrSections: ["Header"], deferredSections: ["Hero"] },
      /Hero was server-rendered, now deferred/,
    ],
    ["a click-blocking overlay appeared", { blockedShare: 0.6 }, /overlay now blocks 60%/],
  ])("%s", (_n, cur, re) => {
    const r = judge(cur);
    expect(r.cells[0]).toMatchObject({ verdict: "regressed", baselined: true });
    expect(r.cells[0]?.reason).toMatch(re);
    expect(r).toMatchObject({ exit: 1, counts: { compared: 1, regressed: 1, unchanged: 0 } });
    expect(r.summary).toBe("1 compared, 0 unchanged, 1 regressed");
  });
});

describe("judgeGate: false positives stay quiet", () => {
  it("an uncaught error the baseline has on another page is said, not blocked; any other new one still is", () => {
    const thrown = (key: string, script: string | null = "/assets/cart.js") => ({
      cls: "uncaught" as const,
      key: `uncaught:${key}`,
      text: "",
      ...(script ? { script } : {}),
    });
    const at = (errors: GateEntry["errors"], pdp: GateEntry["errors"]) =>
      judgeGate({
        observations: [obs(entry({ errors }))],
        baseline: {
          formatVersion: 1,
          entries: {
            [gateKey("/", "mobile")]: entry(),
            [gateKey("/p", "mobile")]: entry({ errors: pdp }),
          },
        },
      });
    const race = at([thrown("cart is not ready")], [thrown("cart is not ready")]);
    expect(race).toMatchObject({ exit: 0, cells: [{ verdict: "unchanged" }] });
    expect(race.cells[0]?.reason).toContain("the baseline has it on /p::mobile");
    const both = at(
      [thrown("cart is not ready"), thrown("x is undefined")],
      [thrown("cart is not ready")],
    );
    expect(both.exit).toBe(1);
    expect(both.cells[0]?.reason).toBe("new uncaught: x is undefined");
    // A generic message from another script is another defect, and so is one whose script is not known.
    const generic = "x is not a function";
    expect(at([thrown(generic, "/assets/menu.js")], [thrown(generic)]).exit).toBe(1);
    expect(at([thrown(generic, null)], [thrown(generic, null)]).exit).toBe(1);
    // A section that crashes here is this page's defect, wherever else it already crashed.
    expect(at([crash("Shelf")], [crash("Shelf")]).exit).toBe(1);
  });
  it("height within tolerance (4%) and under the pixel floor", () => {
    expect(judge({ pageHeight: 5200 }).cells[0]?.verdict).toBe("unchanged");
    expect(judge({ pageHeight: 950 }, { pageHeight: 1000 }).cells[0]?.verdict).toBe("unchanged");
  });
  it("height moving toward prod with --golden is an improvement, away from it a regression", () => {
    const g = { [gateKey("/", "mobile")]: 4000 };
    expect(judge({ pageHeight: 4400 }, {}, g).cells[0]).toMatchObject({ verdict: "improved" });
    expect(judge({ pageHeight: 4400 }, {}, g).cells[0]?.reason).toMatch(/toward prod's 4000/);
    expect(judge({ pageHeight: 5600 }, {}, g).cells[0]?.reason).toMatch(/away from prod's 4000/);
    expect(judge({ pageHeight: 5600 }, {}, g).exit).toBe(1);
    // Taller without prod to say which way is better: only "different from accepted".
    expect(judge({ pageHeight: 5600 }).cells[0]?.verdict).toBe("regressed");
  });
  it("losing controls prod never had is an improvement with --golden, down to prod's own count", () => {
    const on = (interactive: number, prod?: number) =>
      judgeGate({
        observations: [obs(entry({ interactive }))],
        baseline: baseline(entry({ interactive: 130 })),
        ...(prod ? { goldenInteractive: { [gateKey("/", "mobile")]: prod } } : {}),
      });
    expect(on(106, 110).cells[0]).toMatchObject({ verdict: "improved" });
    expect(on(106, 110).cells[0]?.reason).toMatch(/130 -> 106, toward prod's 110/);
    // Under prod's count something prod has is gone too, however close to it the page came.
    expect(on(95, 110)).toMatchObject({ exit: 1 });
    expect(on(95, 110).cells[0]?.reason).toMatch(/130 -> 95, below prod's 110/);
    expect(on(106, 180).exit).toBe(1);
    expect(on(106).exit).toBe(1);
    // Near prod on both sides: ten controls lost, and further from prod than before.
    const past = judgeGate({
      observations: [obs(entry({ interactive: 100 }))],
      baseline: baseline(entry({ interactive: 115 })),
      goldenInteractive: { [gateKey("/", "mobile")]: 110 },
    });
    expect(past).toMatchObject({ exit: 1 });
    expect(past.cells[0]?.reason).toMatch(/115 -> 100, away from prod's 110/);
  });
  it("server HTML that shrinks to prod's size is an improvement with --golden, a collapse is not", () => {
    const on = (now: number, prod?: number, was = 474_000) =>
      judgeGate({
        observations: [obs(entry({ htmlBytes: now }))],
        baseline: baseline(entry({ htmlBytes: was })),
        ...(prod ? { goldenHtml: { [gateKey("/", "mobile")]: prod } } : {}),
      });
    expect(on(180_000, 197_000).cells[0]).toMatchObject({ verdict: "improved" });
    expect(on(180_000, 197_000).cells[0]?.reason).toMatch(/toward prod's 192 KB/);
    // Nearer to prod than the baseline was, and still an empty page.
    expect(on(20_000, 197_000)).toMatchObject({ exit: 1 });
    expect(on(20_000, 197_000).cells[0]?.reason).toMatch(/463 KB -> 20 KB, prod has 192 KB/);
    // At half of prod, but the baseline was already prod's size: that half was lost.
    expect(on(52_000, 100_000, 106_000).exit).toBe(1);
    expect(on(180_000).exit).toBe(1);
  });
  it("server HTML is judged by the content prod sends, when both sides were read", () => {
    const header = ["Menu", "/new", "/sale", "/login"];
    // Every document here is its header, and one section with the rest.
    const doc = (all: string[]) => [
      { name: "header", items: all.filter((x) => header.includes(x)) },
      { name: "Carousel", items: all.filter((x) => !header.includes(x)) },
    ];
    // Prod sends a carousel's heading and link and defers its products.
    const carousel = ["Gift guide", "/gift-guide", "See all"];
    const products = Array.from({ length: 40 }, (_, i) => `/product-${i}`);
    const on = (
      now: string[] | null,
      bytes = 180_000,
      o: { prod?: string[][]; was?: string[] } = {},
    ) =>
      judgeGate({
        observations: [obs(entry({ htmlBytes: bytes, content: now && doc(now) }))],
        baseline: baseline(
          entry({
            htmlBytes: 474_000,
            content: doc(o.was ?? [...header, ...carousel, ...products]),
          }),
        ),
        goldenHtml: { [gateKey("/", "mobile")]: 197_000 },
        goldenContent: { [gateKey("/", "mobile")]: o.prod ?? [header, carousel] },
      });
    // The products prod defers are no loss, and under half of prod's size is still better.
    for (const bytes of [180_000, 60_000]) {
      const same = on([...header, ...carousel], bytes);
      expect(same).toMatchObject({ exit: 0 });
      expect(same.cells[0]?.reason).toMatch(/with the content prod sends/);
      expect(same.cells[0]?.judgedOn).toContain("server-content");
    }
    // The whole carousel deferred: prod's size, not prod's content. Same when hardly any byte went.
    for (const bytes of [180_000, 470_000]) {
      const cut = on(header, bytes);
      expect(cut).toMatchObject({ exit: 1 });
      expect(cut.cells[0]?.reason).toMatch(/3 texts and links prod's sends: "Gift guide"/);
    }
    // What the baseline never had is not this change's doing.
    expect(on(header, 180_000, { was: [...header, ...products] }).exit).toBe(0);
    // Too little in common to say nothing was lost: the size decides, and says what it did not see.
    const thin = { prod: [header, products.map((p) => `${p}-other`)], was: header };
    expect(on(header, 180_000, thin).cells[0]?.reason).toMatch(/content not compared/);
    expect(on(header, 20_000, thin).exit).toBe(1);
    expect(on(null).cells[0]?.judgedOn).not.toContain("server-content");
    expect(on(null, 20_000).exit).toBe(1);
    // Nothing collapsed, so no other rule would say that this one did not run.
    const unread = on(null, 400_000);
    expect(unread).toMatchObject({ exit: 0 });
    expect(unread.cells[0]?.reason).toMatch(/not compared: it was not read on this run/);
    expect(on(header, 470_000, thin).cells[0]?.reason).toMatch(/holds too little of prod's/);
  });
  it("lost content is looked for in its own section, whatever the rest of the page did", () => {
    const menu = ["Menu", "/new", "/sale", "/gift-guide", "/login"];
    const gifts = ["Gift guide", "/gift-guide", "See all"];
    const shelf = (n: number) => Array.from({ length: 20 }, (_, i) => `/p-${n + i}`);
    const doc = (o: { gifts?: string[] | null; n?: number; more?: string[] }) => [
      { name: "header", items: menu },
      ...(o.gifts === null ? [] : [{ name: "Gifts", items: o.gifts ?? gifts }]),
      { name: "Shelf", items: ["Best sellers", ...shelf(o.n ?? 0)] },
      { name: "", items: o.more ?? [] },
    ];
    const on = (was: Parameters<typeof doc>[0], now: Parameters<typeof doc>[0], prod = gifts) =>
      judgeGate({
        observations: [obs(entry({ content: doc(now) }))],
        baseline: baseline(entry({ content: doc(was) })),
        goldenContent: { [gateKey("/", "mobile")]: [menu, prod, ["Best sellers"]] },
      });
    // Two of three gone while the shelf rotates: twenty new links elsewhere replace nothing here.
    const cut = on({}, { gifts: ["See all"], n: 100 });
    expect(cut).toMatchObject({ exit: 1 });
    expect(cut.cells[0]?.reason).toMatch(/2 texts and links prod's sends: "Gift guide"/);
    // The whole section gone: its link is still in the menu, and was sent here too.
    expect(on({}, { gifts: null, n: 100 }).cells[0]?.reason).toMatch(/3 texts and links/);
    // Another campaign in the same place, all of it new.
    const other = on({}, { gifts: ["Summer", "/summer", "View all"] });
    expect(other).toMatchObject({ exit: 0 });
    expect(other.cells[0]?.reason).toMatch(/not compared: Gifts holds other content now/);
    // Moved out of its section, and still on the page.
    expect(on({}, { gifts: [], more: gifts }).exit).toBe(0);
    // Prod defers a section whose links its menu sends too: what left is not something prod sends there.
    const tiles = ["/new", "/sale", "/login", "Tiles"];
    expect(on({ gifts: tiles }, { gifts: [] }, []).exit).toBe(0);
  });
  it("repeated sections are paired by what they hold, not by the n-th of their name", () => {
    const menu = ["Menu", "/login"];
    const items = (p: string, n: number) => Array.from({ length: 20 }, (_, i) => `/${p}-${n + i}`);
    const news = ["New in", "/new-in", "See all"];
    const best = ["Best sellers", "/best-sellers", "See all"];
    const shelf = (head: string[], p: string, n = 0) => ({
      name: "ProductShelf",
      items: [...head, ...items(p, n)],
    });
    const page = (...shelves: { name: string; items: string[] }[]) => [
      { name: "header", items: menu },
      ...shelves,
      { name: "", items: [] },
    ];
    const was = page(shelf(news, "n"), shelf(best, "b"));
    const on = (now: ReturnType<typeof page>) =>
      judgeGate({
        observations: [obs(entry({ content: now }))],
        baseline: baseline(entry({ content: was })),
        goldenContent: { [gateKey("/", "mobile")]: [menu, news, best] },
      });
    // The first shelf no longer server-rendered, the second's products rotated: one shelf fewer, and its heading lost.
    const cut = on(page(shelf(best, "b", 100)));
    expect(cut).toMatchObject({ exit: 1 });
    expect(cut.cells[0]?.reason).toMatch(/"New in"/);
    expect(cut.cells[0]?.reason).not.toMatch(/"Best sellers"/);
    // Same when a section came above them in its place.
    expect(on(page({ name: "Banner", items: ["Sale"] }, shelf(best, "b", 100))).exit).toBe(1);
    // Nothing lost: both rotated, both swapped, or both.
    for (const now of [
      page(shelf(news, "n", 100), shelf(best, "b", 100)),
      page(shelf(best, "b"), shelf(news, "n")),
      page(shelf(best, "b", 100), shelf(news, "n", 100)),
    ])
      expect(on(now)).toMatchObject({ exit: 0 });
  });
  it("a shelf with other products, a stock label and another host are not lost content", () => {
    const shelf = (n: number) => [
      "Best sellers",
      ...Array.from({ length: 8 }, (_, i) => `/p-${n + i}`),
    ];
    const on = (was: string[], now: string[]) =>
      judgeGate({
        observations: [obs(entry({ content: [{ name: "Shelf", items: now }] }))],
        baseline: baseline(entry({ content: [{ name: "Shelf", items: was }] })),
        goldenContent: { [gateKey("/", "mobile")]: [shelf(0)] },
      });
    expect(on(shelf(0), shelf(0)).cells[0]).toMatchObject({ verdict: "unchanged" });
    expect(on(shelf(0), shelf(100)).exit).toBe(0);
    expect(on(shelf(0), shelf(0).slice(0, 8)).exit).toBe(0);
    // Gone and nothing in its place.
    expect(on(shelf(0), ["Best sellers"]).exit).toBe(1);
    const read = (host: string, price: string) =>
      observe(
        "/",
        "mobile",
        makePageCapture({
          url: `https://${host}/`,
          finalUrl: `https://${host}/`,
          serverHtml: `<body><a href="https://${host}/p-1">Shoe</a><p>R$ ${price} today</p></body>`,
        }),
        { candUrl: `https://${host}` },
      ).entry?.content;
    expect(read("cand.example.com", "10,90")).toEqual([
      { name: "a", items: ["/p-1", "Shoe"] },
      { name: "p", items: ["R$ # today"] },
      { name: "", items: [] },
    ]);
    expect(read("www.example.com", "7,50")).toEqual(read("cand.example.com", "10,90"));
  });
  it("an error the baseline already had is not new; its resolution is an improvement", () => {
    const had = { errors: [crash("Shelf")] };
    expect(judge(had, had).cells[0]?.verdict).toBe("unchanged");
    expect(judge({}, had).cells[0]).toMatchObject({ verdict: "improved" });
  });
  it("more interactive elements, and a drop under the floor, are fine", () => {
    expect(judge({ interactive: 400 }).cells[0]?.verdict).toBe("unchanged");
    expect(judge({ interactive: 8 }, { interactive: 10 }).cells[0]?.verdict).toBe("unchanged");
  });
  it("a section that disappears from the first viewport is not 'now deferred'", () => {
    expect(judge({ ssrSections: ["Header"], deferredSections: [] }).cells[0]?.verdict).toBe(
      "unchanged",
    );
  });
  it("a baseline that already had the overlay is not a new one", () => {
    expect(judge({ blockedShare: 0.6 }, { blockedShare: 0.6 }).cells[0]?.verdict).toBe("unchanged");
  });
  it("a missing probe skips that rule, and judgedOn says so", () => {
    const c = judge({
      pageHeight: null,
      interactive: null,
      ssrSections: null,
      deferredSections: null,
      blockedShare: null,
      htmlBytes: null,
    }).cells[0];
    expect(c?.judgedOn).toEqual(["status", "errors"]);
  });
});

describe("judgeGate: no baseline, new pages, unjudgeable", () => {
  it("a new page is judged only on absolute signals and said to have no baseline", () => {
    const ok = judgeGate({
      observations: [obs(entry())],
      baseline: baseline(entry(), "/other::mobile"),
    });
    expect(ok.cells[0]).toMatchObject({ verdict: "new", baselined: false });
    // ...and a first-run pass is not one:
    expect(ok.exit).toBe(2);
    expect(ok.summary).toMatch(/^nothing compared: no page has a baseline entry/);
    const bad = judgeGate({
      observations: [obs(entry({ status: 500 }))],
      baseline: baseline(entry(), "/other::mobile"),
    });
    expect(bad.cells[0]?.verdict).toBe("regressed");
    expect(bad.exit).toBe(1);
    const sc = judgeGate({
      observations: [obs(entry({ errors: [crash("X")] }))],
      baseline: baseline(entry(), "/other::mobile"),
    });
    expect(sc.cells[0]?.reason).toMatch(/new page: section-crash X \(no baseline\)/);
  });
  it("no baseline at all -> exit 2 'nothing compared: no baseline'", () => {
    const r = judgeGate({ observations: [obs(entry())], baseline: null });
    expect(r.exit).toBe(2);
    expect(r.summary).toMatch(/^nothing compared: no baseline/);
  });
  it("no pages -> exit 2", () => {
    expect(judgeGate({ observations: [], baseline: baseline() })).toMatchObject({ exit: 2 });
  });
  it("a cold/degraded page is inconclusive, never regressed and never a pass", () => {
    const r = judgeGate({ observations: [obs(null)], baseline: baseline() });
    expect(r.cells[0]).toMatchObject({ verdict: "inconclusive", reason: "cold" });
    expect(r.exit).toBe(2);
    expect(r.summary).toMatch(/every page was inconclusive/);
  });
  it("one inconclusive among passes is exit 2; a regression still wins with exit 1", () => {
    const two = [obs(entry()), obs(null, { key: gateKey("/b", "mobile"), path: "/b" })];
    const b: GateBaseline = {
      formatVersion: 1,
      entries: { ...baseline().entries, [gateKey("/b", "mobile")]: entry() },
    };
    expect(judgeGate({ observations: two, baseline: b })).toMatchObject({
      exit: 2,
      counts: { compared: 1, unchanged: 1, inconclusive: 1 },
    });
    const withReg = [obs(entry({ status: 500 })), two[1] as GateObservation];
    expect(judgeGate({ observations: withReg, baseline: b }).exit).toBe(1);
  });
  it("all unchanged, compared > 0 -> exit 0 with the count in the summary", () => {
    const r = judge({});
    expect(r).toMatchObject({ exit: 0, summary: "1 compared, 1 unchanged, 0 regressed" });
  });
});

describe("--update-baseline refusal and the baseline file", () => {
  it("refuses while any page is unjudgeable and names it", () => {
    expect(updateRefusal([obs(entry()), obs(null, { key: "/b::mobile" })])).toEqual([
      "/b::mobile: cold",
    ]);
    expect(updateRefusal([])).toEqual(["no pages were observed"]);
    expect(updateRefusal([obs(entry())])).toEqual([]);
  });
  it("round-trips, and a second write merges instead of dropping untouched keys", () => {
    const d = makeTmpDir();
    try {
      writeBaseline(d.path, "http://localhost:3000", { "/::mobile": entry() }, null);
      const first = readBaseline(d.path);
      expect("baseline" in first && first.baseline.entries["/::mobile"]).toEqual(entry());
      writeBaseline(
        d.path,
        "http://localhost:3000",
        { "/b::mobile": entry({ pageHeight: 10 }) },
        "baseline" in first ? first.baseline : null,
      );
      const second = readBaseline(d.path);
      expect("baseline" in second && Object.keys(second.baseline.entries).sort()).toEqual([
        "/::mobile",
        "/b::mobile",
      ]);
    } finally {
      d.cleanup();
    }
  });
  it("loads an older/partial file: missing fields become 'not measured', not values", () => {
    const d = makeTmpDir();
    try {
      writeFileSync(
        join(d.path, BASELINE_FILE),
        JSON.stringify({
          entries: { "/::mobile": { status: 200, pageHeight: 5000, legacyField: 1 } },
        }),
      );
      const r = readBaseline(d.path);
      expect("baseline" in r && r.baseline.entries["/::mobile"]).toEqual({
        status: 200,
        htmlBytes: null,
        content: null,
        errors: [],
        pageHeight: 5000,
        interactive: null,
        viewportInteractive: null,
        ssrSections: null,
        deferredSections: null,
        blockedShare: null,
        jsBytes: null,
        weightDev: null,
        scroll: null,
      });
      // judged on what it has: status, errors, height. A 500px drop is still caught.
      const j = judgeGate({
        observations: [obs(entry({ pageHeight: 4400 }))],
        baseline: "baseline" in r ? r.baseline : null,
      });
      expect(j.cells[0]).toMatchObject({
        verdict: "regressed",
        judgedOn: ["status", "errors", "height"],
      });
    } finally {
      d.cleanup();
    }
  });
  it("missing is distinguished from unreadable and from a future format", () => {
    const d = makeTmpDir();
    try {
      expect(readBaseline(d.path)).toEqual({ missing: true });
      writeFileSync(join(d.path, BASELINE_FILE), "{ not json");
      expect(readBaseline(d.path)).toHaveProperty("error");
      writeFileSync(
        join(d.path, BASELINE_FILE),
        JSON.stringify({ formatVersion: 99, entries: {} }),
      );
      expect(readBaseline(d.path)).toMatchObject({
        error: expect.stringMatching(/newer than this parity/),
      });
    } finally {
      d.cleanup();
    }
  });
});

describe("gateErrors: the classifier's keys, third parties and noise", () => {
  const E = (text: string, location?: string) => ({
    type: "error" as const,
    text,
    ...(location ? { location } : {}),
  });
  const page = "https://shop.example.com/";
  it("an uncaught error names its script, the same one after a rebuild moved its hash and line", () => {
    const script = (at: string) =>
      gateErrors([E("cart is not ready", `at f (https://shop.example.com${at})`)], page)[0]?.script;
    expect(script("/assets/cart-Bx3kQ9_z.js:1:20")).toBe("/assets/cart.js");
    expect(script("/assets/cart-9aZ-k2Lm.js?v=2:7:1")).toBe("/assets/cart.js");
    expect(script("/assets/menu-Bx3kQ9_z.js:1:20")).toBe("/assets/menu.js");
    // Next.js: 16 hexadecimal characters, after a dash or a dot.
    for (const hash of ["1a2b3c4d5e6f7a8b", "8b7a6f5e4d3c2b1a"]) {
      const chunk = "/_next/static/chunks/";
      expect(script(`${chunk}webpack-${hash}.js:1:20`)).toBe(`${chunk}webpack.js`);
      expect(script(`${chunk}cart.${hash}.js:1:20`)).toBe(`${chunk}cart.js`);
    }
    // A last word of eight letters is a name, not a hash.
    expect(script("/assets/shop-products.js:1:1")).toBe("/assets/shop-products.js");
    expect(script("/assets/shop-checkout.js:1:1")).toBe("/assets/shop-checkout.js");
  });
  it("one message thrown by two scripts is two errors, whichever comes first", () => {
    const from = (f: string) =>
      E("x is not a function", `at f (https://shop.example.com/assets/${f}.js:1:2)`);
    const known = gateErrors([from("cart")], page);
    expect(known).toHaveLength(1);
    for (const order of [
      ["cart", "menu"],
      ["menu", "cart"],
    ]) {
      const errors = gateErrors(order.map(from), page);
      expect(errors.map((e) => e.script).sort()).toEqual(["/assets/cart.js", "/assets/menu.js"]);
      const r = judgeGate({
        observations: [obs(entry({ errors }))],
        baseline: {
          formatVersion: 1,
          entries: {
            [gateKey("/", "mobile")]: entry(),
            [gateKey("/p", "mobile")]: entry({ errors: known }),
          },
        },
      });
      expect(r.exit).toBe(1);
      expect(r.cells[0]?.reason).toContain("new uncaught: x is not a function");
    }
  });
  it("a section crash is keyed by the section, so a moved line number is the same defect", () => {
    const a = gateErrors(
      [E('Section "site/sections/Shelf.tsx" crashed: boom at X (a.js:10:5)')],
      page,
    );
    const b = gateErrors(
      [E('Section "site/sections/Shelf.tsx" crashed: boom at X (a.js:99:7)')],
      page,
    );
    expect(a.map((e) => e.key)).toEqual(["section-crash:site/sections/Shelf.tsx"]);
    expect(b[0]?.key).toBe(a[0]?.key);
  });
  it("hydration and uncaught exceptions block; an app's own console.error does not", () => {
    const r = gateErrors(
      [
        E("Hydration failed because the server rendered HTML didn't match"),
        E(
          "Cannot read properties of undefined (reading 'x')",
          "at render (https://shop.example.com/a.js:1:2)",
        ),
        E("Something the app logged"),
        E("Failed to load resource: the server responded with a status of 404 ()"),
      ],
      page,
    );
    expect(r.map((e) => e.cls).sort()).toEqual(["hydration", "uncaught"]);
  });
  it("a third-party error, a measurement failure and an ignored pattern are dropped", () => {
    expect(
      gateErrors(
        [
          E("Cannot read properties of undefined", "at t (https://cdn.tracker.net/t.js:1:2)"),
          E("[capture-timeout] capturePage exceeded 70000ms"),
          E('Section "A" crashed: ignored-noise'),
        ],
        page,
        ["ignored-noise"],
      ),
    ).toEqual([]);
    // the same crash on the first-party host is kept:
    expect(
      gateErrors([E("Boom", "at t (https://static.example.com/t.js:1:2)")], page),
    ).toHaveLength(1);
  });
});

describe("observe: capture -> entry", () => {
  const ctx: ObserveContext = { candUrl: "http://localhost:3000", primedOk: true };
  const cap = (o = {}) =>
    makePageCapture({
      side: "cand",
      url: "http://localhost:3000/",
      finalUrl: "http://localhost:3000/",
      gateProbe: { pageHeight: 5000, interactive: 120 },
      firstViewport: probe([
        section({ name: "Header" }),
        deferred({ name: "Hero", keys: ["h"], landmark: null }),
      ]),
      clickProbe: {
        viewportWidth: 1,
        viewportHeight: 1,
        points: [contentPoint(), overlayPoint({ coverage: 1 }), contentPoint(), contentPoint()],
      },
      network: [
        {
          url: "http://localhost:3000/",
          method: "GET",
          status: 200,
          resourceType: "document",
          bytes: 90_000,
        } as never,
      ],
      ...o,
    });
  it("reads every signal off the capture", () => {
    expect(observe("/", "mobile", cap(), ctx).entry).toMatchObject({
      status: 200,
      htmlBytes: 90_000,
      pageHeight: 5000,
      interactive: 120,
      ssrSections: ["Header"],
      deferredSections: ["Hero"],
      blockedShare: 0.25,
    });
  });
  it("cold candidate, failed prime, no capture, degraded capture -> unjudged", () => {
    expect(observe("/", "mobile", cap(), { ...ctx, cold: "cold" }).unjudged).toBe("cold");
    expect(observe("/", "mobile", undefined, { ...ctx, primeFailed: true }).unjudged).toMatch(
      /priming load never answered/,
    );
    expect(observe("/", "mobile", undefined, ctx).unjudged).toBe("not captured");
    expect(
      observe("/", "mobile", cap({ candDegraded: "document 10 KB against 90 KB" }), ctx).unjudged,
    ).toMatch(/candidate degraded/);
  });
  it("status 0 after a good prime is an entry (a regression); with no prime it is unjudged", () => {
    expect(observe("/", "mobile", cap({ status: 0 }), ctx).entry?.status).toBe(0);
    expect(
      observe("/", "mobile", cap({ status: 0 }), { ...ctx, primedOk: false }).unjudged,
    ).toMatch(/never answered/);
  });
  it("a probe that did not run leaves its signal null instead of a value", () => {
    const e = observe(
      "/",
      "mobile",
      cap({ gateProbe: undefined, firstViewport: undefined, clickProbe: undefined }),
      ctx,
    ).entry;
    expect(e).toMatchObject({
      pageHeight: null,
      interactive: null,
      ssrSections: null,
      deferredSections: null,
      blockedShare: null,
    });
  });
});

// Every command call writes its full result under the OS temp dir: keep these in one dir the file removes.
const fullOut = makeTmpDir();
beforeAll(() => vi.stubEnv("TMPDIR", fullOut.path));
afterAll(() => {
  vi.unstubAllEnvs();
  fullOut.cleanup();
});

describe("gateCommand: exit codes and JSON shape (browser injected)", () => {
  afterEach(() => vi.restoreAllMocks());
  const run = async (flags: Parameters<typeof gateCommand>[0], observations: GateObservation[]) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s) => void out.push(String(s)));
    vi.spyOn(console, "error").mockImplementation((s) => void out.push(String(s)));
    const capture = vi.fn(async () => ({
      observations,
      primeMs: 5,
      captureMs: 10,
      degraded: false,
    }));
    const code = await gateCommand(
      { cand: "http://localhost:3000", json: true, ...flags },
      { capture },
    );
    return { code, out, capture };
  };

  it("no baseline and no --update-baseline: exit 2 before any capture", async () => {
    const d = makeTmpDir();
    try {
      const r = await run({ dir: d.path, pages: "/" }, [obs(entry())]);
      expect(r.code).toBe(2);
      expect(r.capture).not.toHaveBeenCalled();
      expect(JSON.parse(r.out[0] as string)).toMatchObject({
        exit: 2,
        error: { code: "no_baseline" },
      });
      // Not silent: the log says a gate ran with nothing to compare against.
      const log = readFileSync(join(d.path, "events.jsonl"), "utf8");
      expect(log).toContain('"type":"gate-no-baseline"');
      expect(log).toContain('"baseline":"missing"');
    } finally {
      d.cleanup();
    }
  });

  it("--update-baseline writes, then a clean gate exits 0, a broken one exits 1, with a stable JSON shape", async () => {
    const d = makeTmpDir();
    try {
      expect(
        (await run({ dir: d.path, pages: "/", updateBaseline: true }, [obs(entry())])).code,
      ).toBe(0);
      expect(existsSync(join(d.path, BASELINE_FILE))).toBe(true);
      const ok = await run({ dir: d.path }, [obs(entry())]); // pages come from the baseline
      expect(ok.capture).toHaveBeenCalledWith(
        "http://localhost:3000",
        ["/"],
        ["mobile", "desktop"],
      );
      expect(ok.code).toBe(0);
      const j = JSON.parse(ok.out[0] as string);
      expect(Object.keys(j).sort()).toEqual([
        "cells",
        "counts",
        "degraded",
        "exit",
        "summary",
        "timing",
      ]);
      expect(j.cells[0]).toEqual({
        key: "/::mobile",
        page: "/",
        viewport: "mobile",
        verdict: "unchanged",
        reason: "same as baseline",
        reasons: [],
        baselined: true,
        judgedOn: expect.any(Array),
      });
      expect((await run({ dir: d.path }, [obs(entry({ status: 500 }))])).code).toBe(1);
      expect((await run({ dir: d.path }, [obs(null)])).code).toBe(2);
    } finally {
      d.cleanup();
    }
  });

  it("--update-baseline refuses (exit 2, nothing written) when a page is unjudgeable", async () => {
    const d = makeTmpDir();
    try {
      const r = await run({ dir: d.path, pages: "/", updateBaseline: true }, [obs(null)]);
      expect(r.code).toBe(2);
      expect(JSON.parse(r.out[0] as string)).toMatchObject({
        baselineWritten: false,
        refused: ["/::mobile: cold"],
      });
      expect(existsSync(join(d.path, BASELINE_FILE))).toBe(false);
    } finally {
      d.cleanup();
    }
  });

  it("--only restricts a --pages list; matching none is exit 2; a baseline-derived list takes --only as is", async () => {
    const d = makeTmpDir();
    try {
      await run({ dir: d.path, pages: "/,/b", updateBaseline: true }, [obs(entry())]);
      const a = await run({ dir: d.path, pages: "/,/b", only: "b" }, [obs(entry())]);
      expect(a.capture).toHaveBeenCalledWith(expect.any(String), ["/b"], expect.any(Array));
      expect((await run({ dir: d.path, pages: "/,/b", only: "/zzz" }, [])).code).toBe(2);
      const c = await run({ dir: d.path, only: "/brand-new" }, [obs(entry())]);
      expect(c.capture).toHaveBeenCalledWith(expect.any(String), ["/brand-new"], expect.any(Array));
    } finally {
      d.cleanup();
    }
  });

  it("rejects a bad viewport and a missing --cand with exit 2", async () => {
    expect((await run({ viewports: "phone", pages: "/" }, [])).code).toBe(2);
    expect((await run({ cand: "", pages: "/" }, [])).code).toBe(2);
  });

  it("human output: the verdict and summary first, then the moved cells per viewport", async () => {
    const d = makeTmpDir();
    try {
      await run({ dir: d.path, pages: "/", updateBaseline: true }, [obs(entry())]);
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((s) => void lines.push(String(s)));
      const code = await gateCommand(
        { cand: "http://localhost:3000", dir: d.path },
        {
          capture: async () => ({
            observations: [obs(entry({ pageHeight: 4000 }))],
            primeMs: 0,
            captureMs: 0,
            degraded: false,
          }),
        },
      );
      expect(code).toBe(1);
      const text = lines.join("\n");
      expect(text.split("\n")[0]).toMatch(
        /^gate: exit 1, REGRESSED · 1 compared, 0 unchanged, 1 regressed/,
      );
      expect(text).toMatch(/mobile: 1 regressed\n {2}REGRESSED \/: page height 5000 -> 4000/);
      expect(text).toMatch(/full result: .*gate-.*\.json \(or --json\)$/);
    } finally {
      d.cleanup();
    }
  });
});

describe("gateCommand: what opens on the gated pages (#908)", () => {
  afterEach(() => vi.restoreAllMocks());
  const result = (verdict: OpenComparison["verdict"]): OpenComparison => ({
    id: "menu-abrir-menu",
    kind: "menu",
    label: "Abrir menu",
    viewport: "mobile",
    page: "/",
    verdict,
    differences: verdict === "differs" ? ["3 link(s) of production missing"] : [],
  });
  const report = (verdict: OpenComparison["verdict"]): OpenCompareReport => ({
    version: 1,
    comparedAt: "t",
    cand: "http://localhost:3000",
    recordedAt: "t",
    results: [result(verdict)],
    counts: { same: 0, differs: 0, inconclusive: 0, [verdict]: 1 },
  });

  it("compares the openings of the gated pages' rows; only one that was the same at the baseline blocks", async () => {
    const d = makeTmpDir();
    try {
      const golden = join(d.path, "golden");
      const prodPages = (["mobile", "desktop"] as const).map((viewport) =>
        makePageCapture({ url: "https://example.com/", pass: "visual", pairKey: "/", viewport }),
      );
      saveCheckContext(golden, makeContext({ prodPages, viewports: ["mobile", "desktop"] }), {
        prodUrl: "https://example.com",
        candUrl: "https://example.com",
      });
      saveFetchLog(golden, { formatVersion: 1, entries: [] });
      writeFileSync(
        join(d.path, "migration-plan.json"),
        JSON.stringify({
          url: "https://example.com/",
          pages: [{ path: "/", kind: "home", status: "pending", components: ["side-drawer"] }],
          components: [
            { name: "side-drawer", opens: [{ id: "menu-abrir-menu", as: "panel" }] },
            { name: "footer", opens: [{ id: "footer-faq", as: "part" }] },
          ],
        }),
      );
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const asked: string[][] = [];
      const gate = (verdict: OpenComparison["verdict"], more: Record<string, unknown> = {}) =>
        gateCommand(
          { cand: "http://localhost:3000", json: true, dir: d.path, golden, pages: "/", ...more },
          {
            capture: async () => ({
              observations: [obs(entry())],
              primeMs: 0,
              captureMs: 0,
              degraded: false,
            }),
            openStates: async (o) => {
              asked.push(o.ids ?? []);
              return report(verdict);
            },
          },
        );
      // Not ported yet at the baseline: it differs, it is said, it does not block.
      expect(await gate("differs", { updateBaseline: true })).toBe(0);
      expect(asked[0]).toEqual(["menu-abrir-menu"]); // only the gated page's rows
      expect(await gate("differs")).toBe(0);
      // Ported and accepted, then broken: a regression.
      expect(await gate("same", { updateBaseline: true })).toBe(0);
      expect(await gate("inconclusive")).toBe(1);
      expect(await gate("differs")).toBe(1);
      expect(await gate("same")).toBe(0);
    } finally {
      d.cleanup();
    }
  });

  it("a gate with no opening on its pages opens nothing", async () => {
    const d = makeTmpDir();
    try {
      const open = vi.fn();
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await gateCommand(
        {
          cand: "http://localhost:3000",
          json: true,
          dir: d.path,
          pages: "/",
          updateBaseline: true,
        },
        {
          capture: async () => ({
            observations: [obs(entry())],
            primeMs: 0,
            captureMs: 0,
            degraded: false,
          }),
          openStates: open,
        },
      );
      expect(open).not.toHaveBeenCalled();
    } finally {
      d.cleanup();
    }
  });
});

describe("the baseline file is JSON a human can read", () => {
  it("is pretty-printed and carries the format version", () => {
    const d = makeTmpDir();
    try {
      const f = writeBaseline(d.path, "http://x", { "/::mobile": entry() }, null);
      expect(JSON.parse(readFileSync(f, "utf8")).formatVersion).toBe(1);
    } finally {
      d.cleanup();
    }
  });
});

describe("judgeGate: pages that append content on scroll", () => {
  const sc = (
    stoppedBy: "end" | "cap" | "depth" | "budget",
    stopHeight = 9100,
    stopInteractive: number | null = 400,
    grew = true,
    depth: number | null = null,
  ) => ({ grew, stoppedBy, stopHeight, stopInteractive, depth });
  const cell = (cur: Partial<GateEntry>, base: Partial<GateEntry>) =>
    judgeGate({
      observations: [obs(entry(cur))],
      baseline: baseline(entry(base)),
    });

  // The measured case: the same unchanged candidate, two runs, numbers that moved with the batch count.
  const measured: Array<[string, Partial<GateEntry>, Partial<GateEntry>]> = [
    [
      "search mobile: page height 15102 -> 28498",
      { pageHeight: 15102, interactive: 900, scroll: sc("cap") },
      { pageHeight: 28498, interactive: 1700, scroll: sc("cap") },
    ],
    [
      "listing mobile: interactive elements 876 -> 710",
      { pageHeight: 9000, interactive: 876, scroll: sc("cap") },
      { pageHeight: 9000, interactive: 710, scroll: sc("cap") },
    ],
    [
      "listing desktop: 13833 -> 23079 px (an 'improvement')",
      { pageHeight: 13833, interactive: 700, scroll: sc("cap") },
      { pageHeight: 23079, interactive: 700, scroll: sc("cap") },
    ],
  ];
  it.each(measured)(
    "%s: both stopped at the cap, so the bounded snapshot is compared and is the same: unchanged",
    (_n, base, cur) => {
      const r = cell(cur, base);
      expect(r.cells[0]).toMatchObject({ verdict: "unchanged" });
      expect(r.cells[0]?.judgedOn).toEqual(expect.arrayContaining(["height", "interactive"]));
      expect(r).toMatchObject({ exit: 0, counts: { regressed: 0, improved: 0 } });
    },
  );

  it("search desktop: interactive 1204 -> 572 and height 13881 -> 4481 with a different stop is inconclusive, never regressed", () => {
    const r = cell(
      { pageHeight: 4481, interactive: 572, scroll: sc("end", 4481, 572) },
      { pageHeight: 13881, interactive: 1204, scroll: sc("cap", 13881, 1204) },
    );
    expect(r.cells[0]?.verdict).toBe("inconclusive");
    expect(r.cells[0]?.reason).toMatch(/interactive and height not judged/);
    expect(r.cells[0]?.reason).toMatch(
      /baseline read at the end of the page, grew, stopped by cap, now read at the end of the page, grew, stopped by end/,
    );
    // A cell that compared only status/errors is not a compared cell, and the summary does not pass.
    expect(r.counts).toMatchObject({ compared: 0, regressed: 0, inconclusive: 1 });
    expect(r.exit).toBe(2);
    expect(r.summary).toMatch(/^nothing compared: every page was inconclusive/);
  });

  it("the whole measured set: no cell is regressed, and the verdict does not print a pass", () => {
    const obsAll = [
      ...measured.map(([n, , cur], i) =>
        obs(entry(cur), { key: gateKey(`/p${i}`, "mobile"), path: `/p${i}` }),
      ),
      obs(entry({ pageHeight: 4481, interactive: 572, scroll: sc("end", 4481, 572) }), {
        key: gateKey("/s", "desktop"),
        path: "/s",
        viewport: "desktop",
      }),
    ];
    const b: GateBaseline = {
      formatVersion: 1,
      entries: {
        ...Object.fromEntries(
          measured.map(([, base], i) => [gateKey(`/p${i}`, "mobile"), entry(base)]),
        ),
        [gateKey("/s", "desktop")]: entry({
          pageHeight: 13881,
          interactive: 1204,
          scroll: sc("cap", 13881, 1204),
        }),
      },
    };
    const r = judgeGate({ observations: obsAll, baseline: b });
    expect(r.counts).toMatchObject({ regressed: 0, improved: 0, unchanged: 3, inconclusive: 1 });
    expect(r.counts.compared).toBe(3);
    expect(r.exit).toBe(2);
    expect(r.summary).toBe(
      "3 compared, 3 unchanged, 0 regressed, 1 inconclusive: 1 page(s) could not be judged, treat them as unverified",
    );
  });

  it("status, errors, first-viewport and click-blocker rules still apply on an unbounded page", () => {
    const u = { scroll: sc("budget") };
    const base = { scroll: sc("cap") };
    expect(cell({ ...u, status: 500 }, base).cells[0]).toMatchObject({
      verdict: "regressed",
      reason: expect.stringMatching(/status 200 -> 500/),
    });
    expect(cell({ ...u, errors: [crash("Shelf")] }, base).cells[0]?.verdict).toBe("regressed");
    expect(cell({ ...u, blockedShare: 0.8 }, base).cells[0]?.reason).toMatch(/overlay now blocks/);
  });

  it("a real drop at the same stop point is still a regression (bounded snapshots agree on height)", () => {
    const r = cell(
      { pageHeight: 9000, interactive: 300, scroll: sc("cap", 9100, 300) },
      { pageHeight: 9000, interactive: 400, scroll: sc("cap", 9100, 400) },
    );
    expect(r.cells[0]).toMatchObject({ verdict: "regressed" });
    expect(r.cells[0]?.reason).toBe("interactive elements 400 -> 300");
    const h = cell({ scroll: sc("cap", 7000, 400) }, { scroll: sc("cap", 9100, 400) });
    expect(h.cells[0]?.reason).toMatch(/page height 9100 -> 7000 px/);
  });

  it("an older baseline that never recorded the scroll is not a basis for height or count", () => {
    const r = cell({ pageHeight: 28498, scroll: sc("cap") }, { pageHeight: 15102, scroll: null });
    expect(r.cells[0]?.verdict).toBe("inconclusive");
    expect(r.cells[0]?.reason).toMatch(/scroll not recorded/);
  });

  it("false positive: a bounded page (grew: false on both) is judged exactly as before", () => {
    const calm = sc("end", 5000, 120, false);
    expect(cell({ pageHeight: 4500, scroll: calm }, { scroll: calm }).cells[0]?.verdict).toBe(
      "regressed",
    );
    expect(cell({ scroll: calm }, { scroll: calm }).cells[0]?.verdict).toBe("unchanged");
  });

  it("the scroll record survives the baseline file, and an older file reads as not recorded", () => {
    const d = makeTmpDir();
    try {
      writeBaseline(
        d.path,
        "http://localhost:3000",
        { "/::mobile": entry({ scroll: sc("cap") }) },
        null,
      );
      const r = readBaseline(d.path);
      expect("baseline" in r && r.baseline.entries["/::mobile"]?.scroll).toEqual(sc("cap"));
    } finally {
      d.cleanup();
    }
  });

  it("observe() carries the capture's scroll record into the entry", () => {
    const o = observe(
      "/",
      "mobile",
      makePageCapture({
        side: "cand",
        scrollGrowth: {
          grew: true,
          initialHeight: 900,
          finalHeight: 9100,
          steps: 10,
          growthEvents: 3,
          interactiveAtStop: 400,
          stoppedBy: "cap",
        },
      }),
      { candUrl: "http://localhost:3000" },
    );
    expect(o.entry?.scroll).toEqual(sc("cap"));
  });
});

// The numbers below are readings of one unchanged production build of a real storefront, five
// captures each, taken with the gate's fixed-depth scroll (4 viewport heights) and with the old
// walk-until-it-stops scroll. No page content: only the numbers.
describe("judgeGate: readings of an unchanged candidate over a fixed scroll depth", () => {
  const at = (height: number, interactive: number) =>
    entry({
      pageHeight: height,
      interactive,
      scroll: {
        grew: false,
        stoppedBy: "depth",
        stopHeight: height,
        stopInteractive: interactive,
        depth: 4,
      },
    });
  const fixed: Array<[string, Array<[number, number]>]> = [
    [
      "home mobile",
      [
        [8700, 412],
        [8700, 412],
        [8700, 412],
        [8700, 412],
        [8700, 412],
      ],
    ],
    [
      "listing mobile",
      [
        [15482, 509],
        [15482, 509],
        [15482, 509],
        [15482, 509],
        [15482, 509],
      ],
    ],
    [
      "search mobile",
      [
        [15014, 547],
        [15014, 547],
        [15014, 547],
        [15014, 547],
        [15014, 547],
      ],
    ],
    [
      "home desktop",
      [
        [7310, 419],
        [7310, 419],
        [7310, 419],
        [7310, 419],
        [7310, 419],
      ],
    ],
    [
      "listing desktop",
      [
        [8036, 685],
        [8036, 685],
        [8036, 685],
        [8036, 685],
        [8036, 685],
      ],
    ],
    [
      "search desktop",
      [
        [7541, 780],
        [7541, 780],
        [7541, 780],
        [7541, 780],
        [7541, 780],
      ],
    ],
    // The one cell that moved between captures: 0.5% of the height, 4% of the elements.
    [
      "product desktop",
      [
        [4139, 379],
        [4139, 379],
        [4139, 379],
        [4139, 379],
        [4161, 396],
      ],
    ],
  ];
  it.each(fixed)("%s: every pair of the five readings is unchanged", (_n, readings) => {
    for (const a of readings) {
      for (const b of readings) {
        const r = judgeGate({
          observations: [obs(at(...b))],
          baseline: baseline(at(...a)),
        });
        expect(r.cells[0]).toMatchObject({ verdict: "unchanged" });
        expect(r.cells[0]?.judgedOn).toEqual(expect.arrayContaining(["height", "interactive"]));
        expect(r.exit).toBe(0);
      }
    }
  });

  it("false regression: old-scroll baselines (15102 / 41564 px, read until the feed stopped) are not a basis for a depth reading", () => {
    // The old gate recorded these for the same page and called the second a regression. The
    // baseline carries no depth, so the new reading is of a different thing: say so, do not guess.
    const old = entry({
      pageHeight: 41564,
      interactive: 1006,
      scroll: {
        grew: false,
        stoppedBy: "end",
        stopHeight: 41652,
        stopInteractive: 1002,
        depth: null,
      },
    });
    const r = judgeGate({ observations: [obs(at(15014, 547))], baseline: baseline(old) });
    expect(r.cells[0]).toMatchObject({ verdict: "inconclusive" });
    expect(r.cells[0]?.reason).toMatch(/different scroll depth.*re-record the baseline/);
    expect(r).toMatchObject({ exit: 2, counts: { regressed: 0, compared: 0 } });
    // A baseline that never recorded the scroll at all is the same case.
    const none = judgeGate({
      observations: [obs(at(15014, 547))],
      baseline: baseline(entry({ pageHeight: 15102, scroll: null })),
    });
    expect(none.cells[0]?.verdict).toBe("inconclusive");
  });

  it("an old reading with its status/errors still blocks: only height and elements are withheld", () => {
    const old = entry({ scroll: null });
    const r = judgeGate({
      observations: [obs({ ...at(15014, 547), status: 500 })],
      baseline: baseline(old),
    });
    expect(r.cells[0]).toMatchObject({ verdict: "regressed", reason: "status 200 -> 500" });
  });

  it("true positives at the same depth: a section gone (shorter, fewer links) is regressed with both reasons", () => {
    const r = judgeGate({ observations: [obs(at(9000, 200))], baseline: baseline(at(15482, 509)) });
    expect(r.cells[0]).toMatchObject({ verdict: "regressed" });
    expect(r.cells[0]?.reasons).toEqual([
      "interactive elements 509 -> 200",
      "page height 15482 -> 9000 px (-6482)",
    ]);
    expect(r.exit).toBe(1);
  });

  it("observe() records the depth the capture was read over", () => {
    const o = observe(
      "/",
      "mobile",
      makePageCapture({
        side: "cand",
        scrollGrowth: {
          grew: false,
          initialHeight: 900,
          finalHeight: 9100,
          steps: 6,
          growthEvents: 0,
          interactiveAtStop: 400,
          stoppedBy: "depth",
          depthViewports: 4,
        },
      }),
      { candUrl: "http://localhost:3000" },
    );
    expect(o.entry?.scroll).toEqual({
      grew: false,
      stoppedBy: "depth",
      stopHeight: 9100,
      stopInteractive: 400,
      depth: 4,
    });
  });

  it("a baseline file from before the depth existed reads depth as null, not as a depth", () => {
    const d = makeTmpDir();
    try {
      writeFileSync(
        join(d.path, BASELINE_FILE),
        JSON.stringify({
          formatVersion: 1,
          entries: { "/::mobile": { scroll: { grew: false, stoppedBy: "end", stopHeight: 5000 } } },
        }),
      );
      const r = readBaseline(d.path);
      expect("baseline" in r && r.baseline.entries["/::mobile"]?.scroll?.depth).toBeNull();
    } finally {
      d.cleanup();
    }
  });
});

describe("judgeGate: the first viewport's rendered controls", () => {
  const v = (viewportInteractive: number | null, over: Partial<GateEntry> = {}) =>
    entry({ viewportInteractive, ...over });
  const judgeV = (cur: number | null, base: number | null, over: Partial<GateEntry> = {}) =>
    judgeGate({ observations: [obs(v(cur, over))], baseline: baseline(v(base)) });

  it("true positive: a header wrapped in a hidden element leaves the page-wide numbers and takes the first screen", () => {
    // Measured shape: 243 rendered controls in the first desktop screen, ~20 left; the DOM count
    // (interactive) and the height moved by a few percent at most, below their own rules.
    const r = judgeV(20, 243, { interactive: 118, pageHeight: 4950 });
    expect(r.cells[0]).toMatchObject({
      verdict: "regressed",
      reason: "first viewport shows 20 links and buttons, was 243",
    });
    expect(r.cells[0]?.judgedOn).toContain("first-viewport-controls");
    expect(r.exit).toBe(1);
  });

  it.each([
    ["listing desktop: the one reading that moved (313 -> 241)", 241, 313],
    ["a carousel slide or a cookie banner (56 -> 52)", 52, 56],
    ["more controls (56 -> 90)", 90, 56],
    ["a tiny first screen, ratio large but under the minimum (8 -> 4)", 4, 8],
  ])("false positive: %s is unchanged", (_n, cur, base) => {
    expect(judgeV(cur, base).cells[0]).toMatchObject({ verdict: "unchanged" });
  });

  it("a baseline recorded before this rule has no reading: not judged on it, and not an error", () => {
    const r = judgeV(20, null);
    expect(r.cells[0]).toMatchObject({ verdict: "unchanged" });
    expect(r.cells[0]?.judgedOn).not.toContain("first-viewport-controls");
  });
});

describe("judgeGate: page weight", () => {
  const KB = 1024;
  // A remote candidate on both sides: the only case where weight is a measurement of the build.
  const remote = { weightDev: false, jsBytes: 400 * KB, htmlBytes: 100 * KB };
  const w = (cur: Partial<GateEntry>, base: Partial<GateEntry> = {}) =>
    judge({ ...remote, ...cur }, { ...remote, ...base });

  it("JS or HTML growing past both +10% and +20 KB blocks the commit", () => {
    const js = w({ jsBytes: 460 * KB });
    expect(js).toMatchObject({ exit: 1 });
    expect(js.cells[0]?.reason).toBe("JS 400 KB -> 460 KB (+60 KB)");
    expect(js.cells[0]?.judgedOn).toContain("weight");
    expect(w({ htmlBytes: 125 * KB }).cells[0]?.reason).toMatch(/server HTML 100 KB -> 125 KB/);
  });
  it("noise below tolerance is unchanged: 5% of a heavy page, and +15 KB on a light one", () => {
    // 5% of 400 KB is 20 KB (floor met, ratio not); +15 KB of 50 KB is 30% (ratio met, floor not).
    expect(w({ jsBytes: 420 * KB }).cells[0]?.verdict).toBe("unchanged");
    expect(w({ jsBytes: 65 * KB }, { jsBytes: 50 * KB }).cells[0]?.verdict).toBe("unchanged");
    expect(w({ jsBytes: 400 * KB + 1 }).exit).toBe(0);
  });
  it("a lighter page is an improvement, not a regression", () => {
    expect(w({ jsBytes: 300 * KB }).cells[0]).toMatchObject({ verdict: "improved" });
  });
  it("a dev-server candidate (either side) is not judged, and judgedOn says so", () => {
    for (const r of [
      w({ weightDev: true, jsBytes: 4000 * KB }),
      w({ jsBytes: 4000 * KB }, { weightDev: true }),
    ]) {
      expect(r.cells[0]?.verdict).toBe("unchanged");
      expect(r.cells[0]?.judgedOn).not.toContain("weight");
      expect(r.exit).toBe(0);
    }
  });
  it("a baseline recorded before weight existed is not judged: no fail, and weight is not 'judged on'", () => {
    const r = judge({ ...remote, jsBytes: 4000 * KB, htmlBytes: 900 * KB }, { weightDev: null });
    expect(r.cells[0]?.verdict).toBe("unchanged");
    expect(r.cells[0]?.judgedOn).not.toContain("weight");
  });
  it("weight not captured on either side is inconclusive (exit 2), never a pass", () => {
    const cur = w({ jsBytes: null });
    expect(cur.cells[0]).toMatchObject({ verdict: "inconclusive" });
    expect(cur.cells[0]?.reason).toBe("JS weight was not captured on this run");
    expect(cur.exit).toBe(2);
    expect(w({}, { htmlBytes: null }).cells[0]?.reason).toBe(
      "server HTML weight was not captured on the baseline",
    );
  });
  it("a weight regression still wins over an unknown from the other dimension", () => {
    expect(w({ jsBytes: 900 * KB, htmlBytes: null }).exit).toBe(1);
  });
  it("observe: sums script bytes, flags a localhost candidate, and withholds an unknown size", () => {
    const net = (bytes: number | null, resourceType = "script") =>
      ({ url: "https://x.test/a.js", method: "GET", status: 200, resourceType, bytes }) as never;
    const mk = (network: never[]) =>
      makePageCapture({
        side: "cand",
        url: "https://x.test/",
        finalUrl: "https://x.test/",
        network,
      });
    const ctx: ObserveContext = { candUrl: "https://x.test", primedOk: true };
    expect(
      observe("/", "mobile", mk([net(1000), net(2000), net(9, "image")]), ctx).entry,
    ).toMatchObject({ jsBytes: 3000, weightDev: false });
    expect(observe("/", "mobile", mk([net(1000), net(null)]), ctx).entry?.jsBytes).toBeNull();
    expect(observe("/", "mobile", mk([]), ctx).entry?.jsBytes).toBeNull();
    expect(
      observe("/", "mobile", mk([net(1)]), { ...ctx, candUrl: "http://localhost:3000" }).entry
        ?.weightDev,
    ).toBe(true);
  });
});

describe("gateBrief: the short text", () => {
  const cell = (
    page: string,
    viewport: "mobile" | "desktop",
    verdict: GateCell["verdict"],
    reason = "",
  ) => ({
    key: gateKey(page, viewport),
    page,
    viewport,
    verdict,
    reason,
    reasons: reason ? [reason, "second reason"] : [],
    baselined: verdict !== "new",
    judgedOn: ["status"],
  });
  const at = { path: "/tmp/parity-out/gate-x.json" };
  const timing = { primeMs: 1000, captureMs: 2000 };

  it("a large gate stays under the bound, unchanged cells are a count, and the cut is said", () => {
    const cells: GateCell[] = [];
    for (const vp of ["mobile", "desktop"] as const)
      for (let i = 0; i < 60; i++)
        cells.push(
          cell(
            `/p${i}`,
            vp,
            i < 20 ? "regressed" : i < 25 ? "inconclusive" : "unchanged",
            `page height 5000 -> ${4000 - i} px ${"x".repeat(150)}`,
          ),
        );
    expect(cells.length).toBe(120);
    const report: GateReport = {
      cells,
      counts: {
        compared: 110,
        unchanged: 70,
        improved: 0,
        regressed: 40,
        new: 0,
        inconclusive: 10,
      },
      summary: "110 compared, 70 unchanged, 40 regressed, 10 inconclusive",
      exit: 1,
    };
    const out = gateBrief(report, at, timing);
    expect(out.length).toBeLessThanOrEqual(SHORT_MAX);
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^gate: exit 1, REGRESSED/);
    // What could not be judged comes right after the verdict, never below the regressions.
    expect(lines[1]).toMatch(/^! inconclusive \/p2\d \[mobile\]/);
    expect(out).toMatch(/… \d+ more inconclusive/);
    expect(out).toMatch(/mobile: 20 regressed, 5 inconclusive, 35 unchanged/);
    expect(out).not.toMatch(/unchanged \/p/);
    expect(out).toMatch(/\+1 more reason/);
    expect(lines.at(-1)).toBe("full result: /tmp/parity-out/gate-x.json (or --json)");
  });

  it("nothing compared reads as could-not-judge on the first line, never as a pass", () => {
    const report: GateReport = {
      cells: [cell("/", "mobile", "inconclusive", "candidate cold")],
      counts: { compared: 0, unchanged: 0, improved: 0, regressed: 0, new: 0, inconclusive: 1 },
      summary: "nothing compared: every page was inconclusive",
      exit: 2,
    };
    const lines = gateBrief(report, { error: "EACCES" }, timing).split("\n");
    expect(lines[0]).toMatch(/^gate: exit 2, could NOT judge, not a pass · nothing compared/);
    expect(lines[1]).toBe("! inconclusive / [mobile]: candidate cold");
    expect(lines.at(-1)).toMatch(/full result NOT written \(EACCES\): rerun with --json/);
  });
});

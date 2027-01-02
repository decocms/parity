import { existsSync, readFileSync, rmSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type SideRead,
  buildViewportReport,
  combinedExit,
  exitCodeFor,
  goldenSide,
  parseScroll,
  type ProbeResult,
  probeAnswer,
  probeBrief,
  probeCommand,
  verdictsOf,
} from "../../src/commands/probe.ts";
import { SHORT_MAX } from "../../src/commands/short-output.ts";
import { DEFAULT_PROBE_OPTIONS as opts } from "../../src/diff/probe.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const html = (body: string) => `<html><body>${body}</body></html>`;
const side = (from: "live" | "golden", body: string, over = {}): SideRead => ({
  from,
  url: "https://shop.test/",
  ms: 1,
  cap: makePageCapture({ url: "https://shop.test/", html: html(body), ...over }),
});
const modes = {
  sections: false,
  links: true,
  images: false,
  text: false,
  console: false,
  requests: false,
  element: false,
  click: false,
};
const build = (prod?: SideRead, cand?: SideRead, m = modes) =>
  buildViewportReport({ modes: m, prod, cand, target: "", textMax: 120, opts });

describe("buildViewportReport", () => {
  it("a recording on the prod side is judged like a live capture, and said to be", () => {
    const r = build(
      side("golden", "<a href='/a'>a</a><a href='/b'>b</a>"),
      side("live", "<a href='/b'>b</a>"),
    );
    expect(r.links?.verdict).toBe("differs");
    expect(r.links?.missingOnCand?.map((x) => x.item)).toEqual(["/a"]);
    expect(r.sides.prod?.from).toBe("golden");
  });
  it("a side that never answered makes every mode inconclusive, not an empty diff", () => {
    const r = build(side("golden", "<a href='/a'>a</a>"), side("live", "", { status: 0 }));
    expect(r.links?.verdict).toBe("inconclusive");
    expect(exitCodeFor(verdictsOf(r))).toBe(2);
  });
  it("identical pages exit 0, and the read count is in the output", () => {
    const r = build(side("live", "<a href='/a'>a</a>"), side("live", "<a href='/a'>a</a>"));
    expect(r.links).toMatchObject({ verdict: "match", read: { prod: 1, cand: 1 } });
    expect(exitCodeFor(verdictsOf(r))).toBe(0);
  });
  it("a page with no links on either side exits 2", () => {
    const r = build(side("live", "<p>x</p>"), side("live", "<p>x</p>"));
    expect(exitCodeFor(verdictsOf(r))).toBe(2);
  });
});

describe("exit codes", () => {
  it("nothing judged is 2; a difference beats an inconclusive read", () => {
    expect(exitCodeFor([])).toBe(2);
    expect(exitCodeFor(["match", "inconclusive"])).toBe(2);
    expect(exitCodeFor(["differs", "inconclusive"])).toBe(1);
    expect(exitCodeFor(["match", "read"])).toBe(0);
  });
});

describe("goldenSide", () => {
  const pages = [
    makePageCapture({ url: "https://shop.test/", viewport: "mobile" }),
    makePageCapture({
      url: "https://shop.test/l?page=2",
      viewport: "desktop",
      pairKey: "/l?page=2",
    }),
  ];
  const meta = { recordedAt: "2026-01-01T00:00:00Z", prodUrl: "https://shop.test" };
  it("finds the page by path+query and viewport, and carries when it was recorded", () => {
    expect(goldenSide(pages, "/l?page=2", "desktop", meta)?.recordedAt).toBe(meta.recordedAt);
    expect(goldenSide(pages, "/l?page=2", "mobile", meta)).toBeUndefined();
    expect(goldenSide(pages, "/", "mobile", meta)?.from).toBe("golden");
  });
});

describe("parseScroll", () => {
  it("accepts none, full, depth:<n>; rejects the rest", () => {
    expect(parseScroll("none")).toEqual({ kind: "none" });
    expect(parseScroll("depth:2.5")).toEqual({ kind: "depth", n: 2.5 });
    expect(parseScroll("slow")).toHaveProperty("error");
  });
});

// Every command call writes its full result under the OS temp dir: keep these in one dir the file removes.
const fullOut = makeTmpDir();
beforeAll(() => vi.stubEnv("TMPDIR", fullOut.path));
afterAll(() => {
  vi.unstubAllEnvs();
  fullOut.cleanup();
});

describe("probeCommand", () => {
  afterEach(() => vi.restoreAllMocks());
  const run = async (
    flags: Parameters<typeof probeCommand>[0],
    deps?: Parameters<typeof probeCommand>[1],
  ) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    // The full form: these tests read the JSON shape code callers read.
    const exit = await probeCommand({ json: true, ...flags }, deps);
    return { exit, json: JSON.parse(out.join("")) };
  };
  it("asking for nothing, or an unknown viewport, exits 2 with a JSON error", async () => {
    expect((await run({ cand: "http://x.test" })).exit).toBe(2);
    const r = await run({ cand: "http://x.test", links: true, viewports: "watch" });
    expect(r.exit).toBe(2);
    expect(r.json.error.code).toBe("bad_viewport");
  });
  it("--requests needs --match", async () => {
    expect((await run({ cand: "http://x.test", requests: true })).json.error.code).toBe("no_match");
  });
  it("--golden cannot answer geometry modes without --prod", async () => {
    const r = await run({ cand: "http://x.test", golden: "/nonexistent", sections: true });
    expect(r.exit).toBe(2);
  });
  it("drives both sides live through the injected reader: JSON shape and exit code", async () => {
    const live = vi.fn(async (a: { side: "prod" | "cand" }) =>
      side(
        "live",
        a.side === "prod" ? "<a href='/a'>a</a><a href='/b'>b</a>" : "<a href='/a'>a</a>",
      ),
    );
    const r = await run(
      { cand: "http://c.test", prod: "http://p.test", links: true, viewports: "mobile" },
      { live: live as never, launch: async () => ({ close: async () => undefined }) as never },
    );
    expect(live).toHaveBeenCalledTimes(2);
    expect(r.exit).toBe(1);
    expect(r.json).toMatchObject({ ok: false, compared: true, page: "/", summary: "1 differs" });
    expect(r.json.viewports.mobile.links.missingOnCand[0].item).toBe("/b");
  });
  const launch = { launch: async () => ({ close: async () => undefined }) as never };
  it("--ordered reports a sort that does not reorder on cand", async () => {
    const live = vi.fn(async (a: { side: "prod" | "cand" }) =>
      side("live", a.side === "prod" ? "<a href='/b'>b</a><a href='/a'>a</a>" : "<a href='/a'>a</a><a href='/b'>b</a>"),
    );
    const r = await run(
      { cand: "http://c.test", prod: "http://p.test", links: true, ordered: true, viewports: "mobile" },
      { live: live as never, ...launch },
    );
    expect(r.exit).toBe(1);
    expect(r.json.ordered).toBe(true);
    expect(r.json.viewports.mobile.links.order.firstDivergence).toBe(0);
  });
  it("--ordered without a sequence-shaped read is refused", async () => {
    const r = await run({ cand: "http://c.test", console: true, ordered: true });
    expect(r.json.error.code).toBe("bad_flags");
  });
  it("a step that fails on one side makes that side not-judged: exit 2, the failing step named", async () => {
    const live = vi.fn(async (a: { side: "prod" | "cand" }) => ({
      ...side("live", "<a href='/a'>a</a>"),
      steps: a.side === "cand"
        ? { ran: 1, navigations: [], failed: { index: 2, step: "--click-role button:Menu", error: "Timeout 5000ms exceeded" } }
        : { ran: 2, navigations: [] },
    }));
    const r = await run(
      {
        cand: "http://c.test",
        prod: "http://p.test",
        links: true,
        viewports: "mobile",
        steps: [{ kind: "click", arg: "#a" }, { kind: "click-role", arg: "button:Menu" }],
      },
      { live: live as never, ...launch },
    );
    expect(r.exit).toBe(2);
    expect(r.json.sequence).toEqual(["--click #a", "--click-role button:Menu"]);
    expect(r.json.viewports.mobile.links.verdict).toBe("inconclusive");
    expect(r.json.viewports.mobile.sides.cand.unreadable).toMatch(/step 2 .*click-role.*failed/);
    expect(live.mock.calls[0]?.[0]).toMatchObject({ steps: [{ kind: "click" }, { kind: "click-role" }] });
  });
  it("one --click alone stays the click question; with a read it becomes a step", async () => {
    const live = vi.fn(async (_a: unknown) => side("live", "<a href='/a'>a</a>"));
    const deps = { live: live as never, ...launch };
    await run({ cand: "http://c.test", click: "#x", steps: [{ kind: "click", arg: "#x" }], viewports: "mobile" }, deps);
    expect(live.mock.calls[0]?.[0]).toMatchObject({ steps: [], modes: { click: true } });
    await run({ cand: "http://c.test", links: true, click: "#x", steps: [{ kind: "click", arg: "#x" }], viewports: "mobile" }, deps);
    expect(live.mock.calls[1]?.[0]).toMatchObject({ steps: [{ kind: "click", arg: "#x" }], modes: { click: false } });
  });
  it("a malformed step exits 2 before any browser", async () => {
    const r = await run({ cand: "http://c.test", links: true, steps: [{ kind: "type", arg: "nope" }] });
    expect(r.json.error.code).toBe("bad_step");
  });
  it("one side only reads and says it compared nothing", async () => {
    const live = vi.fn(async () => side("live", "<a href='/a'>a</a>"));
    const r = await run(
      { cand: "http://c.test", links: true, viewports: "mobile" },
      { live: live as never, launch: async () => ({ close: async () => undefined }) as never },
    );
    expect(r.exit).toBe(0);
    expect(r.json.compared).toBe(false);
  });
});

describe("the short output", () => {
  afterEach(() => vi.restoreAllMocks());
  const allModes = { ...modes, text: true, console: true };
  const links = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) => `<a href='/${prefix}/${i}'>${prefix} ${i}</a>`).join("");
  const texts = (n: number) =>
    Array.from({ length: n }, (_, i) => `<p>block of copy number ${i}</p>`).join("");
  const errs = (n: number, word: string) =>
    Array.from({ length: n }, (_, i) => ({
      type: "error" as const,
      text: `${word} ${"z".repeat(i % 3)} failed ${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}x`,
    }));
  const result = (
    vps: Record<string, ReturnType<typeof build>>,
    exit: 0 | 1 | 2,
    summary: string,
  ): ProbeResult => ({
    answer: probeAnswer(vps),
    ok: exit === 0,
    exit,
    page: "/",
    scroll: { mode: "depth:gate-default" },
    animations: "disabled",
    sources: {
      cand: { from: "live", url: "http://c.test" },
      prod: { from: "golden", url: "http://p.test", age: "2d ago" },
    },
    compared: true,
    viewports: vps,
    summary,
    wallMs: 1,
  });
  const at = { path: "/tmp/parity-out/probe-x.json" };

  it("a normal two-viewport read with a few differences is under 2,500 characters and keeps what agents cut for", () => {
    const vp = () =>
      build(
        side("golden", `${links(60, "a")}<a href='/gone'>g</a>${texts(80)}`, {
          console: errs(4, "prod noise"),
        }),
        side("live", `${links(60, "a")}<a href='/new'>n</a>${texts(80)}`, {
          console: [
            ...errs(4, "prod noise"),
            {
              type: "error",
              text: "Hydration failed because the server rendered HTML didn't match the client",
            },
          ],
        }),
        allModes,
      );
    const r = result({ mobile: vp(), desktop: vp() }, 1, "4 differs, 2 match");
    const out = probeBrief(r, at);
    expect(out.length).toBeLessThan(2500);
    expect(JSON.stringify(r).length).toBeGreaterThan(out.length * 2);
    const lines = out.split("\n");
    expect(lines[0]).toBe("different: probe / · exit 1 · 4 differs, 2 match");
    expect(out).toMatch(
      /links differs: read prod 61 cand 61 · missing on cand 1, extra on cand 1\n {4}- \/gone\n {4}\+ \/new/,
    );
    expect(out).toMatch(
      /console differs: NEW on cand 1 \(hydration 1\) · prod matched 4, cand matched 5/,
    );
    expect(out).toMatch(/\+ \[hydration\] error: Hydration failed/);
    expect(out).toMatch(/ {2}equal: text 140\/140/);
    expect(lines.at(-1)).toBe("full result: /tmp/parity-out/probe-x.json (or --json)");
  });

  it("a large result stays under the hard bound and says how many entries it left out", () => {
    const vp = () =>
      build(
        side("golden", `${links(400, "p")}${texts(300)}`, { console: errs(60, "prod") }),
        side("live", `${links(400, "c")}${texts(10)}`, { console: errs(90, "cand only") }),
        allModes,
      );
    const r = result({ mobile: vp(), desktop: vp(), tablet: vp() }, 1, "9 differs");
    expect(JSON.stringify(r).length).toBeGreaterThan(20_000);
    const out = probeBrief(r, at);
    expect(out.length).toBeLessThanOrEqual(SHORT_MAX);
    expect(out).toMatch(/… 395 more missing/);
    expect(out).toMatch(/… \d+ more new messages/);
    expect(out.split("\n").at(-1)).toBe("full result: /tmp/parity-out/probe-x.json (or --json)");
  });

  it("false positive guard: a read of one side says nothing was compared in its headline", () => {
    const r = { ...result({}, 0, "1 read"), compared: false };
    expect(probeBrief(r, at).split("\n")[0]).toBe(
      "could not judge: probe / · exit 0 · one side read, nothing compared · 1 read",
    );
  });

  it("false positive guard: an inconclusive read is printed first and the headline is never a pass", () => {
    const vp = () => build(side("golden", "<p>x</p>"), side("live", "<p>x</p>"), allModes);
    const r = result({ mobile: vp(), desktop: vp() }, 2, "4 inconclusive, 2 match");
    const lines = probeBrief(r, at).split("\n");
    expect(lines[0]).toMatch(/^could not judge: probe \/ · exit 2 · /);
    expect(lines[2]).toBe(
      "! mobile links inconclusive: zero items on both sides: nothing was compared",
    );
    expect(lines.slice(2, 6).every((l) => l.startsWith("! "))).toBe(true);
    // An inconclusive mode is never in the "equal" count.
    expect(lines.filter((l) => l.includes("equal:")).join()).not.toMatch(/links|text/);
  });

  const one = (html: string, over: object = {}) => side("live", html, over);
  const first = (v: ReturnType<typeof build>, exit: 0 | 1 | 2) =>
    probeBrief(result({ mobile: v }, exit, "s"), at).split("\n");

  it("same: read on both sides and equal", () => {
    const a = "<a href='/a'>a</a>";
    expect(first(build(one(a), one(a)), 0)[0]).toBe("same: probe / · exit 0 · s");
  });

  it("false positive: an empty, one-sided or failed read is never same", () => {
    const a = "<a href='/a'>a</a>";
    // `--allow-missing` with the element on neither side is a match in the JSON, over nothing.
    const gone = { element: { found: 0, first: null } as never };
    const missing = buildViewportReport({
      ...{ modes: { ...modes, links: false, element: true }, target: ".x", textMax: 120 },
      ...{ prod: { ...one(a), ...gone }, cand: { ...one(a), ...gone } },
      opts: { ...opts, allowMissing: true },
    });
    expect(missing.element?.verdict).toBe("match");
    const cases = [
      [build(one("<p>x</p>"), one("<p>x</p>")), "could not judge"],
      [build(undefined, one(a)), "could not judge"],
      [missing, "could not judge"],
      // Two equal error pages, and a side that never answered.
      [build(one(a, { status: 500 }), one(a, { status: 500 })), "error"],
      [build(one(a), one(a, { status: 0 })), "error"],
    ] as const;
    expect(cases.map(([v]) => probeAnswer({ mobile: v }))).toEqual(cases.map(([, x]) => x));
    expect(probeAnswer({})).toBe("could not judge");
    expect(first(cases[3][0], 0).join("\n")).toMatch(/^error: .*\n.*\n! mobile prod error: .*500/);
  });

  it("different: what differs comes first, and what was not judged still closes a long answer", () => {
    const long = (p: string) => links(400, p);
    const v = build(one(long("p")), one(long("c")), { ...modes, text: true });
    v.text = { ...v.text, verdict: "inconclusive", reason: "no text here" } as never;
    const lines = probeBrief(result({ a: v, b: v, c: v, d: v }, 1, "s"), at).split("\n");
    expect(lines[0]).toMatch(/^different: /);
    expect(lines.slice(2, 4).join()).toMatch(/links differs/);
    expect(lines.at(-2)).toBe("! d text inconclusive: no text here");
    expect(lines.join("\n").length).toBeLessThanOrEqual(SHORT_MAX);
  });

  it("error: a refused call and a browser that does not start, in text and in JSON", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    expect(await probeCommand({ cand: "http://c.test" })).toBe(2);
    const launch = async () => {
      throw new Error("no browser\nhere");
    };
    const ask = { cand: "http://c.test", links: true };
    expect(await probeCommand(ask, { live: vi.fn() as never, launch })).toBe(1);
    expect(await probeCommand({ ...ask, json: true }, { live: vi.fn() as never, launch })).toBe(1);
    expect(out[0]).toMatch(/^error: probe · exit 2 · ask for something/);
    expect(out[1]).toBe("error: probe · exit 1 · no browser here (crashed)");
    expect(JSON.parse(out[2] as string)).toMatchObject({ answer: "error", ok: false, exit: 1 });
  });

  it("the command prints the short form by default and writes the full JSON to the named file", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    const live = vi.fn(async (a: { side: "prod" | "cand" }) =>
      side(
        "live",
        a.side === "prod" ? "<a href='/a'>a</a><a href='/b'>b</a>" : "<a href='/a'>a</a>",
      ),
    );
    const exit = await probeCommand(
      { cand: "http://c.test", prod: "http://p.test", links: true, viewports: "mobile" },
      { live: live as never, launch: async () => ({ close: async () => undefined }) as never },
    );
    expect(exit).toBe(1);
    const text = out.join("\n");
    expect(text).toMatch(/^different: probe \/ · exit 1 · 1 differs/);
    const path = text.match(/full result: (\S+\.json)/)?.[1] as string;
    expect(existsSync(path)).toBe(true);
    const full = JSON.parse(readFileSync(path, "utf8"));
    expect(full.viewports.mobile.links.missingOnCand[0].item).toBe("/b");
    rmSync(path);
  });
});

describe("several questions in one call (agents looped the command over selectors and pages)", () => {
  afterEach(() => vi.restoreAllMocks());
  const el = (w: number) => ({
    found: 1,
    first: {
      tag: "div",
      rect: { x: 0, y: 0, w, h: 10 },
      visible: true,
      text: "t",
      styles: {},
      links: [],
      ancestors: [],
    },
  });
  const run = async (
    flags: Parameters<typeof probeCommand>[0],
    deps: Parameters<typeof probeCommand>[1],
  ) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    const exit = await probeCommand(flags, deps);
    return { exit, out };
  };

  it("reads every --select on the same load, and judges each", async () => {
    const live = vi.fn(async (a: { side: "prod" | "cand" }) => ({
      ...side("live", "<div></div>"),
      element: el(100) as never,
      more: [{ target: ".b", element: el(a.side === "prod" ? 100 : 180) as never }],
    }));
    const launch = vi.fn(async () => ({ close: async () => undefined }) as never);
    const { exit, out } = await run(
      {
        cand: "http://c.test",
        prod: "http://p.test",
        selects: [".a", ".b"],
        viewports: "mobile",
        json: true,
      },
      { live: live as never, launch },
    );
    // One live read per side, not one per selector.
    expect(live).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledTimes(1);
    const json = JSON.parse(out.join(""));
    const els = json.viewports.mobile.elements;
    expect(els).toHaveLength(2);
    expect(els.map((e: { target: string }) => e.target)).toEqual([".a", ".b"]);
    expect(els[0].verdict).toBe("match");
    expect(els[1].verdict).toBe("differs");
    // The second selector's difference decides the exit: it is not hidden behind the first's match.
    expect(exit).toBe(1);
  });

  it("false positive: a second selector that matches nothing is inconclusive, never a match", async () => {
    const live = vi.fn(async () => ({
      ...side("live", "<div></div>"),
      element: el(100) as never,
      more: [{ target: ".gone", element: { found: 0, first: null } as never }],
    }));
    const { exit, out } = await run(
      {
        cand: "http://c.test",
        prod: "http://p.test",
        selects: [".a", ".gone"],
        viewports: "mobile",
      },
      { live: live as never, launch: async () => ({ close: async () => undefined }) as never },
    );
    expect(exit).toBe(2);
    expect(out.join("\n")).toMatch(/element \.gone inconclusive/);
  });

  it("several --page share one browser and print one answer each", async () => {
    const seen: string[] = [];
    const live = vi.fn(async (a: { url: string }) => {
      seen.push(a.url);
      return side("live", a.url.includes("/x") ? "<a href='/z'>z</a>" : "<a href='/a'>a</a>");
    });
    const close = vi.fn(async () => undefined);
    const launch = vi.fn(async () => ({ close }) as never);
    const { exit, out } = await run(
      { cand: "http://c.test", pages: ["/", "/x"], links: true, viewports: "mobile" },
      { live: live as never, launch },
    );
    expect(seen).toEqual(["http://c.test/", "http://c.test/x"]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(out.filter((l) => l.startsWith("could not judge: probe "))).toHaveLength(2);
    expect(exit).toBe(0);
  });

  it("a refused flag set is said once, not once per page", async () => {
    const { exit, out } = await run(
      { cand: "http://c.test", pages: ["/", "/x", "/y"], requests: true },
      { live: vi.fn() as never, launch: vi.fn() as never },
    );
    expect(exit).toBe(2);
    expect(out).toHaveLength(1);
  });

  it("combinedExit: a difference on any page wins, then an unjudged page, and nothing is never a pass", () => {
    expect(combinedExit([0, 2, 1])).toBe(1);
    expect(combinedExit([0, 2])).toBe(2);
    expect(combinedExit([0, 0])).toBe(0);
    expect(combinedExit([])).toBe(2);
  });
});

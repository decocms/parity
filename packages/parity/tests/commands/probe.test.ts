import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type SideRead,
  buildViewportReport,
  exitCodeFor,
  goldenSide,
  parseScroll,
  probeCommand,
  verdictsOf,
} from "../../src/commands/probe.ts";
import { DEFAULT_PROBE_OPTIONS as opts } from "../../src/diff/probe.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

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

describe("probeCommand", () => {
  afterEach(() => vi.restoreAllMocks());
  const run = async (
    flags: Parameters<typeof probeCommand>[0],
    deps?: Parameters<typeof probeCommand>[1],
  ) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    const exit = await probeCommand(flags, deps);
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

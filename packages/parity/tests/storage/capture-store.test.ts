import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import type { CaptureResult } from "../../src/commands/heatmap.ts";
import {
  CONTEXT_FILE,
  UnrecordedFetchError,
  assertRecordDirFree,
  createReplayFetch,
  loadCheckContext,
  recordFetch,
  recordedHtml,
  replayFetch,
  saveCheckContext,
  saveFetchLog,
} from "../../src/storage/capture-store.ts";
import { makeClickProbe, overlayPoint } from "../helpers/make-click-probe.ts";
import { makeContext } from "../helpers/make-context.ts";
import { deferred, probe as fvProbe, hero, section } from "../helpers/make-first-viewport.ts";
import { makePageCapture, makePairedPages } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const META = { prodUrl: "https://example.com", candUrl: "https://candidate.example.com" };

const tmps: Array<() => void> = [];
function tmp(): string {
  const t = makeTmpDir("capture-store-");
  tmps.push(t.cleanup);
  return t.path;
}
afterEach(() => {
  for (const c of tmps.splice(0)) c();
});

function png(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, PNG);
  return p;
}

function probe(shot: string, repeat: string | null): CaptureResult {
  return {
    side: {
      selector: null,
      matches: null,
      rect: null,
      screenshot: shot,
      imageHosts: ["cdn.example.com"],
      devicePixelRatio: 1,
      fontsStatus: "loaded",
    },
    repeatScreenshot: repeat,
    boxTree: {
      found: true,
      truncated: false,
      nodes: [
        {
          key: "body",
          tag: "body",
          depth: 0,
          label: null,
          rect: { x: 0, y: 0, width: 10, height: 10 },
          styles: { display: "block" },
          text: null,
        },
      ],
    },
  };
}

function build(src: string) {
  const a = makePairedPages({
    url: "https://example.com/a",
    prodHtml: "<html><head><title>A</title></head><body>é\u{1F600} A</body></html>",
    candHtml: "<html><head><title>B</title></head><body>B</body></html>",
    prodOver: {
      screenshotPath: png(src, "a-prod.png"),
      harPath: "/nowhere/x.har",
      clickProbe: makeClickProbe(3, () => overlayPoint({ selector: "div#layer" })),
      firstViewport: fvProbe([section(), hero()]),
      scrollGrowth: {
        grew: true,
        initialHeight: 900,
        finalHeight: 9100,
        steps: 18,
        growthEvents: 6,
        stoppedBy: "cap",
      },
    },
    candOver: {
      screenshotPath: png(src, "a-cand.png"),
      firstViewport: fvProbe([deferred(), hero()], { serverChars: 1234 }),
    },
  });
  const b = makePairedPages({
    url: "https://example.com/b",
    prodHtml: "<html><body>b</body></html>",
    candHtml: "<html><body>b</body></html>",
    viewport: "desktop",
    prodOver: { screenshotPath: png(`${src}/other`, "a-prod.png") }, // same basename, other dir
    candOver: { screenshotPath: png(src, "b-cand.png") },
  });
  // Order is load-bearing (pairing: last capture wins): put b first on purpose.
  const probes = new Map<string, CaptureResult>([
    [a.prod.screenshotPath, probe(a.prod.screenshotPath, png(src, "a-prod-repeat.png"))],
    [a.cand.screenshotPath, probe(a.cand.screenshotPath, null)],
  ]);
  return makeContext({
    prodPages: [b.prod, a.prod],
    candPages: [b.cand, a.cand],
    prodFlows: [
      {
        flow: "homepage",
        side: "prod",
        viewport: "mobile",
        pages: [a.prod],
        steps: [
          {
            step: 1,
            name: "load",
            side: "prod",
            viewport: "mobile",
            status: "ok",
            durationMs: 1,
            screenshotPath: png(src, "step1.png"),
          },
          {
            step: 2,
            name: "boom",
            side: "prod",
            viewport: "mobile",
            status: "failed",
            durationMs: 1,
            screenshotPath: "",
          },
        ],
        totalDurationMs: 2,
        videoPaths: ["/nowhere/v.webm"],
      },
    ],
    visualProbes: probes,
    viewports: ["mobile", "desktop"],
  });
}

describe("save → load", () => {
  it("round-trips order, html, Map and resolves paths under dir", () => {
    const src = tmp();
    const dir = join(tmp(), "rec");
    const ctx = build(src);
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { ctx: back, meta, missingFiles, omittedArtifacts } = loadCheckContext(dir);

    // floor: a vacuous pass would compare two empty lists
    expect(back.prodPages.length).toBe(2);
    expect(back.visualProbes?.size).toBe(2);
    expect(meta.prodUrl).toBe(META.prodUrl);
    expect(back.prodPages.map((p) => p.url)).toEqual(ctx.prodPages.map((p) => p.url));
    expect(back.prodPages.map((p) => p.html)).toEqual(ctx.prodPages.map((p) => p.html));
    expect(back.prodPages[1]?.html).toContain("é\u{1F600}");
    // The click probe survives the recording's zod round-trip (an unknown key would be stripped
    // silently, and the check would then judge every replayed pair inconclusive).
    expect(back.prodPages.find((p) => p.url.endsWith("/a"))?.clickProbe).toEqual(
      ctx.prodPages.find((p) => p.url.endsWith("/a"))?.clickProbe,
    );
    expect(back.prodPages.find((p) => p.url.endsWith("/a"))?.clickProbe?.points).toHaveLength(25);
    // `scrollGrowth` survives too (an unknown key would be stripped and an unbounded page would
    // replay as bounded); a capture recorded without it replays without it, never as `grew: false`.
    const growth = (c: typeof back, side: "prodPages" | "candPages") =>
      c[side].find((p) => p.url.endsWith("/a"))?.scrollGrowth;
    expect(growth(back, "prodPages")).toEqual(growth(ctx, "prodPages"));
    expect(growth(back, "prodPages")?.stoppedBy).toBe("cap");
    expect(growth(back, "candPages")).toBeUndefined();
    // Same for the first-viewport summary, including a null `server` (no counterpart in the HTML).
    for (const side of ["prodPages", "candPages"] as const) {
      const fv = (c: typeof back) => c[side].find((p) => p.url.endsWith("/a"))?.firstViewport;
      expect(fv(back)).toEqual(fv(ctx));
      expect(fv(back)?.sections).toHaveLength(2);
    }
    expect(
      back.candPages.find((p) => p.url.endsWith("/a"))?.firstViewport?.sections[0]?.server,
    ).toEqual({
      text: 0,
      links: 0,
      images: 0,
      inputs: 0,
    });
    expect(back.visualProbes).toBeInstanceOf(Map);
    // Same-basename files from two dirs must not collide.
    expect(back.prodPages[0]?.screenshotPath).not.toBe(back.prodPages[1]?.screenshotPath);
    for (const p of [...back.prodPages, ...back.candPages]) {
      expect(p.screenshotPath.startsWith(dir)).toBe(true);
      expect(readFileSync(p.screenshotPath)).toEqual(PNG);
    }
    for (const [k, v] of back.visualProbes ?? []) {
      expect(k.startsWith(dir)).toBe(true);
      expect(readFileSync(v.side.screenshot as string)).toEqual(PNG);
      if (v.repeatScreenshot) expect(readFileSync(v.repeatScreenshot)).toEqual(PNG);
    }
    // visualProbes keys still equal the page screenshotPath, which is how the check looks them up.
    const keys = [...(back.visualProbes?.keys() ?? [])];
    expect(keys).toContain(back.prodPages[1]?.screenshotPath);
    // empty path stays empty; har/video are dropped explicitly, not left dangling
    expect(back.prodFlows[0]?.steps?.[1]?.screenshotPath).toBe("");
    expect(back.prodFlows[0]?.videoPaths).toBeUndefined();
    expect(omittedArtifacts).toEqual({ har: 2, trace: 0, video: 1 });
    expect(missingFiles).toEqual([]);

    // Deep-equal modulo the (intentional) path rewrite and omitted artifacts.
    const norm = (c: typeof back) =>
      JSON.parse(
        JSON.stringify(c, (k, v) =>
          k === "screenshotPath" || k === "screenshot" || k === "repeatScreenshot" ? "P" : v,
        ),
      );
    const expected = norm({ ...ctx, outDir: undefined } as never);
    for (const p of [...expected.prodPages, ...expected.candPages]) {
      p.harPath = undefined;
    }
    for (const f of expected.prodFlows) {
      f.videoPaths = undefined;
      f.pages.map((p: { harPath?: string }) => {
        p.harPath = undefined;
      });
    }
    const got = norm(back);
    // visualProbes serialises as {} for Maps; compare it separately above.
    got.visualProbes = undefined;
    expected.visualProbes = undefined;
    expect(JSON.parse(JSON.stringify(got))).toEqual(
      JSON.parse(JSON.stringify({ ...expected, outDir: undefined })),
    );
  });

  it("stores byte-equal images once, under every name, and keeps each visualProbes key its own", () => {
    const src = tmp();
    const dir = join(tmp(), "rec");
    const ctx = build(src);
    // One image unlike the others: it keeps a file of its own.
    const other = ctx.candPages.find((p) => p.url.endsWith("/b")) as (typeof ctx.candPages)[number];
    writeFileSync(other.screenshotPath, Buffer.concat([PNG, Buffer.from("other")]));
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { ctx: back } = loadCheckContext(dir);
    const shots = [...back.prodPages, ...back.candPages].map((p) => p.screenshotPath);
    expect(shots).toHaveLength(4);
    expect(new Set(shots).size).toBe(4);
    const keys = [...(back.visualProbes?.keys() ?? [])];
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    const inode = (p: string) => statSync(p).ino;
    const unlike = back.candPages.find((p) => p.url.endsWith("/b"))?.screenshotPath as string;
    const equal = shots.filter((p) => p !== unlike);
    expect(equal).toHaveLength(3);
    expect(new Set(equal.map(inode)).size).toBe(1);
    expect(statSync(equal[0] as string).nlink).toBeGreaterThanOrEqual(3);
    expect(inode(unlike)).not.toBe(inode(equal[0] as string));
    expect(readFileSync(unlike).toString()).toMatch(/other$/);
    for (const p of equal) expect(readFileSync(p)).toEqual(PNG);
  });

  it("keeps checkNames present vs absent distinct", () => {
    const d1 = join(tmp(), "a");
    saveCheckContext(d1, makeContext(), { ...META, checkNames: ["meta-seo-parity"] });
    saveFetchLog(d1, { formatVersion: 1, entries: [] });
    expect(loadCheckContext(d1).meta.checkNames).toEqual(["meta-seo-parity"]);
    const d2 = join(tmp(), "b");
    saveCheckContext(d2, makeContext(), META);
    saveFetchLog(d2, { formatVersion: 1, entries: [] });
    expect(loadCheckContext(d2).meta.checkNames).toBeUndefined();
  });

  it("reports a missing referenced file instead of dropping it", () => {
    const dir = join(tmp(), "rec");
    const ctx = makeContext({
      prodPages: [makePageCapture({ screenshotPath: "/definitely/not/here.png" })],
    });
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { missingFiles, ctx: back } = loadCheckContext(dir);
    expect(missingFiles).toHaveLength(1);
    expect(missingFiles[0]?.original).toBe("/definitely/not/here.png");
    expect(back.prodPages).toHaveLength(1);
  });

  it("an extra-pass page's never-written screenshot is not missing; any other page's still is", () => {
    const dir = join(tmp(), "rec");
    const ctx = makeContext({
      prodPages: [
        makePageCapture({ screenshotPath: "/never/extra.png", pass: "extra" }),
        makePageCapture({ screenshotPath: "/never/visual.png", pass: "visual" }),
        makePageCapture({ screenshotPath: "/never/flow.png" }),
      ],
    });
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { missingFiles, ctx: back } = loadCheckContext(dir);
    expect(missingFiles.map((m) => m.original).sort()).toEqual([
      "/never/flow.png",
      "/never/visual.png",
    ]);
    // the path rewrite is unchanged, and `pass` round-trips
    expect(back.prodPages.map((p) => p.pass)).toEqual(["extra", "visual", undefined]);
  });

  it("keeps an absent visualProbes absent (pass not asked) and [] distinct", () => {
    const d1 = join(tmp(), "a");
    saveCheckContext(d1, makeContext(), META);
    saveFetchLog(d1, { formatVersion: 1, entries: [] });
    expect(loadCheckContext(d1).ctx.visualProbes).toBeUndefined();
    const d2 = join(tmp(), "b");
    saveCheckContext(d2, makeContext({ visualProbes: new Map() }), META);
    saveFetchLog(d2, { formatVersion: 1, entries: [] });
    expect(loadCheckContext(d2).ctx.visualProbes?.size).toBe(0);
  });

  it("keeps the documents out of context.json, reads a version 1 recording, and refuses one whose document is gone", () => {
    const src = tmp();
    const dir = join(tmp(), "rec");
    const ctx = build(src);
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const file = join(dir, CONTEXT_FILE);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const html = ctx.prodPages[1]?.html as string;
    expect(html.length).toBeGreaterThan(20);
    expect(raw.prodPages).toHaveLength(2);
    expect(raw.prodPages[1].html).toBeUndefined();
    expect(recordedHtml(dir, raw, "prodPages.1", raw.prodPages[1], "html")).toBe(html);

    // As version 1 wrote it: the same pages with their HTML inline.
    const v1 = { ...raw, formatVersion: 1, packed: undefined };
    for (const side of ["prodPages", "candPages"] as const)
      v1[side] = raw[side].map((p: object, i: number) => ({ ...p, html: ctx[side][i]?.html }));
    const old = join(tmp(), "old");
    cpSync(dir, old, { recursive: true });
    writeFileSync(join(old, CONTEXT_FILE), JSON.stringify(v1));
    expect(loadCheckContext(old).ctx.prodPages[1]?.html).toBe(html);
    expect(recordedHtml(old, v1, "prodPages.1", v1.prodPages[1], "html")).toBe(html);

    // The box trees too: 168 of them as one JSON would be longer than a string may be.
    expect(raw.visualProbes[0][1].boxTree).toBeUndefined();
    const probe = [...(ctx.visualProbes?.values() ?? [])][0];
    const back = [...(loadCheckContext(dir).ctx.visualProbes?.values() ?? [])][0];
    expect(probe?.boxTree?.found).toBe(true);
    expect(back?.boxTree).toEqual(probe?.boxTree);

    rmSync(join(dir, raw.packed["prodPages.1.html"]));
    expect(() => loadCheckContext(dir)).toThrow(
      /incomplete recording: files\/.*html\.gz is missing/,
    );
  });

  it("rejects an unknown formatVersion and an incomplete recording", () => {
    const dir = tmp();
    writeFileSync(join(dir, CONTEXT_FILE), JSON.stringify({ formatVersion: 3 }));
    expect(() => loadCheckContext(dir)).toThrow(/formatVersion 3/);
    const dir2 = join(tmp(), "rec");
    saveCheckContext(dir2, makeContext(), META);
    expect(() => loadCheckContext(dir2)).toThrow(/incomplete/);
  });

  it("refuses a non-empty directory, accepts an empty one", () => {
    const dir = tmp();
    expect(() => assertRecordDirFree(dir)).not.toThrow();
    saveCheckContext(dir, makeContext(), META);
    expect(() => saveCheckContext(dir, makeContext(), META)).toThrow(/already holds a recording/);
    const other = tmp();
    writeFileSync(join(other, "x"), "1");
    expect(() => assertRecordDirFree(other)).toThrow(/not empty/);
  });
});

describe("pins never reach disk", () => {
  it("drops rc.pin values from every written file", () => {
    const dir = join(tmp(), "rec");
    const ctx = makeContext({
      rc: {
        pin: {
          prod: {
            cookies: ["_bucket=SECRET-COOKIE-VALUE"],
            headers: ["X-Bypass: SECRET-HEADER-VALUE"],
          },
          cand: { cookies: ["_bucket=SECRET-COOKIE-2"] },
        },
      },
    });
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) =>
      e.isFile(),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(join(f.parentPath, f.name), "utf8");
      expect(text).not.toMatch(/SECRET-/);
    }
    expect(loadCheckContext(dir).ctx.rc.pin).toBeUndefined();
  });

  it("does not record request headers or set-cookie", async () => {
    const m = mockFetch(() => ({
      status: 200,
      body: "ok",
      headers: { "set-cookie": "s=SECRET-SET", "x-a": "1" },
    }));
    try {
      const { log } = await recordFetch(async () => {
        await fetch("https://x.test/", {
          headers: {
            Cookie: "a=SECRET-REQ",
            Authorization: "Bearer SECRET-AUTH",
            "X-Bypass": "SECRET-PIN",
          },
        });
      });
      expect(log.entries).toHaveLength(1);
      expect(JSON.stringify(log)).not.toMatch(/SECRET-/);
      expect(log.entries[0]?.headers).toContainEqual(["x-a", "1"]);
    } finally {
      m.restore();
    }
  });
});

describe("recordFetch / replayFetch", () => {
  it("replays GET, HEAD, binary, repeated requests and failures", async () => {
    let n = 0;
    const bin = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
    const m = mockFetch((url) => {
      if (url.endsWith("/boom")) return { error: "ECONNRESET" };
      if (url.endsWith("/bin")) return { status: 200, body: "x" };
      if (url.endsWith("/seq")) return { status: 200, body: `n${++n}` };
      return { status: 201, body: "hello", headers: { "content-type": "text/plain" } };
    });
    // mockFetch can't serve bytes; wrap once more for the binary route.
    const base = globalThis.fetch;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).endsWith("/bin")
        ? new Response(bin, { status: 200 })
        : base(i, init)) as typeof fetch;
    let live: unknown[] = [];
    const { log } = await recordFetch(async () => {
      const get = await fetch("https://x.test/a");
      const head = await fetch("https://x.test/a", { method: "HEAD" });
      const b = await fetch("https://x.test/bin");
      const s1 = await (await fetch("https://x.test/seq")).text();
      const s2 = await (await fetch("https://x.test/seq")).text();
      const err = await fetch("https://x.test/boom").catch((e: Error) => e.message);
      live = [
        get.status,
        await get.text(),
        head.status,
        [...new Uint8Array(await b.arrayBuffer())],
        s1,
        s2,
        err,
      ];
    });
    m.restore();
    expect(log.entries).toHaveLength(6);

    const f = createReplayFetch(log);
    const get = await f("https://x.test/a");
    const head = await f("https://x.test/a", { method: "HEAD" });
    const b = await f("https://x.test/bin");
    const s1 = await (await f("https://x.test/seq")).text();
    const s2 = await (await f("https://x.test/seq")).text();
    const s3 = await (await f("https://x.test/seq")).text(); // beyond the log: last repeats
    const err = await f("https://x.test/boom").catch((e: Error) => e.message);
    expect([
      get.status,
      await get.text(),
      head.status,
      [...new Uint8Array(await b.arrayBuffer())],
      s1,
      s2,
      err,
    ]).toEqual(live);
    expect(get.headers.get("content-type")).toBe("text/plain");
    expect(s3).toBe(s2);
    expect(live[6]).toContain("ECONNRESET");
  });

  it("a large answer is a file of its own, written once, and replays the same", async () => {
    const page = `<html>é${"<p>x</p>".repeat(20_000)}</html>`;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: string) =>
      new Response(String(u).endsWith("/big") ? page : "small")) as typeof fetch;
    const dir = join(tmp(), "rec");
    try {
      const { log } = await recordFetch(async () => {
        for (const p of ["big", "big", "small"]) await (await fetch(`https://example.com/${p}`)).text();
      });
      saveCheckContext(dir, build(tmp()), META);
      saveFetchLog(dir, log);
    } finally {
      globalThis.fetch = orig;
    }
    expect(readdirSync(join(dir, "fetch"))).toHaveLength(1);
    const text = readFileSync(join(dir, "fetch.json"), "utf8");
    expect(text).toContain('{"text":"small"}');
    expect(text.length).toBeLessThan(5_000);
    const replayed = createReplayFetch(loadCheckContext(dir).fetchLog);
    for (const _ of [1, 2])
      expect(await (await replayed("https://example.com/big")).text()).toBe(page);
    rmSync(join(dir, "fetch"), { recursive: true });
    expect(() => loadCheckContext(dir)).toThrow(/incomplete recording: fetch\/0001\.gz is missing/);
  });

  it("throws the named error for an unrecorded request, and restores fetch", async () => {
    const orig = globalThis.fetch;
    const restore = replayFetch({ formatVersion: 1, entries: [] });
    try {
      await expect(fetch("https://nope.test/")).rejects.toBeInstanceOf(UnrecordedFetchError);
      await expect(fetch("https://nope.test/")).rejects.toMatchObject({
        name: "UnrecordedFetchError",
      });
    } finally {
      restore();
    }
    expect(globalThis.fetch).toBe(orig);
  });
});

describe("replay parity", () => {
  it("runAllChecks on a loaded context matches the in-memory one", async () => {
    const src = tmp();
    const { prod, cand } = makePairedPages({
      prodHtml:
        '<html><head><title>Shop</title><meta name="description" content="d"></head><body><h1>Shop</h1><img src="a.jpg"></body></html>',
      candHtml:
        '<html><head><title>Other</title></head><body><h1>Shop</h1><img src="a.jpg" loading="lazy"></body></html>',
      prodOver: { screenshotPath: png(src, "p.png") },
      candOver: { screenshotPath: png(src, "c.png") },
    });
    const ctx = makeContext({ prodPages: [prod], candPages: [cand], outDir: tmp() });
    const names = new Set([
      "meta-seo-parity",
      "html-structural-diff",
      "http-status-parity",
      "image-loading-health",
    ]);
    const before = await runAllChecks(ctx, undefined, names);
    const dir = join(tmp(), "rec");
    saveCheckContext(dir, ctx, META);
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const loaded = loadCheckContext(dir);
    const after = await runAllChecks({ ...loaded.ctx, outDir: tmp() }, undefined, names);

    expect(before.length).toBe(4);
    const view = (rs: typeof before) =>
      rs
        .map((r) => ({ name: r.name, status: r.status, issues: r.issues.map((i) => i.id).sort() }))
        .sort((x, y) => x.name.localeCompare(y.name));
    expect(view(after)).toEqual(view(before));
    // at least one check actually found something, so equal-and-empty is not what passed
    expect(before.some((r) => r.issues.length > 0)).toBe(true);
  });
});

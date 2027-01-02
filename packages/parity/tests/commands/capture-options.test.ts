import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type HeatmapReport, heatmapCommand } from "../../src/commands/heatmap.ts";
import { type RunOptions, runCommand, verdictForStoppedReads } from "../../src/commands/run.ts";
import { sectionCommand } from "../../src/commands/section.ts";
import type { CaptureOptionsRecord } from "../../src/engine/capture-options.ts";
import type { Verdict } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * #1242 on the commands, local pages only. `/write` sends a newsletter sign-up on load and reads its
 * shelf by a GraphQL POST; `/plain` sends nothing (the false-positive fixture); `/opaque` draws its
 * shelf from a JSON POST no rule describes, so `--block-writes` stops it on both sides alike.
 */
let server: Server;
let base = "";
const arrived: string[] = [];

const shell = (script: string) => `<!doctype html><html><body style="margin:0;font:16px sans-serif">
<div id="banner" style="height:40px;background:#222"><button id="onetrust-accept-btn-handler" onclick="document.getElementById('banner').remove()">Accept</button></div>
<ul id="shelf" style="height:120px">loading</ul><script>${script}</script></body></html>`;
const PAGES: Record<string, string> = {
  "/write": shell(`
    fetch('/newsletter', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a%40example.com' });
    fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'query { products }' }) })
      .then((r) => r.text()).then((t) => { document.getElementById('shelf').textContent = t; });`),
  "/plain": shell("document.getElementById('shelf').textContent = 'product A, product B';"),
  "/broken": "<h1>Server error</h1>",
  "/opaque": shell(`
    fetch('/api/shelf', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"page":1}' })
      .then((r) => r.text()).then((t) => { document.getElementById('shelf').textContent = t; }, () => { document.getElementById('shelf').textContent = ''; });`),
};

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "GET") arrived.push(`${req.method} ${req.url}`);
      if (req.url === "/graphql" || req.url === "/api/shelf")
        return res.end("product A, product B");
      res.setHeader("content-type", "text/html");
      if (req.url === "/broken") res.statusCode = 500;
      // Down for phones only, the same on both sides; on a desktop `?new` is another page.
      if (req.url?.startsWith("/phone-down")) {
        const phone = /Mobile/.test(req.headers["user-agent"] ?? "");
        res.statusCode = phone ? 500 : 200;
        return res.end(phone ? "<h1>Server error</h1>" : `<h1>shelf ${req.url}</h1>`);
      }
      if (req.url === "/gone") res.statusCode = 404;
      res.end(PAGES[req.url ?? ""] ?? "<p>404</p>");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const tmp = makeTmpDir("parity-capture-options-");
afterAll(() => tmp.cleanup());
afterEach(() => vi.restoreAllMocks());

/** `heatmap --json` on `path` on both sides; the report and the exit code. */
async function heatmap(path: string, capture?: Parameters<typeof heatmapCommand>[0]["capture"]) {
  arrived.length = 0;
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((s: unknown) => void out.push(String(s)));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const code = await heatmapCommand({
    prod: `${base}${path}`,
    cand: `${base}${path}`,
    viewports: "desktop",
    wait: "200",
    outDir: tmp.path,
    json: true,
    ...(capture ? { capture } : {}),
  });
  vi.restoreAllMocks();
  const line = out.find((l) => l.startsWith("{"));
  return {
    code,
    report: JSON.parse(line ?? "null") as HeatmapReport,
    raw: line ?? "",
    arrived: [...arrived],
  };
}

describe("heatmap", () => {
  it("--block-writes: the on-load write does not arrive, the read by POST does, and the page still matches", async () => {
    const r = await heatmap("/write", { blockWrites: true });
    // Both sides read their shelf (each side loads twice: the frame and its repeat), and nothing else.
    expect(r.arrived.length).toBeGreaterThanOrEqual(2);
    expect(new Set(r.arrived)).toEqual(new Set(["POST /graphql"]));
    expect(r.report.verdict).toBe("identical");
    expect(r.report.captureOptions).toMatchObject({
      blockWrites: true,
      keepConsent: false,
      browserPath: null,
    });
    expect(r.report.captureOptions?.stopped).toEqual([
      expect.objectContaining({ method: "POST", path: "/newsletter", kind: "write" }),
    ]);
  }, 120_000);

  it("false positive: a page with nothing to block gives the same verdict with and without the option", async () => {
    const off = await heatmap("/plain");
    const on = await heatmap("/plain", { blockWrites: true });
    expect(off.report.verdict).toBe("identical");
    expect(on.report.verdict).toBe(off.report.verdict);
    expect(on.report.captureOptions?.stopped).toEqual([]);
  }, 120_000);

  it("a stopped request that may be a read turns a match into inconclusive, never identical", async () => {
    const off = await heatmap("/opaque");
    expect(off.report.verdict).toBe("identical");
    const on = await heatmap("/opaque", { blockWrites: true });
    expect(on.arrived).toEqual([]);
    expect(on.report.verdict).toBe("inconclusive");
    expect(on.report.reason).toMatch(
      /cannot tell from a read \(POST 127\.0\.0\.1:\d+\/api\/shelf\)/,
    );
    expect(on.code).toBe(2);
  }, 120_000);

  it("with no option the report carries nothing new", async () => {
    const r = await heatmap("/plain");
    expect(r.report.verdict).toBe("identical");
    expect(r.raw).not.toContain("captureOptions");
  }, 120_000);

  it("a browser path that does not exist is inconclusive, with nothing compared", async () => {
    const r = await heatmap("/plain", { browserPath: "/nonexistent/chromium" });
    expect(r.code).toBe(2);
    expect(r.report.verdict).toBe("inconclusive");
    expect(r.report.answer).toBe("error");
    expect(r.report.viewports).toEqual([]);
    expect(r.report.reason).toMatch(/--browser-path \/nonexistent\/chromium: no such file/);
    expect(r.arrived).toEqual([]);
  }, 60_000);

  it("the answer's first word, and a page that failed is never `same`", async () => {
    const text = async (o: { prod: string; cand: string; viewports?: string }) => {
      const out: string[] = [];
      vi.spyOn(console, "log").mockImplementation((s: unknown) => void out.push(String(s)));
      const code = await heatmapCommand({
        ...{ viewports: "desktop", wait: "0", outDir: tmp.path },
        ...o,
      });
      vi.restoreAllMocks();
      return { code, lines: out.join("\n").split("\n") };
    };
    const plain = `${base}/plain`;
    const same = await text({ prod: plain, cand: plain });
    expect([same.code, same.lines[0]]).toEqual([
      0,
      "same: heatmap page · exit 0 · 0 pixels differ in 1 viewport(s)",
    ]);
    expect(same.lines.at(-1)).toMatch(/^full result: \S+\.json/);
    // Two equal error pages are not a match, for who reads only the exit too.
    const broken = await text({ prod: `${base}/broken`, cand: `${base}/broken` });
    expect(broken.code).toBe(2);
    expect(broken.lines[0]).toMatch(/^error: .*desktop prod: the page answered HTTP 500/);
    const gone = await text({ prod: plain, cand: "http://127.0.0.1:1/" });
    expect(gone.code).toBe(2);
    expect(gone.lines[0]).toMatch(/^error: heatmap page · exit 2 · desktop cand: /);
    const refused = await text({ prod: plain, cand: plain, viewports: "tiny" });
    expect([refused.code, refused.lines.length]).toEqual([2, 1]);
    expect(refused.lines[0]).toMatch(/^error: heatmap · exit 2 · invalid viewport/);
  }, 120_000);

  it("two equal HTTP 500 pages are inconclusive, with the side and the status; equal 404 pages still match", async () => {
    const broken = await heatmap("/broken");
    expect([broken.code, broken.report.verdict]).toEqual([2, "inconclusive"]);
    expect(broken.report.viewports[0]).toMatchObject({ verdict: "inconclusive", diffPixels: 0 });
    expect(broken.report.reason).toMatch(/prod: the page answered HTTP 500/);
    // False positive: a 404 page may be the very page a migration compares.
    const gone = await heatmap("/gone");
    expect([gone.code, gone.report.verdict, gone.report.answer]).toEqual([0, "identical", "same"]);
  }, 120_000);

  it("a base with the same error page does not make it a pass, and a real difference elsewhere still wins", async () => {
    const of = async (o: Partial<Parameters<typeof heatmapCommand>[0]>) => {
      const out: string[] = [];
      vi.spyOn(console, "log").mockImplementation((s: unknown) => void out.push(String(s)));
      const code = await heatmapCommand({
        ...{ prod: `${base}/plain`, cand: `${base}/broken`, viewports: "desktop", wait: "0" },
        ...{ outDir: tmp.path, json: true, ...o },
      });
      vi.restoreAllMocks();
      return { code, report: JSON.parse(out[0] ?? "null") as HeatmapReport };
    };
    const held = await of({ base: `${base}/broken` });
    expect([held.code, held.report.verdict]).toEqual([2, "inconclusive"]);
    const url = `${base}/phone-down`;
    const both = await of({ prod: url, cand: `${url}?new`, viewports: "mobile,desktop" });
    expect(both.report.viewports.map((v) => v.verdict)).toEqual(["inconclusive", "differs"]);
    expect([both.code, both.report.verdict]).toEqual([1, "differs"]);
  }, 120_000);
});

describe("section", () => {
  const section = async (capture?: Parameters<typeof sectionCommand>[0]["capture"]) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: unknown) => void out.push(String(s)));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const code = await sectionCommand({
      prod: `${base}/write`,
      cand: `${base}/write`,
      selector: "#banner",
      viewport: "desktop",
      wait: "200",
      outDir: tmp.path,
      outputHtml: true,
      json: true,
      ...(capture ? { capture } : {}),
    });
    vi.restoreAllMocks();
    return { code, json: JSON.parse(out.find((l) => l.startsWith("{")) ?? "null") };
  };

  it("by default the banner is accepted, so the section is gone on both sides", async () => {
    const r = await section();
    expect(r.json.prodSide.html).toBeNull();
    expect(r.json).not.toHaveProperty("captureOptions");
  }, 120_000);

  it("--keep-consent leaves the banner alone: it is there to compare", async () => {
    const r = await section({ keepConsent: true });
    expect(r.json.prodSide.html).toContain("onetrust-accept-btn-handler");
    expect(r.json.candSide.html).toContain("onetrust-accept-btn-handler");
    expect(r.code).toBe(0);
    expect(r.json.captureOptions).toEqual({
      blockWrites: false,
      keepConsent: true,
      browserPath: null,
    });
  }, 120_000);

  it("a browser path that does not exist exits 2", async () => {
    const r = await section({ browserPath: "/nonexistent/chromium" });
    expect(r.code).toBe(2);
    expect(r.json.error).toMatch(/no such file/);
  }, 60_000);
});

describe("run", () => {
  it("refuses a flow that exists to write, before anything is loaded", async () => {
    const err: string[] = [];
    vi.spyOn(console, "error").mockImplementation((s: unknown) => void err.push(String(s)));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    arrived.length = 0;
    const code = await runCommand({
      prod: `${base}/write`,
      cand: `${base}/write`,
      flows: "homepage,purchase-journey",
      flowsGiven: true,
      profile: "commerce",
      viewports: "desktop",
      failOn: "critical",
      llm: "none",
      interactive: false,
      planDir: tmp.path,
      blockWrites: true,
    } as unknown as RunOptions);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/flow\(s\) purchase-journey exist to write and are refused/);
    expect(arrived).toEqual([]);
  }, 60_000);

  const pass = { status: "pass", score: 100 } as Verdict;
  const rec = (kind: "write" | "unknown"): CaptureOptionsRecord => ({
    blockWrites: true,
    keepConsent: false,
    browserPath: null,
    stopped: [{ method: "POST", host: "acme.example.com", path: "/x", kind, why: "w", count: 1 }],
  });
  it("a pass with a stopped unknown is inconclusive; a stopped write, or no option, leaves it alone", () => {
    expect(verdictForStoppedReads(pass, rec("unknown")).status).toBe("inconclusive");
    expect(verdictForStoppedReads(pass, rec("write"))).toBe(pass);
    expect(verdictForStoppedReads(pass, undefined)).toBe(pass);
    const fail = { status: "fail", score: 40 } as Verdict;
    expect(verdictForStoppedReads(fail, rec("unknown"))).toBe(fail);
  });
});

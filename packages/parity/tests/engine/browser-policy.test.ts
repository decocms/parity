import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_DIFFERS, EXIT_INCONCLUSIVE, heatmapCommand } from "../../src/commands/heatmap.ts";
import { sectionCommand } from "../../src/commands/section.ts";
import { launchBrowser } from "../../src/engine/browser.ts";
import {
  loadBrowserPolicy,
  shouldDismissCookies,
  validatePolicy,
} from "../../src/engine/browser-policy.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// Pass-through spy: lets the "explicit path never downloads" test prove the
// installer was not spawned, without changing what any other call does.
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

/**
 * `--browser-policy` against local fixtures only. The browser tests drive a
 * real Chromium through the policy's `launch.executablePath` — which is itself
 * one of the things under test — so they need one on disk; point
 * `PARITY_TEST_CHROMIUM` at it when it is not at the Debian path.
 */
const CHROMIUM = process.env.PARITY_TEST_CHROMIUM ?? "/usr/bin/chromium";
const HAS_CHROMIUM = existsSync(CHROMIUM);

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("parity-policy-");
});
afterEach(() => tmp.cleanup());

function writePolicy(name: string, body: string): string {
  const file = join(tmp.path, name);
  writeFileSync(file, body);
  return file;
}

describe("loadBrowserPolicy", () => {
  it("rejects anything that is not a local path", async () => {
    await expect(loadBrowserPolicy("https://source.example/policy.mjs")).rejects.toThrow(
      /local file path/,
    );
    await expect(loadBrowserPolicy("data:text/javascript,export default {}")).rejects.toThrow(
      /local file path/,
    );
  });

  it("rejects a missing file instead of running without it", async () => {
    await expect(loadBrowserPolicy(join(tmp.path, "nope.mjs"))).rejects.toThrow(/not readable/);
  });

  it("rejects unknown fields, so a typo cannot silently drop an interception", () => {
    expect(() => validatePolicy({ configureContex: () => undefined })).toThrow(/unknown field/);
    expect(() => validatePolicy({ consent: "accept" })).toThrow(/consent/);
    expect(() => validatePolicy({ preparePage: "click()" })).toThrow(/must be a function/);
    expect(() => validatePolicy({ launch: { args: [] } })).toThrow(/unknown launch field/);
    expect(() => validatePolicy(null)).toThrow(/export default/);
  });

  it("reports the content hash and what the policy turns on", async () => {
    const file = writePolicy(
      "p.mjs",
      'export default { consent: "preserve", configureContext() {} };\n',
    );
    const { meta } = await loadBrowserPolicy(file);
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.bytes).toBeGreaterThan(0);
    expect(meta.consent).toBe("preserve");
    expect(meta.hooks).toEqual(["configureContext"]);
    expect(meta.executablePath).toBeNull();
  });

  it("an invalid explicit executable is an error, never a download", async () => {
    const bogus = join(tmp.path, "no-such-chromium");
    const file = writePolicy(
      "p.mjs",
      `export default { launch: { executablePath: ${JSON.stringify(bogus)} } };\n`,
    );
    await expect(loadBrowserPolicy(file)).rejects.toThrow(/browser executable not usable/);

    // And the launcher itself: the auto-install branch must not run for an
    // explicit path, even with the opt-out env var unset.
    const prev = process.env.PARITY_SKIP_PLAYWRIGHT_INSTALL;
    // biome-ignore lint/performance/noDelete: an env var set to "undefined" is still set.
    delete process.env.PARITY_SKIP_PLAYWRIGHT_INSTALL;
    vi.mocked(spawnSync).mockClear();
    try {
      await expect(launchBrowser({ executablePath: bogus })).rejects.toThrow(
        /failed to launch from/,
      );
      expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
    } finally {
      if (prev !== undefined) process.env.PARITY_SKIP_PLAYWRIGHT_INSTALL = prev;
    }
  });

  it("keeps auto-accept as the default consent mode", () => {
    expect(shouldDismissCookies(undefined)).toBe(true);
    expect(shouldDismissCookies({})).toBe(true);
    expect(shouldDismissCookies({ consent: "preserve" })).toBe(false);
  });
});

describe.skipIf(!HAS_CHROMIUM)("heatmap / section with a browser policy (local fixtures)", () => {
  let server: Server;
  let base: string;
  const hits: Array<{ method: string; path: string }> = [];

  const box = (color: string) =>
    `<div id="s" style="width:200px;height:120px;background:${color}"></div>`;
  const PAGES: Record<string, string> = {
    "/red": box("#c00"),
    "/blue": box("#00c"),
    "/post-on-load": `${box("#0a0")}<script>fetch("/write",{method:"POST",body:"x"}).catch(()=>{})</script>`,
    "/consent": `${box("#333")}<div id="banner">We use cookies <button id="onetrust-accept-btn-handler" onclick="fetch('/consent-accepted',{method:'POST'}).catch(()=>{})">Accept All Cookies</button></div>`,
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      hits.push({ method: req.method ?? "GET", path });
      const body = PAGES[path];
      if (req.method === "GET" && body) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body style="margin:0">${body}</body></html>`);
        return;
      }
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    hits.length = 0;
  });

  const launchOnly = `launch: { executablePath: ${JSON.stringify(CHROMIUM)} }`;
  const blockPosts = `async configureContext(ctx) {
    await ctx.route("**/*", (route) =>
      route.request().method() === "GET" ? route.continue() : route.abort());
  }`;

  /** Run the heatmap with `--json` and return its exit code + parsed report. */
  async function heatmap(prodPath: string, candPath: string, policyBody: string, selector = "#s") {
    const policy = writePolicy(`policy-${Math.random().toString(16).slice(2)}.mjs`, policyBody);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a) => {
      lines.push(a.join(" "));
    });
    try {
      const code = await heatmapCommand({
        prod: `${base}${prodPath}`,
        cand: `${base}${candPath}`,
        selector,
        viewports: "desktop",
        wait: "0",
        outDir: join(tmp.path, "out"),
        json: true,
        browserPolicy: policy,
      });
      const json = lines.find((l) => l.startsWith("{"));
      return { code, report: json ? JSON.parse(json) : null };
    } finally {
      spy.mockRestore();
    }
  }

  const writes = () => hits.filter((h) => h.method !== "GET");

  it("reproduces the gap: without interception the on-load POST reaches the server", async () => {
    await heatmap("/post-on-load", "/post-on-load", `export default { ${launchOnly} };`);
    expect(writes().map((h) => h.path)).toContain("/write");
  }, 90_000);

  it("configureContext blocks the on-load POST before it reaches the server", async () => {
    const { report } = await heatmap(
      "/post-on-load",
      "/post-on-load",
      `export default { ${launchOnly}, ${blockPosts} };`,
    );
    // Floor: the pages were actually loaded, so "no writes" is not an empty read.
    expect(hits.filter((h) => h.path === "/post-on-load").length).toBeGreaterThanOrEqual(2);
    expect(writes()).toEqual([]);
    expect(report.browserPolicy.hooks).toEqual(["configureContext"]);
    expect(report.browserPolicy.executablePath).toBe(CHROMIUM);
    expect(report.browserPolicy.sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 90_000);

  it("default consent mode still auto-clicks accept (backward compatible)", async () => {
    await heatmap("/consent", "/consent", `export default { ${launchOnly} };`);
    expect(hits.some((h) => h.path === "/consent-accepted")).toBe(true);
  }, 90_000);

  it('consent "preserve" never clicks accept', async () => {
    const { report } = await heatmap(
      "/consent",
      "/consent",
      `export default { ${launchOnly}, consent: "preserve" };`,
    );
    expect(hits.filter((h) => h.path === "/consent").length).toBeGreaterThanOrEqual(2);
    expect(hits.some((h) => h.path === "/consent-accepted")).toBe(false);
    expect(report.browserPolicy.consent).toBe("preserve");
  }, 90_000);

  it("a throwing setup hook is reported as inconclusive, never identical", async () => {
    const { code, report } = await heatmap(
      "/red",
      "/red",
      `export default { ${launchOnly}, configureContext() { throw new Error("route setup broke"); } };`,
    );
    expect(code).toBe(EXIT_INCONCLUSIVE);
    expect(report.verdict).toBe("inconclusive");
    expect(JSON.stringify(report)).toContain("configureContext failed: route setup broke");
    // Nothing navigated: the hook runs before the first page exists.
    expect(hits).toEqual([]);
  }, 90_000);

  it("a throwing preparePage hook is inconclusive too", async () => {
    const { code } = await heatmap(
      "/red",
      "/red",
      `export default { ${launchOnly}, preparePage() { throw new Error("no such button"); } };`,
    );
    expect(code).toBe(EXIT_INCONCLUSIVE);
  }, 90_000);

  it("the strict comparator still catches a real difference under a policy", async () => {
    const { code, report } = await heatmap(
      "/red",
      "/blue",
      `export default { ${launchOnly}, ${blockPosts}, consent: "preserve" };`,
    );
    expect(report.verdict).toBe("differs");
    expect(code).toBe(EXIT_DIFFERS);
  }, 90_000);

  it("and still says inconclusive when nothing comparable was captured", async () => {
    const { code, report } = await heatmap(
      "/red",
      "/red",
      `export default { ${launchOnly}, ${blockPosts} };`,
      "#does-not-exist",
    );
    expect(report.verdict).toBe("inconclusive");
    expect(code).toBe(EXIT_INCONCLUSIVE);
  }, 90_000);

  it("section: a failing hook exits 2 instead of comparing empty sides", async () => {
    const policy = writePolicy(
      "section.mjs",
      `export default { ${launchOnly}, configureContext() { throw new Error("nope"); } };`,
    );
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const code = await sectionCommand({
        prod: `${base}/red`,
        cand: `${base}/red`,
        selector: "#s",
        viewport: "desktop",
        wait: "0",
        outDir: join(tmp.path, "sec"),
        json: true,
        screenshot: true,
        browserPolicy: policy,
      });
      expect(code).toBe(2);
      expect(hits).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 90_000);
});

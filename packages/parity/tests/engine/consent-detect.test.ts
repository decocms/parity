import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { isTagContainer } from "../../src/checks/lib/tag-manager.ts";
import { heatmapCommand } from "../../src/commands/heatmap.ts";
import { launchBrowser } from "../../src/engine/browser.ts";
import {
  type CaptureOptionSet,
  captureRules,
  parseConsent,
} from "../../src/engine/capture-options.ts";
import { attachCollectors } from "../../src/engine/collect.ts";
import { detectConsent } from "../../src/engine/consent-detect.ts";
import { acceptCookieBanner } from "../../src/engine/cookie-banner.ts";
import {
  loadCheckContext,
  recordingRules,
  saveCheckContext,
  saveFetchLog,
} from "../../src/storage/capture-store.ts";
import type { FlowCapture, Side } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * `--block-tags`, `--consent` and the discovery, in a real Chromium on local pages. The store keeps its consent in one
 * localStorage key. Accepting also writes `consent_visitor`, an analytics cookie named as if it were the consent.
 */
let server: Server;
let base = "";
const banner = (shown: string, onAccept: string) => `<!doctype html><html><head><script>
window.dataLayer = window.dataLayer || []; dataLayer.push({ event: 'pageView' });
</script><script src="/assets/gtm.js"></script>
<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-ACME1"></script></head>
<body style="margin:0"><h1>Acme</h1><script>
if (${shown}) setTimeout(() => {
  const b = document.createElement('div'); b.id = 'banner';
  b.innerHTML = '<p>We use cookies.</p><button id="no">Rejeitar cookies</button><button id="onetrust-accept-btn-handler">Accept</button>';
  document.body.append(b);
  b.querySelector('#no').onclick = () => { localStorage.setItem('acme_choice', 'B'); b.remove(); };
  b.querySelector('#onetrust-accept-btn-handler').onclick = () => { ${onAccept}; b.remove(); };
}, 200);
</script></body></html>`;
const ANALYTICS = "document.cookie = 'consent_visitor=' + Math.random()";
const PAGES: Record<string, string> = {
  "/": banner(
    "!localStorage.getItem('acme_choice')",
    `${ANALYTICS}; localStorage.setItem('acme_choice', 'A')`,
  ),
  "/cookie": banner(
    "!/choice=1/.test(document.cookie)",
    `${ANALYTICS}; document.cookie = 'choice=1'`,
  ),
  // The answer is kept nowhere a preset can reach: the banner comes back whatever is set.
  "/always": banner("true", `${ANALYTICS}; localStorage.setItem('acme_choice', 'A')`),
  "/none": "<h1>Acme</h1>",
};

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/assets/gtm.js") {
      res.setHeader("content-type", "text/javascript");
      return res.end("window.ownScript = true;");
    }
    const page = PAGES[req.url ?? ""];
    res.statusCode = page ? 200 : 404;
    res.setHeader("content-type", "text/html");
    res.end(page ?? "<p>404</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const withBrowser = async <T>(capture: CaptureOptionSet | undefined, fn: (b: Browser) => Promise<T>) => {
  const b = await launchBrowser({ headless: true, capture });
  try {
    return await fn(b);
  } finally {
    await b.close();
  }
};

/** Load `/`; the container is answered by the test, so nothing leaves the machine. */
const visit = (asked?: CaptureOptionSet) =>
  withBrowser(captureRules(asked, undefined, [base]).capture, async (b) => {
    const page = await b.newPage();
    await page.context().route("https://www.googletagmanager.com/**", (r) =>
      r.fulfill({
        contentType: "text/javascript",
        body: "window.container = true; dataLayer.push({ event: 'gtm.load' });",
      }),
    );
    const seen = attachCollectors(page);
    await page.goto(`${base}/`);
    await page.waitForTimeout(600);
    const state = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      return {
        container: !!w.container,
        own: !!w.ownScript,
        events: (w.dataLayer as Array<{ event: string }>).map((e) => e.event),
        banner: !!document.getElementById("banner"),
        choice: localStorage.getItem("acme_choice"),
      };
    });
    return { ...state, errors: seen.console, clicked: await acceptCookieBanner(page) };
  });

describe("--block-tags and --consent in a real Chromium", () => {
  it("no option: the container runs, the banner shows and is clicked", async () => {
    const r = await visit();
    expect(r).toMatchObject({ container: true, own: true, banner: true, choice: null });
    expect(r.clicked).toBe(true);
  }, 60_000);

  it("the container never runs; the store's own gtm.js and its dataLayer do, and no error is the page's", async () => {
    const r = await visit({ blockTags: true });
    expect(r).toMatchObject({ container: false, own: true, events: ["pageView"], errors: [] });
  }, 60_000);

  it("blocks it beside --block-writes too", async () => {
    const r = await visit({ blockTags: true, blockWrites: true });
    expect(r).toMatchObject({ container: false, own: true });
  }, 60_000);

  it("the consent is there before the page's scripts, and the banner is never clicked", async () => {
    const r = await visit({ consent: { where: "storage", name: "acme_choice", value: "A" } });
    expect(r).toMatchObject({ banner: false, choice: "A", clicked: false });
  }, 60_000);

  it("is set on the compared sites only", async () => {
    const consent = { where: "storage" as const, name: "acme_choice", value: "A" };
    await withBrowser({ consent, sites: ["https://www.example.com/"] }, async (b) => {
      const page = await b.newPage();
      await page.goto(`${base}/`);
      expect(await page.evaluate(() => localStorage.length)).toBe(0);
    });
    await withBrowser(
      { consent: { ...consent, where: "cookie" }, sites: ["https://www.example.com/"] },
      async (b) => {
        const ctx = await b.newContext();
        // Host-only (no leading dot): another subdomain never gets it.
        expect((await ctx.cookies()).map((c) => c.domain).sort()).toEqual([
          "example.com",
          "www.example.com",
        ]);
      },
    );
    await expect(launchBrowser({ headless: true, capture: { consent } })).rejects.toThrow(
      /no site to set it on/,
    );
  }, 60_000);

  it("heatmap: the same two sides under both options, said in the report", async () => {
    const tmp = makeTmpDir("parity-consent-");
    const out: string[] = [];
    const log = console.log;
    console.log = (s: unknown) => void out.push(String(s));
    try {
      const consent = { where: "storage" as const, name: "acme_choice", value: "A" };
      await heatmapCommand({
        ...{ prod: `${base}/`, cand: `${base}/`, viewports: "desktop", wait: "300" },
        ...{ outDir: tmp.path, json: true, capture: { blockTags: true, consent } },
      });
      const report = JSON.parse(out.find((l) => l.startsWith("{")) ?? "null");
      expect(report.verdict).toBe("identical");
      expect(report.captureOptions).toMatchObject({ blockTags: true, consent });
    } finally {
      console.log = log;
      tmp.cleanup();
    }
  }, 120_000);
});

describe("isTagContainer", () => {
  it.each([
    ["https://www.googletagmanager.com/gtm.js?id=GTM-ACME1", true],
    ["https://tags.tiqcdn.com/utag/acme/main/prod/utag.js", true],
    ["https://assets.adobedtm.com/abc/launch-123.min.js", true],
    // False positives: the store's own code, another host naming it, a tag the page carries itself.
    ["https://www.example.com/assets/gtm.js", false],
    ["https://www.example.com/r?to=https://www.googletagmanager.com/gtm.js", false],
    ["https://www.googletagmanager.com/gtag/js?id=G-1", false],
    ["not a url", false],
  ])("%s → %s", (url, is) => expect(isTagContainer(url)).toBe(is));
});

describe("detectConsent", () => {
  const detect = (path: string) =>
    withBrowser({ blockTags: true }, (b) =>
      detectConsent(b, `${base}${path}`, { waitMs: 2_000 }),
    );

  it("finds the one localStorage key, proven, with its value after a reject", async () => {
    expect(await detect("/")).toMatchObject({
      ...{ found: true, where: "storage", name: "acme_choice", accept: "A", reject: "B" },
    });
  }, 90_000);

  it("finds a cookie, and not the analytics one that changed with it", async () => {
    const f = await detect("/cookie");
    expect(f).toMatchObject({ found: true, where: "cookie", name: "choice", accept: "1" });
    // Rejecting writes another entry: this one has no value then.
    expect(f.reject).toBeNull();
  }, 90_000);

  it("a banner that stays with every entry preset is not proven", async () => {
    const f = await detect("/always");
    expect(f.found).toBe(false);
    expect(f.reason).toMatch(/not proven: with each of 2 of the 2 entries/);
  }, 90_000);

  it("no banner, and a page that failed, are not found, each with its reason", async () => {
    expect(await detect("/none")).toMatchObject({
      found: false,
      reason: expect.stringContaining("no consent banner was found"),
    });
    expect((await detect("/gone")).reason).toMatch(/did not load \(HTTP 404\)/);
  }, 60_000);
});

describe("what was not measured with the tags blocked", () => {
  const step = (side: Side, event: string): FlowCapture => ({
    ...{ flow: "purchase-journey" as const, side, viewport: "mobile" as const, pages: [] },
    ...{ totalDurationMs: 1, dataLayerCovered: true },
    steps: [
      {
        ...{ step: 0, name: "pdp", side, viewport: "mobile" as const, status: "ok" as const },
        ...{ durationMs: 1, screenshotPath: "", dataLayer: [{ event, keys: [] }] },
      },
    ],
  });
  const results = async (cand: string, tagsBlocked: boolean) => {
    const page = makePageCapture({ url: "https://www.example.com/" });
    const ctx = makeContext({
      ...{ prodPages: [page], candPages: [{ ...page, side: "cand" }] },
      ...{ prodFlows: [step("prod", "productView")], candFlows: [step("cand", cand)] },
    });
    const names = ["analytics-beacon-parity", "third-party-scripts-parity", "datalayer-diff"];
    const all = await runAllChecks({ ...ctx, tagsBlocked }, undefined, new Set(names));
    return Object.fromEntries(all.map((r) => [r.name, r]));
  };

  it("the checks of vendor requests are skipped, never passed; without the option they judge", async () => {
    const on = await results("productView", true);
    for (const n of ["analytics-beacon-parity", "third-party-scripts-parity"])
      expect(on[n]).toMatchObject({
        status: "skipped",
        summary: expect.stringContaining("not measured: tags were blocked"),
      });
    const off = await results("productView", false);
    expect(off["analytics-beacon-parity"]?.status).toBe("pass");
  });

  it("the dataLayer the store's own code fills is still compared, and says what was not", async () => {
    const same = (await results("productView", true))["datalayer-diff"];
    expect(same).toMatchObject({ status: "pass", compared: 1 });
    expect(same?.summary).toMatch(/events pushed by the tags themselves were not measured/);
    const lost = (await results("other", true))["datalayer-diff"];
    expect(lost?.issues.map((i) => i.id)).toEqual([
      "datalayer-diff:missing:mobile/purchase-journey/pdp:productView",
    ]);
    expect((await results("productView", false))["datalayer-diff"]?.summary).not.toMatch(/blocked|block-tags/);
  });

  it("a recording carries it to its replay and to who compares with it", () => {
    const tmp = makeTmpDir("parity-consent-rec-");
    try {
      const rules = { blockTags: true, consent: parseConsent("cookie:choice=1") };
      const meta = { prodUrl: "https://www.example.com", candUrl: "https://www.example.com" };
      saveCheckContext(`${tmp.path}/with`, makeContext(), { ...meta, captureOptions: rules });
      saveCheckContext(`${tmp.path}/without`, makeContext(), meta);
      for (const d of ["with", "without"])
        saveFetchLog(`${tmp.path}/${d}`, { formatVersion: 1, entries: [] });
      expect(recordingRules(`${tmp.path}/with`)).toEqual(rules);
      expect(loadCheckContext(`${tmp.path}/with`).ctx.tagsBlocked).toBe(true);
      expect(recordingRules(`${tmp.path}/without`)).toBeUndefined();
      expect(loadCheckContext(`${tmp.path}/without`).ctx).not.toHaveProperty("tagsBlocked");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("a recording's rules", () => {
  const consent = parseConsent("storage:acme_choice={\"a\":\"b=c\"}");
  const sites = ["https://www.example.com/", undefined, "http://localhost:3000/"];

  it("are taken when nothing is asked, or when what is asked is among them", () => {
    expect(consent).toEqual({ where: "storage", name: "acme_choice", value: '{"a":"b=c"}' });
    const recorded = { blockTags: true, consent };
    const taken = { blockTags: true, consent, sites: [sites[0], sites[2]] };
    expect(captureRules(undefined, recorded, sites)).toEqual({ capture: taken, mismatch: null });
    expect(captureRules({ blockTags: true }, recorded, sites).capture).toEqual(taken);
    expect(captureRules({ browserPath: "/x" }, recorded, sites)).toEqual({
      capture: { ...taken, browserPath: "/x" },
      mismatch: null,
    });
    expect(captureRules(undefined, { keepConsent: true }, sites).capture).toEqual({
      keepConsent: true,
    });
  });

  it("no rule on either side stays no option at all", () => {
    expect(captureRules(undefined, undefined, sites)).toEqual({ capture: undefined, mismatch: null });
  });

  it("an option asked for that contradicts them is a mismatch, and only it stands", () => {
    const other = { ...consent, value: "B" };
    const r = captureRules({ consent: other }, { blockTags: true, consent }, sites);
    expect(r.mismatch).toMatch(/--consent was storage:acme_choice=.* in the recording and is storage:acme_choice=B now/);
    expect(r.capture).not.toHaveProperty("blockTags");
    expect(captureRules({ blockTags: true }, undefined, sites).mismatch).toMatch(
      /--block-tags was off in the recording/,
    );
  });

  it("refuses a consent it cannot read", () => {
    for (const bad of ["acme=A", "storage:acme", "session:a=b", "cookie:=x"])
      expect(() => parseConsent(bad)).toThrow(/use cookie:/);
  });
});

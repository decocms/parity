import { afterEach, describe, expect, it } from "vitest";
import { urlCompatSweep } from "../../src/checks/url-compat-sweep.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const PROD = "https://www.store.com";
const CAND = "https://store-tanstack.example.dev";
const LEGACY = "/camisa-azul-1234567-890/p";

const sitemap = (...paths: string[]) =>
  `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>${PROD}${p}</loc></url>`).join("")}</urlset>`;

const ctx = (cand = CAND) =>
  makeContext({
    prodPages: [makePageCapture({ side: "prod", url: `${PROD}/`, finalUrl: `${PROD}/` })],
    candPages: [makePageCapture({ side: "cand", url: `${cand}/`, finalUrl: `${cand}/` })],
  });

let restore = () => {};
afterEach(() => restore());

/** prod: every path answers 200 (and its slash twin 200); `cand` decides the candidate's answer. */
function serve(candAnswer: (path: string) => { status: number; headers?: Record<string, string> }) {
  const m = mockFetch((url) => {
    const u = new URL(url);
    if (u.origin === PROD && u.pathname === "/sitemap.xml") return { status: 200, body: sitemap(LEGACY) };
    if (u.origin === PROD) return { status: 200, body: "<html></html>" };
    return { body: "", ...candAnswer(u.pathname) };
  });
  restore = m.restore;
}

describe("urlCompatSweep", () => {
  it("is skipped, not pass, when prod's sitemap is empty", async () => {
    restore = mockFetch(() => undefined).restore;
    const r = await urlCompatSweep(ctx());
    expect(r.status).toBe("skipped");
  });

  it("is skipped with no captured pages, without fetching", async () => {
    const m = mockFetch(() => undefined);
    restore = m.restore;
    expect((await urlCompatSweep(makeContext())).status).toBe("skipped");
    expect(m.calls).toEqual([]);
  });

  it("passes when cand answers the legacy slug and its slash twin like prod, and counts both", async () => {
    serve(() => ({ status: 200 }));
    const r = await urlCompatSweep(ctx());
    expect(r.status).toBe("pass");
    expect(r.summary).toMatch(/^2 URL/);
  });

  it("fails when cand 404s a URL prod serves", async () => {
    serve((p) => ({ status: p === LEGACY ? 404 : 200 }));
    const r = await urlCompatSweep(ctx());
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.id).toBe(`url-compat:gone:${LEGACY}`);
    expect(r.issues[0]?.inconclusive).toBeUndefined();
  });

  it("false-positive fixture: a 404 on cand for a URL prod also 404s is not compared", async () => {
    const m = mockFetch((url) => {
      const u = new URL(url);
      if (u.pathname === "/sitemap.xml") return { status: 200, body: sitemap("/gone") };
      return { status: 404, body: "" };
    });
    restore = m.restore;
    const r = await urlCompatSweep(ctx());
    expect(r.status).toBe("skipped");
  });

  it("flags a redirect to a different target as inconclusive when both redirect", async () => {
    const m = mockFetch((url) => {
      const u = new URL(url);
      if (u.pathname === "/sitemap.xml") return { status: 200, body: sitemap("/a") };
      const to = u.origin === PROD ? "/new" : "/other";
      return { status: 301, body: "", headers: { location: to } };
    });
    restore = m.restore;
    const r = await urlCompatSweep(ctx());
    expect(r.status).toBe("warn");
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
  });

  it("a localhost cand downgrades every finding to inconclusive", async () => {
    serve(() => ({ status: 404 }));
    const r = await urlCompatSweep(ctx("http://localhost:3000"));
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.status).toBe("warn");
  });

  it("bounds the sample", async () => {
    const many = Array.from({ length: 200 }, (_, i) => `/p${i}/p`);
    const m = mockFetch((url) => {
      const u = new URL(url);
      if (u.pathname === "/sitemap.xml") return { status: 200, body: sitemap(...many) };
      return { status: 200, body: "" };
    });
    restore = m.restore;
    await urlCompatSweep(ctx());
    // sitemap + (20 paths x 2 slash variants) x 2 sides
    expect(m.calls.length).toBeLessThanOrEqual(1 + 20 * 2 * 2 + 2);
  });
});

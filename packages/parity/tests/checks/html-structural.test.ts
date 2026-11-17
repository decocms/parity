import { describe, expect, it } from "vitest";
import { htmlStructuralDiff } from "../../src/checks/html-structural.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const baseHtml = (extra = "") =>
  `<!doctype html><html><head><title>X</title></head><body>${extra}</body></html>`;

describe("htmlStructuralDiff", () => {
  it("passes when DOM counts match within tolerance", () => {
    const html = baseHtml("<h1>x</h1><a href='/a'>a</a><a href='/b'>b</a>");
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html })],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("flags count divergence beyond tolerance (default 2)", () => {
    const prodHtml = baseHtml(`<h1>x</h1>${"<a href='/a'>a</a>".repeat(15)}`);
    const candHtml = baseHtml("<h1>x</h1>");
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.summary).toMatch(/links/);
  });

  it("names WHICH links differ, not only how many (reorder, trailing slash and tracking params are not differences)", () => {
    const prodHtml = baseHtml(`<h1>x</h1>${"<a href='/keep/'>k</a>".repeat(3)}<a href='/lost-1'>l</a><a href='/lost-2?utm_source=z'>l</a><a href='/lost-3'>l</a><a href='/lost-4'>l</a>`);
    const candHtml = baseHtml("<h1>x</h1><a href='/new'>n</a><a href='/keep'>k</a><a href='/keep#h'>k</a><a href='/keep'>k</a>");
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    const d = r.issues[0]?.details ?? "";
    expect(d).toMatch(/links only on prod \(4\): .*\/lost-1.*\/lost-2.*\/lost-3.*\/lost-4/);
    expect(d).toMatch(/links only on cand \(1\): \/new/);
    expect(d).not.toMatch(/keep/);
  });

  it("demotes an img-only count delta to informational (low + inconclusive), not fail (#252)", () => {
    const prodHtml = baseHtml(`${"<img src='/a.jpg'/>".repeat(60)}`);
    const candHtml = baseHtml(`${"<img src='/a.jpg'/>".repeat(20)}`);
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.status).toBe("warn");
    const info = r.issues.find((i) => i.id.includes("counts-informational"));
    expect(info?.severity).toBe("low");
    expect(info?.inconclusive).toBe(true);
    expect(info?.summary).toMatch(/únicas por src/);
    // no blocking structural issue
    expect(r.issues.some((i) => i.severity === "high")).toBe(false);
  });

  it("still fails on a structural (non-img) count divergence alongside an img delta", () => {
    const prodHtml = baseHtml(
      `<form></form><form></form><form></form><form></form>${"<img src='/a.jpg'/>".repeat(60)}`,
    );
    const candHtml = baseHtml("");
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.id.includes("counts:") && i.severity === "high")).toBe(true);
  });

  it("flags deco sections present in prod but missing in cand", () => {
    const prodHtml = baseHtml(`<div data-section="Hero"></div><div data-section="Footer"></div>`);
    const candHtml = baseHtml(`<div data-section="Footer"></div>`);
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.status).toBe("fail");
    const sectionIssue = r.issues.find((i) => i.id.includes("deco-missing"));
    expect(sectionIssue?.summary).toMatch(/Hero/);
  });

  it("does NOT flag sections that exist only in cand", () => {
    const prodHtml = baseHtml(`<div data-section="Hero"></div>`);
    const candHtml = baseHtml(`<div data-section="Hero"></div><div data-section="Extra"></div>`);
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    // Extras in cand are not regressions
    const sectionIssue = r.issues.find((i) => i.id.includes("deco-missing"));
    expect(sectionIssue).toBeUndefined();
  });

  it("emits both count and deco issues when both fail", () => {
    const prodHtml = baseHtml(`<div data-section="Hero"></div>${"<a href='/a'>a</a>".repeat(20)}`);
    const candHtml = baseHtml("");
    const r = htmlStructuralDiff(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.issues.length).toBeGreaterThanOrEqual(2);
  });

  describe("script count (bundling, not structure)", () => {
    const run = (prodHtml: string, candHtml: string) =>
      htmlStructuralDiff(
        makeContext({
          prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
          candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
        }),
      );
    const scripts = (n: number) => "<script src='/a.js'></script>".repeat(n);

    it("a script drop alone is informational, not a high (57 -> 7 shape)", () => {
      const r = run(baseHtml(`<h1>x</h1>${scripts(57)}`), baseHtml(`<h1>x</h1>${scripts(7)}`));
      expect(r.issues.some((i) => i.severity === "high")).toBe(false);
      const info = r.issues.find((i) => i.id.startsWith("html-structural:scripts-informational:"));
      expect(info?.inconclusive).toBe(true);
      expect(r.status).not.toBe("fail");
    });

    it("a script drop does not hide a real button loss on the same page", () => {
      const btn = (n: number) => "<button>b</button>".repeat(n);
      const r = run(
        baseHtml(`${btn(20)}${scripts(57)}`),
        baseHtml(`${btn(10)}${scripts(7)}`),
      );
      const high = r.issues.find((i) => i.severity === "high");
      expect(high?.summary).toMatch(/buttons: 20→10/);
      expect(high?.summary).not.toMatch(/scripts/);
    });

    it("cand shipping many MORE scripts is still judged", () => {
      const r = run(baseHtml(scripts(3)), baseHtml(scripts(30)));
      expect(r.status).toBe("fail");
      expect(r.issues[0]?.summary).toMatch(/scripts: 3→30/);
    });
  });
});

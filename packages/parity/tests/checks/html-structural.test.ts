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

    it("FALSE POSITIVE: cand shipping many MORE scripts is recorded, not judged", () => {
      const r = run(baseHtml(scripts(3)), baseHtml(scripts(30)));
      expect(r.status).toBe("warn");
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]).toMatchObject({ severity: "low", inconclusive: true });
      expect(r.issues[0]?.summary).toMatch(/^Mais <script>.*scripts: 3→30/);
    });

    it("more scripts do not hide iframes or forms the same page lost", () => {
      const r = run(
        baseHtml(`${"<form></form>".repeat(4)}${"<iframe></iframe>".repeat(5)}`),
        baseHtml(scripts(30)),
      );
      expect(r.status).toBe("fail");
      const high = r.issues.find((i) => i.severity === "high");
      expect(high?.summary).toMatch(/forms: 4→0/);
      expect(high?.summary).toMatch(/iframes: 5→0/);
      expect(high?.summary).not.toMatch(/scripts/);
    });
  });

  describe("links and controls: what is missing counts, what is more does not", () => {
    const page = (side: "prod" | "cand", url: string, html: string, serverHtml?: string) =>
      makePageCapture({ url, finalUrl: url, side, html, pairKey: "/", ...(serverHtml ? { serverHtml } : {}) });
    const run = (prod: string, cand: string, candUrl = "http://127.0.0.1:3000/", prodServer?: string) =>
      htmlStructuralDiff(
        makeContext({
          prodPages: [page("prod", "https://example.com/", prod, prodServer)],
          candPages: [page("cand", candUrl, cand, baseHtml('<div id="root"></div>'))],
        }),
      );
    const high = (r: ReturnType<typeof run>) => r.issues.filter((i) => i.severity === "high");
    const inputs = (n: number) => "<input type='text'>".repeat(n);
    const root = (s: string) => `<div id="root">${s}</div>`;
    const vendor = `<div id="a11y-bar">${"<button>x</button>".repeat(5)}</div><section id="cookies">${inputs(3)}</section>`;
    const shell = baseHtml(root(""));

    it("FALSE POSITIVE: a menu and arrows cand writes into the HTML are recorded, not judged", () => {
      const r = run(baseHtml(root("<button>a</button>")), baseHtml(root("<button>a</button>".repeat(20))));
      expect(high(r)).toEqual([]);
      expect(r.issues.find((i) => i.id.includes("surplus-informational"))).toMatchObject({
        severity: "low",
        inconclusive: true,
        summary: expect.stringContaining("buttons: 1→20"),
      });
    });
    it("FALSE POSITIVE: widgets a vendor appends to <body> are not a loss on a local candidate", () => {
      const r = run(baseHtml(root(inputs(4)) + vendor), baseHtml(root(inputs(4))), undefined, shell);
      expect(high(r)).toEqual([]);
      const note = r.issues.find((i) => i.id === "html-structural:staging-vendors");
      expect(note?.inconclusive).toBe(true);
      expect(note?.details).toContain("#a11y-bar, #cookies");
    });
    it("the site's own form stays counted beside them, also when only the browser renders it", () => {
      const r = run(baseHtml(root(inputs(8)) + vendor), baseHtml(root(inputs(4))), undefined, shell);
      expect(high(r)[0]?.summary).toContain("inputs: 8→4 (Δ-4)");
    });
    it("no server HTML recorded, or cand on the real domain: counted whole", () => {
      const [p, c] = [baseHtml(root(inputs(4)) + vendor), baseHtml(root(inputs(4)))];
      expect(high(run(p, c))[0]?.summary).toContain("buttons: 5→0");
      expect(high(run(p, c, "https://example.com/", shell))[0]?.summary).toContain("buttons: 5→0");
    });
  });

  describe("names the controls behind the count", () => {
    const details = (prodHtml: string, candHtml: string) =>
      htmlStructuralDiff(
        makeContext({
          prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: baseHtml(prodHtml) })],
          candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: baseHtml(candHtml) })],
        }),
      ).issues.find((i) => i.severity === "high")?.details ?? "";

    it("lists what only prod has, with type, name and the closest named container", () => {
      const d = details(
        `<button>Comprar</button>
         <form id="newsletter" name="news"><div>
           <input type="email" name="email" placeholder="Seu e-mail"><input type="text" name="first">
           <input type="checkbox" id="terms" aria-label="Aceito"><button type="submit">Assinar</button>
         </div></form>
         <div aria-label="Filtros"><button>Cor</button><button>Tamanho</button><button><svg></svg></button></div>`,
        "<button>comprar </button>",
      );
      expect(d).toContain('inputs only on prod (3): <input type=email> "Seu e-mail" [email] in <form "newsletter">');
      expect(d).toContain('<input type=text> [first]');
      expect(d).toContain('<input type=checkbox> "Aceito" [terms]');
      expect(d).toContain('buttons only on prod (4): <button type=submit> "Assinar" in <form "newsletter">; <button> "Cor" in <div "Filtros">');
      expect(d).toContain('<button> (no name) in <div "Filtros">');
      expect(d).not.toContain("omprar"); // present on both
    });

    it("is bounded, and folds repeated controls", () => {
      const d = details(
        `${"<button>dot</button>".repeat(8)}${Array.from({ length: 30 }, (_, i) => `<button>b${i}</button>`).join("")}`,
        "",
      );
      expect(d).toContain('<button> "dot" ×8');
      expect(d).toContain("… +21 more");
      expect(d.length).toBeLessThan(600);
    });
  });
});

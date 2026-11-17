// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { CLICK_PROBE_SOURCE } from "../../src/engine/click-probe.ts";
import type { ClickProbe } from "../../src/types/schema.ts";

/**
 * The probe's DOM classification, run against the exact shipped source text.
 *
 * happy-dom has no layout, so a small hit-tester stands in for the browser's: every element's box
 * comes from `data-rect="left,top,width,height"` (children without one share their parent's),
 * the stack is reverse document order (later and deeper paints on top, so a descendant precedes
 * its ancestors), and `pointer-events: none` elements are skipped like the real
 * `elementsFromPoint` does. What this proves is the classification (overlay walk, paint test,
 * coverage, what is beneath). Real stacking is covered by the manual Chromium run in the PR.
 */
const VW = 1000;
const VH = 1000;

function rectOf(el: Element): [number, number, number, number] {
  for (let e: Element | null = el; e; e = e.parentElement) {
    const r = e.getAttribute("data-rect");
    if (r) return r.split(",").map(Number) as [number, number, number, number];
  }
  return [0, 0, VW, VH];
}

function install(html: string): void {
  document.body.innerHTML = html;
  Object.defineProperty(window, "innerWidth", { value: VW, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: VH, configurable: true });
  const all = [document.documentElement, ...Array.from(document.querySelectorAll("*"))];
  for (const el of all) {
    el.getBoundingClientRect = () => {
      const [l, t, w, h] = rectOf(el);
      return { left: l, top: t, right: l + w, bottom: t + h, width: w, height: h } as DOMRect;
    };
  }
  const stackAt = (x: number, y: number): Element[] =>
    [...all]
      .reverse()
      .filter((el) => {
        if (el.closest("head")) return false; // display:none in a browser
        const [l, t, w, h] = rectOf(el);
        return (
          x >= l &&
          x < l + w &&
          y >= t &&
          y < t + h &&
          getComputedStyle(el).pointerEvents !== "none"
        );
      });
  document.elementsFromPoint = (x, y) => stackAt(x, y);
  document.elementFromPoint = (x, y) => stackAt(x, y)[0] ?? null;
}

// Global scope on purpose: the source is evaluated in a page, where `document` is the global.
function run(): ClickProbe {
  return new Function(`return ${CLICK_PROBE_SOURCE}(5, 5, 0.05)`)() as ClickProbe;
}

function probe(html: string): ClickProbe {
  install(html);
  return run();
}

const PAGE = `<header><a href="/c/shoes" style="color:#000">Shoes</a></header><main style="color:#000">Page</main>`;
const blocked = (p: ClickProbe) => p.points.filter((x) => x.overlay && x.under);

describe("click probe source", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("samples the whole 5x5 grid", () => {
    const p = probe(PAGE);
    expect(p.points).toHaveLength(25);
    expect(p.viewportWidth).toBe(VW);
    expect(p.points[0]).toMatchObject({ x: 100, y: 100 });
    expect(p.points[24]).toMatchObject({ x: 900, y: 900 });
  });

  it("plain page content has no overlay", () => {
    const p = probe(PAGE);
    expect(p.points.every((x) => x.overlay === null)).toBe(true);
  });

  it("a transparent full-viewport fixed div is an overlay that paints nothing, over the page", () => {
    const p = probe(
      `${PAGE}<div id="consent" class="cookie-layer" style="position:fixed;background:transparent"></div>`,
    );
    expect(blocked(p)).toHaveLength(25);
    const pt = p.points[0]!;
    expect(pt.overlay).toEqual({ selector: "div#consent.cookie-layer", kind: "fixed", coverage: 1 });
    expect(pt.paints).toBe(false);
    expect(pt.under).toBe("main");
    expect(pt.underInteractive).toBe('a "Shoes"');
  });

  it("a dimmed backdrop paints", () => {
    const p = probe(
      `${PAGE}<div id="scrim" style="position:fixed;background:rgba(0,0,0,0.5)"></div>`,
    );
    expect(p.points[0]?.paints).toBe(true);
  });

  it("a faded-out child inside a transparent layer does not make it visible", () => {
    const p = probe(
      `${PAGE}<div id="layer" style="position:fixed"><button style="opacity:0.01;color:#000;background:#fff">OK</button></div>`,
    );
    const pt = p.points.find((x) => x.hit?.startsWith("button"));
    expect(pt?.paints).toBe(false);
  });

  it("an empty open modal dialog with a transparent backdrop is invisible and page-wide", () => {
    const p = probe(
      `${PAGE}<dialog open data-rect="400,400,200,200" style="background:transparent;border:0"></dialog>`,
    );
    // happy-dom does not implement :modal, so this is a plain open dialog: kind is still dialog.
    const pt = p.points.find((x) => x.overlay?.kind === "dialog");
    expect(pt).toBeDefined();
    expect(pt?.paints).toBe(false);
    expect(pt?.overlay?.coverage).toBeCloseTo(0.04);
  });

  it("a modal dialog makes the page inert: blocked, with the first disabled control named", () => {
    install(`${PAGE}<dialog open data-rect="400,400,200,200" style="background:#fff;color:#000">hi</dialog>`);
    // happy-dom has no :modal, and a real browser lists nothing beneath a modal (inert content is
    // not hit-testable), which is the case this branch exists for.
    const dlg = document.querySelector("dialog") as HTMLElement;
    const matches = dlg.matches.bind(dlg);
    dlg.matches = (sel: string) => sel === ":modal" || matches(sel);
    document.elementsFromPoint = () => [dlg, document.documentElement];
    document.elementFromPoint = () => dlg;
    const p = run();
    const pt = p.points[0]!;
    expect(pt.overlay).toMatchObject({ kind: "dialog", coverage: 1 });
    expect(pt.under).toContain("inert");
    expect(pt.underInteractive).toBe('a "Shoes"');
  });

  it("a small fixed bar is an overlay with small coverage", () => {
    const p = probe(
      `${PAGE}<div id="bar" data-rect="0,900,1000,100" style="position:fixed;background:#fff;color:#000">cookies</div>`,
    );
    const hit = p.points.find((x) => x.overlay);
    expect(hit?.overlay?.coverage).toBe(0.1);
    expect(hit?.paints).toBe(true);
  });

  it("a fixed full-viewport wrapper around the whole page has nothing beneath it", () => {
    const p = probe(`<div id="app" style="position:fixed">${PAGE}</div>`);
    expect(p.points.every((x) => x.under === null)).toBe(true);
  });

  it("a full-viewport layer with pointer-events none is never hit", () => {
    const p = probe(`${PAGE}<div style="position:fixed;pointer-events:none"></div>`);
    expect(p.points.every((x) => x.overlay === null)).toBe(true);
  });

  it("an absolutely positioned full-viewport layer counts, a small one does not", () => {
    const big = probe(`${PAGE}<div style="position:absolute"></div>`);
    expect(big.points[0]?.overlay?.kind).toBe("absolute-cover");
    const small = probe(`${PAGE}<div data-rect="0,0,100,100" style="position:absolute"></div>`);
    expect(small.points.every((x) => x.overlay === null)).toBe(true);
  });
});

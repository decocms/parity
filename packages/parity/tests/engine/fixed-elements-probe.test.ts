// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { FIXED_ELEMENTS_SOURCE } from "../../src/engine/fixed-elements-probe.ts";
import { FixedElementsProbe } from "../../src/types/schema.ts";

/**
 * The probe's selection and landmark logic, run against the exact shipped source text. happy-dom
 * has no layout, so each element's box comes from `data-rect="left,top,width,height"`. What this
 * proves is which elements are recorded (position kind, size floor, outermost only, display:none)
 * and how they are named; the computed values themselves (backdrop-filter, rgb serialisation) are
 * the browser's, covered by the real-pair run in the PR.
 */
function install(html: string): void {
  document.body.innerHTML = html;
  Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  for (const el of document.querySelectorAll("*")) {
    el.getBoundingClientRect = () => {
      const r = el.getAttribute("data-rect")?.split(",").map(Number) ?? [0, 0, 0, 0];
      const [l, t, w, h] = r as [number, number, number, number];
      return { left: l, top: t, right: l + w, bottom: t + h, width: w, height: h } as DOMRect;
    };
  }
}

// Global scope on purpose: the source is evaluated in a page, where `document` is the global.
const run = (): FixedElementsProbe =>
  new Function(`return ${FIXED_ELEMENTS_SOURCE}(300, 0.25, 12, 30000)`)() as FixedElementsProbe;

describe("fixed elements probe", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("records wide fixed/sticky bars with a schema-valid shape and names them by landmark", () => {
    install(`
      <header style="position:fixed;top:0;opacity:0;background-color:rgba(255,255,255,0.08)" data-rect="0,0,1000,80">
        <nav><a href="/">  Acme   Store </a></nav>
      </header>
      <div style="position:sticky;top:10px" aria-label="Filters" data-rect="0,100,320,400">x</div>
      <div style="position:fixed;bottom:0" data-rect="900,700,60,60">chat</div>
      <div style="position:relative" data-rect="0,0,1000,80">not fixed</div>`);
    const p = run();
    const parsed = FixedElementsProbe.safeParse(p);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(p.elements.map((e) => [e.position, e.landmark.tag, e.landmark.label])).toEqual([
      ["sticky", "div", "Filters"], // largest first
      ["fixed", "header", "Acme Store"],
    ]);
    const header = p.elements[1];
    expect(header?.opacity).toBe(0);
    expect(header?.rect).toEqual({ x: 0, y: 0, width: 1000, height: 80 });
    expect(header?.backdropFilter).toBe("none");
    expect(p.truncated).toBe(false);
  });

  it("keeps the outermost element only, and skips display:none and zero-sized ones", () => {
    install(`
      <div style="position:fixed" data-rect="0,0,1000,80" aria-label="outer">
        <div style="position:fixed" data-rect="0,0,1000,40" aria-label="inner">x</div>
      </div>
      <div style="position:fixed;display:none" data-rect="0,0,1000,80">hidden</div>
      <div style="position:fixed" data-rect="0,0,1000,0">flat</div>`);
    expect(run().elements.map((e) => e.landmark.label)).toEqual(["outer"]);
  });

  it("skips off-canvas drawers (not on screen at load) so they cannot crowd the cap", () => {
    install(`
      <div style="position:fixed" data-rect="-600,0,600,800" aria-label="drawer left">x</div>
      <div style="position:fixed" data-rect="0,800,1000,800" aria-label="parked below">x</div>
      <div style="position:fixed" data-rect="1000,0,600,800" aria-label="drawer right">x</div>
      <header style="position:fixed" data-rect="0,0,1000,60" aria-label="bar">x</header>`);
    expect(run().elements.map((e) => e.landmark.label)).toEqual(["bar"]);
  });

  it("a page with no fixed element yields an empty list, not undefined", () => {
    install(`<div data-rect="0,0,1000,80">plain</div>`);
    expect(run().elements).toEqual([]);
  });

  it("flags truncation instead of silently dropping past the cap", () => {
    install(
      Array.from(
        { length: 14 },
        (_, i) => `<div style="position:fixed" data-rect="0,${i},1000,${50 + i}">b${i}</div>`,
      ).join(""),
    );
    const p = run();
    expect(p.elements).toHaveLength(12);
    expect(p.truncated).toBe(true);
  });
});

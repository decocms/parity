// @vitest-environment happy-dom
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { findByName, matchSignature, signatureOf } from "../../src/engine/pair.js";

// happy-dom has no layout, so boxes are zero and the positional fallback finds
// nothing — which keeps these tests about what they are for: pairing by
// content across different markup, refusing ties, and selectors that survive.
// One window per side, like the two panes: getComputedStyle needs a view.
function doc(html: string): Document {
  const d = new Window().document as unknown as Document;
  d.body.innerHTML = html;
  return d;
}

const prod = doc(`
  <div class="vtex-flex-layout-0-x-flexRow--home"><div><div>
    <div class="vtex-list-context-0-x-list--infocard-category--home">
      <div><span>Refrigeración</span></div><div><span>Cocina</span></div><div><span>Lavado</span></div>
    </div>
  </div></div></div>
  <footer><p>Refrigeración y más</p></footer>`);
const cand = doc(`
  <section data-category-blocks="true"><div>
    <div class="CategoryBlocks_categoryBlocks__grid__pMJWd">
      <a class="CategoryBlocks_categoryBlocks__block__SVJJf">Refrigeración</a>
      <a class="CategoryBlocks_categoryBlocks__block__SVJJf">Cocina</a>
      <a class="CategoryBlocks_categoryBlocks__block__SVJJf">Lavado</a>
    </div>
  </div></section>`);

describe("engine/pair", () => {
  it("names an element by a stable anchor, not a positional chain", () => {
    const grid = cand.querySelector('[class*="categoryBlocks__grid"]') as Element;
    const sig = signatureOf(grid, cand);
    expect(sig?.snapshot.selector).toBe('div[class*="CategoryBlocks_categoryBlocks__grid__"]');
    expect(cand.querySelectorAll(sig?.snapshot.selector as string)).toHaveLength(1);
    expect(sig?.words).toEqual(["refrigeración", "cocina", "lavado"]);
  });

  it("pairs by words across different markup, picking the innermost holder", () => {
    const sig = signatureOf('[class*="categoryBlocks__grid"]', cand);
    const m = matchSignature(sig as NonNullable<typeof sig>, prod);
    expect(m?.by).toBe("text");
    expect(m?.snapshot.selector).toBe("div.vtex-list-context-0-x-list--infocard-category--home");
    expect(m?.ambiguous).toBe(0);
  });

  it("counts an equally good disjoint match instead of silently taking the first", () => {
    const twice = doc(`
      <ul class="a"><li>Oferta del día</li></ul>
      <ul class="b"><li>Oferta del día</li></ul>`);
    const m = matchSignature({ words: ["oferta", "del", "día"], imageKey: null, point: { x: 0, y: 0 } }, twice);
    expect(m?.ambiguous).toBeGreaterThan(0);
  });

  it("prefers the visible twin over a hidden one with the same text", () => {
    const twins = doc(`
      <nav class="hidden" style="display:none"><a>Refrigeración</a><a>Cocina</a><a>Lavado</a></nav>
      <nav class="desktop"><a>Refrigeración</a><a>Cocina</a><a>Lavado</a></nav>`);
    const sig = { words: ["refrigeración", "cocina", "lavado"], imageKey: null, point: { x: -1, y: -1 } };
    const m = matchSignature(sig, twins);
    expect(m?.snapshot.selector).toContain("desktop");
    expect(m?.hidden).toBeUndefined();
    expect(m?.ambiguous).toBe(0);
  });

  it("flags the match hidden when only hidden elements match", () => {
    const only = doc(`
      <div style="display:none"><nav class="mobile"><a>Refrigeración</a><a>Cocina</a><a>Lavado</a></nav></div>`);
    const sig = { words: ["refrigeración", "cocina", "lavado"], imageKey: null, point: { x: -1, y: -1 } };
    const m = matchSignature(sig, only);
    expect(m?.by).toBe("text");
    expect(m?.hidden).toBe(true);
  });

  it("no words, no image, no layout → no match, not a guess", () => {
    const m = matchSignature({ words: [], imageKey: null, point: { x: -1, y: -1 } }, prod);
    expect(m).toBeNull();
  });

  it("findByName with no layout finds nothing rather than guessing", () => {
    // happy-dom boxes are 0×0: the size floor (no 100×10 "footer") rejects all.
    const d = doc('<footer class="vtex-store-footer"><a>x</a></footer>');
    expect(findByName("footer", d)).toBeNull();
    expect(findByName("", d)).toBeNull();
  });
});

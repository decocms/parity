// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  FILTER_NAME_PATTERN,
  SORT_CONTROL_PATTERN,
  SORT_OPTION_PATTERN,
} from "../../../src/checks/lib/plp-controls.ts";
import {
  CUSTOM_OPTIONS_SOURCE,
  FIND_FILTER_SOURCE,
  FIND_SORT_SOURCE,
  READ_PRODUCTS_SOURCE,
} from "../../../src/engine/flows/plp-controls.ts";

/**
 * The in-page reads of `open-filters` / `apply-sort`, run against the exact shipped source text.
 * happy-dom has no layout, so every element gets a non-empty box (what the reads call "shown");
 * what this proves is the selection logic. Real layout, drawers and settle timing are covered by
 * the Chromium run in the PR.
 */
function install(html: string): void {
  document.body.innerHTML = html;
  location.href = "https://shop.test/relogio/masculino";
  for (const el of Array.from(document.querySelectorAll("*"))) {
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }) as DOMRect;
  }
}
const run = (source: string, arg: unknown) =>
  new Function(`return ${source}(${JSON.stringify(arg)})`)();

describe("READ_PRODUCTS_SOURCE", () => {
  const read = () => run(READ_PRODUCTS_SOURCE, { selectors: [], limit: 8 });

  it("reads product paths in DOM order, once each, outside header and footer, with the live price", () => {
    install(`
      <header><a href="/camisetas/p">menu product-looking link</a></header>
      <ul>
        <li><a href="/a-1/p?skuId=1">A</a><span><s>R$ 500,00</s> R$ 400,00 <i>10x de R$ 40,00</i></span></li>
        <li><a href="/b-2/p">B</a><span>R$ 1.234,56</span></li>
        <li><a href="/a-1/p?skuId=2">A again</a></li>
        <li><a href="/c-3/p">C</a><span>sem preco</span></li>
      </ul>
      <footer><a href="/z/p">z</a></footer>`);
    const r = read();
    expect(r.ids).toEqual(["/a-1/p", "/b-2/p", "/c-3/p"]);
    expect(r.prices).toEqual([400, 1234.56, null]);
  });

  it("returns nothing on a page with no product links (the step then skips, it does not guess)", () => {
    install("<p>empty</p>");
    expect(read().ids).toEqual([]);
  });
});

describe("FIND_FILTER_SOURCE", () => {
  const find = (selectors: string[] = []) =>
    run(FIND_FILTER_SOURCE, { re: FILTER_NAME_PATTERN, selectors });

  beforeEach(() => install(""));

  it("finds the trigger by accessible name and skips a product named like a filter", () => {
    install(`
      <a href="/filtro-de-agua/p">Filtro de água</a>
      <button id="t">FILTRAR +</button>`);
    const r = find();
    expect(r.found).toBe(true);
    expect(r.via).toBe("name");
    expect(document.querySelector("[data-parity-plp-trigger]")?.id).toBe("t");
  });

  it("prefers a configured selector over the name", () => {
    install(`<button id="by-name">Filtrar</button><button id="cfg" class="x">?</button>`);
    expect(find([".x"]).via).toBe("selector");
    expect(document.querySelector("[data-parity-plp-trigger]")?.id).toBe("cfg");
  });

  it("reports facets already on the page and no trigger when there is none", () => {
    install(`<aside><input type="checkbox"><input type="checkbox"><input type="checkbox"></aside>`);
    const r = find();
    expect(r.found).toBe(false);
    expect(r.facets).toBe(3);
  });
});

describe("FIND_SORT_SOURCE / CUSTOM_OPTIONS_SOURCE", () => {
  const arg = { optRe: SORT_OPTION_PATTERN, ctlRe: SORT_CONTROL_PATTERN };

  it("finds a <select> whose options read like sort options", () => {
    install(
      `<select id="s"><option value="">Ordenar</option><option value="r" selected>Relevância</option><option value="p:asc">Menor preço</option></select>`,
    );
    const r = run(FIND_SORT_SOURCE, arg);
    expect(r.kind).toBe("select");
    expect(r.value).toBe("Relevância");
    expect(r.options.map((o: { label: string }) => o.label)).toContain("Menor preço");
  });

  it("finds a custom control by vocabulary: the trigger carries the CURRENT value, no 'ordenar' anywhere", () => {
    install(`
      <header><a href="/lancamentos">Lançamentos</a></header>
      <button id="trigger">RELEVÂNCIA</button>
      <ul><li><button>RELEVÂNCIA</button></li><li><button>MAIOR PREÇO</button></li><li><button>MENOR PREÇO</button></li></ul>`);
    const r = run(FIND_SORT_SOURCE, arg);
    expect(r.kind).toBe("custom");
    expect(r.value).toBe("RELEVÂNCIA");
    expect(document.querySelector("[data-parity-plp-sort]")?.id).toBe("trigger");
    const opts = run(CUSTOM_OPTIONS_SOURCE, { optRe: SORT_OPTION_PATTERN });
    // the header's "Lançamentos" link is a category, not an option
    expect(opts.map((o: { label: string }) => o.label)).toEqual([
      "RELEVÂNCIA",
      "MAIOR PREÇO",
      "MENOR PREÇO",
    ]);
    // no data-value on these buttons: an empty value must not read as a placeholder
    expect(opts.every((o: { value?: string }) => o.value === undefined)).toBe(true);
  });

  it("finds nothing on a page whose only 'sort-like' words are a nav link", () => {
    install(
      `<nav><a href="/lancamentos">Lançamentos</a><a href="/preco">Preço</a></nav><button>Comprar</button>`,
    );
    expect(run(FIND_SORT_SOURCE, arg).found).toBe(false);
  });
});

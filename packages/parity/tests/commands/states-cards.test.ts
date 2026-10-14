// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { pairRoots, pairSides, resolveStateRoots } from "../../src/commands/states.ts";

const ATTR = "data-parity-states";
const resolve = (selector: string, max = 4) => resolveStateRoots({ selector, max, attr: ATTR });

/** A PLP: header menu as `ul li`, then a grid of `li > a > div.card` (the port's shape). */
const PLP = `
  <header><ul class="menu">
    <li><a href="/novidades"><img src="/i.svg" alt="">Novidades</a></li>
    <li><a href="/infantil">Infantil</a></li>
  </ul></header>
  <main><ul class="grid">
    <li><a href="/p/1"><div class="card"><img src="/1.jpg" alt="Camiseta Azul"><span>Camiseta Azul</span><span>R$ 79,90</span></div></a></li>
    <li><a href="/p/2"><div class="card"><img src="/2.jpg" alt="Camiseta Verde"><span>Camiseta Verde</span><span>R$ 89,90</span></div></a></li>
    <li><a href="/p/3"><div class="card"><img src="/3.jpg" alt="Regata"><span>Regata</span><span>R$ 59,90</span></div></a></li>
  </ul></main>`;

beforeEach(() => {
  document.body.innerHTML = PLP;
});

describe("resolveStateRoots — card detection (#479)", () => {
  it("does not take a header menu `ul li` for a product card (false-positive guard)", () => {
    const r = resolve("header ul li");
    // Two visible matches, neither has a price: ambiguous, never a card.
    expect(r.kind).toBe("ambiguous");
    if (r.kind === "ambiguous") {
      expect(r.total).toBe(2);
      expect(r.samples[0]).toContain("Novidades");
    }
    expect(document.querySelectorAll(`[${ATTR}]`).length).toBe(0);
  });

  it("detects `div.card` inside a link as a product card — no class name needed", () => {
    const r = resolve("div.card");
    expect(r.kind).toBe("cards");
    if (r.kind === "cards") {
      expect(r.total).toBe(3);
      expect(r.labels).toEqual(["camiseta azul", "camiseta verde", "regata"]);
    }
    expect(document.querySelector(`[${ATTR}="2"]`)?.textContent).toContain("Regata");
  });

  it("drops the header items a broad selector also caught, keeping only the cards", () => {
    const r = resolve("ul li");
    expect(r.kind).toBe("cards");
    if (r.kind === "cards") {
      expect(r.total).toBe(3);
      expect(r.ignored).toBe(2);
    }
    expect(document.querySelector(`[${ATTR}="0"]`)?.textContent).toContain("Camiseta Azul");
  });

  it("does not count the grid around the cards as a card", () => {
    const r = resolve("ul.grid, ul.grid > li");
    expect(r.kind === "cards" && r.total).toBe(3);
  });

  it("caps the measured cards and reports the full count", () => {
    const r = resolve("div.card", 2);
    expect(r.kind === "cards" && r.labels.length).toBe(2);
    expect(r.kind === "cards" && r.total).toBe(3);
    expect(document.querySelectorAll(`[${ATTR}]`).length).toBe(2);
  });

  it("keeps the single-element contract for a selector matching one element", () => {
    expect(resolve("header")).toEqual({ kind: "single", isCard: false });
    expect(document.querySelector("header")?.getAttribute(ATTR)).toBe("0");
  });

  it("reports nothing found, and a bad selector, as `none`", () => {
    expect(resolve("footer").kind).toBe("none");
    expect(resolve("li[").kind).toBe("none");
  });
});

describe("pairRoots (#479)", () => {
  it("pairs by unique product name before position", () => {
    const { pairs, unpairedProd, unpairedCand } = pairRoots(["b", "a", "c"], ["a", "b", "x"]);
    expect(pairs).toEqual([
      [0, 1],
      [1, 0],
      [2, 2],
    ]);
    expect(unpairedProd).toEqual([]);
    expect(unpairedCand).toEqual([]);
  });

  it("leaves the surplus unpaired instead of comparing it", () => {
    const { pairs, unpairedCand } = pairRoots([null], [null, null, null]);
    expect(pairs).toEqual([[0, 0]]);
    expect(unpairedCand).toEqual([1, 2]);
  });

  it("does not trust a repeated name", () => {
    const { pairs } = pairRoots(["same", "same"], ["other", "same"]);
    // Falls back to position for both — the repeated label proves nothing.
    expect(pairs).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });
});

describe("pairSides (#479)", () => {
  const cards = (n: number) => ({
    kind: "cards" as const,
    total: n,
    ignored: 0,
    labels: Array.from({ length: n }, () => null),
  });

  it("never pairs a non-card element with a product card — empty pairing", () => {
    const r = pairSides({ kind: "single", isCard: false }, cards(3));
    expect(r.pairs).toEqual([]);
    expect(r.unpairedProd).toEqual([0]);
    expect(r.unpairedCand).toEqual([0, 1, 2]);
  });

  it("pairs one named card against a set of cards", () => {
    expect(pairSides({ kind: "single", isCard: true }, cards(3)).pairs).toEqual([[0, 0]]);
  });

  it("pairs two single components as before", () => {
    expect(
      pairSides({ kind: "single", isCard: false }, { kind: "single", isCard: false }).pairs,
    ).toEqual([[0, 0]]);
  });
});

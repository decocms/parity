import { describe, expect, it } from "vitest";
import { findByLabel, formatDelta, type Hit, pairingNotes } from "../../src/commands/locate.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";

const node = (over: Partial<BoxNode> & { key: string }): BoxNode => ({
  tag: over.key.split(">").pop()?.replace(/\[\d+\]$/, "") ?? "div",
  depth: over.key.split(">").length - 1,
  label: null,
  rect: { x: 0, y: 0, width: 100, height: 100 },
  styles: {},
  text: null,
  ...over,
});

describe("findByLabel", () => {
  /**
   * The failure every hand-written version of this makes. `textContent`
   * includes descendants, so the section, the card and the heading all start
   * with the same words — and taking the first in document order lands on the
   * outermost, which on the other side is a different element entirely.
   */
  it("returns the innermost element carrying the text, not the outermost", () => {
    const nodes = [
      node({ key: "body>section[3]", text: "S/S Rio Uma manifestação" }),
      node({ key: "body>section[3]>div[0]", text: "S/S Rio Uma manifestação" }),
      node({ key: "body>section[3]>div[0]>h2[0]", text: "S/S Rio" }),
    ];
    expect(findByLabel(nodes, "S/S Rio").map((n) => n.key)).toEqual([
      "body>section[3]>div[0]>h2[0]",
    ]);
  });

  // "I could not tell which" is a useful answer. A confident wrong one is what
  // sent an agent after a 219px offset that did not exist.
  it("returns every candidate when two siblings carry the same text", () => {
    const nodes = [
      node({ key: "ul>li[0]", text: "Adicionar" }),
      node({ key: "ul>li[1]", text: "Adicionar" }),
    ];
    expect(findByLabel(nodes, "Adicionar")).toHaveLength(2);
  });

  it("prefers an attribute label over a text match", () => {
    const nodes = [
      node({ key: "body>div[0]", label: "Header/Menu" }),
      node({ key: "body>p[0]", text: "Header/Menu is the section name" }),
    ];
    expect(findByLabel(nodes, "Header/Menu").map((n) => n.key)).toEqual(["body>div[0]"]);
  });

  it("resolves a source-side spelling through the plan's alias table", () => {
    const nodes = [node({ key: "body>div[0]", label: "HeroSlideshow" })];
    const aliases = new Map([["Hero/HeroBannerV2.tsx", "HeroSlideshow"]]);
    expect(findByLabel(nodes, "Hero/HeroBannerV2.tsx", aliases)).toHaveLength(1);
  });

  it("finds nothing rather than something approximate", () => {
    const nodes = [node({ key: "body>h1[0]", text: "Bazar masculino" })];
    expect(findByLabel(nodes, "Bazar feminino")).toEqual([]);
  });
});

describe("formatDelta", () => {
  const hit = (over: Partial<Hit>): Hit => ({
    key: "body>h1[0]",
    label: null,
    tag: "h1",
    rect: { x: 0, y: 0, width: 200, height: 16 },
    fontSize: "17px",
    fontWeight: "500",
    textAlign: "center",
    contributesBox: true,
    ...over,
  });

  // Ordered the way the box-tree diff orders its table: type, then a value
  // change, then pixels. Ranking is an assertion, so it has to be the same
  // assertion everywhere.
  it("puts type before geometry", () => {
    const line = formatDelta(
      hit({}),
      hit({
        fontSize: "32px",
        fontWeight: "400",
        textAlign: "start",
        rect: { x: 20, y: -21, width: 372, height: 32 },
      }),
    );
    expect(line).toBe(
      "font-size +15  font-weight -100  text-align center → start  x +20  y -21  width +172  height +16",
    );
  });

  // The vertical offset a hand-rolled x/w/h table cannot see. On one real
  // heading it changed sign across viewports, which is a second defect in the
  // same element.
  it("reports a y offset", () => {
    expect(formatDelta(hit({}), hit({ rect: { x: 0, y: 42, width: 200, height: 16 } }))).toBe("y +42");
  });

  it("says nothing when the box and the type match", () => {
    expect(formatDelta(hit({}), hit({}))).toBeNull();
  });
});


describe("pairingNotes", () => {
  const hit = (over: Partial<Hit>): Hit => ({
    key: "div>button[0]",
    label: null,
    tag: "button",
    rect: { x: 0, y: 0, width: 164, height: 18 },
    fontSize: "16px",
    fontWeight: "400",
    textAlign: "start",
    contributesBox: true,
    ...over,
  });

  /**
   * The fourth mispairing on one real header, and the one no refusal catches.
   * Prod nests a `w-full h-[18px] pointer-events-none` button inside its search
   * pill; the port puts the click target on the pill itself. The label collapses
   * to the innermost node carrying the text on both sides, which pairs the
   * inner button against the pill — and the reported `+16w / +10h` was the
   * pill's `px-2` and `h-7`, not a defect.
   */
  it("notes when one side's match is a bare wrapper and the other's is not", () => {
    const [note] = pairingNotes(hit({ contributesBox: false }), hit({}));
    expect(note).toContain("prod's match adds no box of its own");
    expect(note).toContain("may be cand's padding");
  });

  it("names whichever side is bare", () => {
    expect(pairingNotes(hit({}), hit({ contributesBox: false }))[0]).toContain(
      "cand's match adds no box",
    );
  });

  // Both bare or both not is symmetric, and symmetric is not evidence of
  // anything. This is a note, never a verdict — the reader knows whether the
  // two elements are the same thing.
  it("says nothing when both sides agree", () => {
    expect(pairingNotes(hit({}), hit({}))).toEqual([]);
    expect(pairingNotes(hit({ contributesBox: false }), hit({ contributesBox: false }))).toEqual([]);
  });
});

describe("pairingNotes — the fifth outer-vs-inner", () => {
  /**
   * The mirror image of the search-pill fixture, from a live home page.
   * `Ver Tudo` pairs prod's `<button>` (72.25 × 34, text held directly)
   * against the port's inner `<span>` (50.25 × 4.61). All four deltas —
   * `x +9  y +102.21  width -22  height -29.39` — are artifacts: the two
   * buttons are byte-identical at 72.25 × 34.
   *
   * The first tell cannot fire here. The descended node is a leaf `<span>`, so
   * it has no same-height child, and prod's button has padding — both sides
   * report "adds a box of its own". Two other tells do.
   */
  const verTudo = {
    prod: {
      key: "…>div[0]>button[0]",
      label: null,
      tag: "button",
      rect: { x: 32, y: 1878.93, width: 72.25, height: 34 },
      fontSize: "13.008px",
      fontWeight: "400",
      textAlign: "center",
      contributesBox: true,
    } satisfies Hit,
    cand: {
      key: "…>div[0]>button[0]>span[0]",
      label: null,
      tag: "span",
      rect: { x: 41, y: 1981.14, width: 50.25, height: 4.61 },
      fontSize: "13.008px",
      fontWeight: "400",
      textAlign: "center",
      contributesBox: true,
    } satisfies Hit,
  };

  it("notes a box too short for its own type, from one side alone", () => {
    const notes = pairingNotes(verTudo.prod, verTudo.cand);
    expect(notes.some((n) => n.includes("4.61px tall with a 13.008px font"))).toBe(true);
    expect(notes.some((n) => n.includes("inline box reporting its line box"))).toBe(true);
  });

  it("notes tag, width and height all disagreeing at once", () => {
    expect(pairingNotes(verTudo.prod, verTudo.cand).some((n) => n.includes("rarely disagree"))).toBe(
      true,
    );
  });

  /**
   * The contrast case from the same run, and the shape a correct pairing has:
   * same tag, same width, same height to two decimals, same type, one honest
   * 13px vertical offset. Nothing to note.
   */
  it("says nothing about a pairing that agrees on everything but y", () => {
    const h2 = (y: number): Hit => ({
      key: "…>h2[0]",
      label: null,
      tag: "h2",
      rect: { x: 356, y, width: 728, height: 176.72 },
      fontSize: "62px",
      fontWeight: "500",
      textAlign: "center",
      contributesBox: true,
    });
    expect(pairingNotes(h2(2736.88), h2(2750.25))).toEqual([]);
  });

  // A tag change alone is a real and common port difference — `<button>` became
  // `<a>` — and it measures the same box. Noting it would be noise.
  it("does not note a tag change that kept the box", () => {
    const box = { x: 0, y: 0, width: 120, height: 40 };
    const base: Hit = {
      key: "nav>button[0]",
      label: null,
      tag: "button",
      rect: box,
      fontSize: "16px",
      fontWeight: "400",
      textAlign: "start",
      contributesBox: true,
    };
    expect(pairingNotes(base, { ...base, tag: "a" })).toEqual([]);
  });
});

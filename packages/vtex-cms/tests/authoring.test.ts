import { describe, expect, it } from "vitest";
import {
  collectionToArray,
  isAuthoredCollection,
  localeSwitch,
  sectionsOf,
  summarizeSections,
  toDataPlaneShape,
  unwrapValue,
} from "../src/authoring.ts";

const swtch = (value: unknown) => ({
  $fnType: "switch",
  varyByKeys: ["locale"],
  cases: null,
  defaultCase: value,
  configurationSourceType: "contexts",
});

const data = {
  sections: {
    $fnType: "collection",
    values: {
      "200": { id: 200, $position: 1, $componentKey: "CategoryBlocks" },
      "100": {
        id: 100,
        $position: 0,
        $componentKey: "HeroSwiper",
        slides: { $fnType: "collection", values: { "1": { id: 1 }, "2": { id: 2 } } },
      },
    },
  },
};

describe("unwrapValue", () => {
  it("tira o envelope de locale e deixa valor cru em paz", () => {
    expect(unwrapValue(swtch("https://x.png"))).toBe("https://x.png");
    expect(unwrapValue("cru")).toBe("cru");
    expect(unwrapValue(null)).toBeNull();
  });
});

describe("collectionToArray", () => {
  it("aceita {values} e array, e nao explode em outra coisa", () => {
    expect(collectionToArray({ values: { a: { id: 1 } } })).toHaveLength(1);
    expect(collectionToArray([{ id: 1 }, { id: 2 }])).toHaveLength(2);
    expect(collectionToArray("nada")).toEqual([]);
  });
});

describe("sectionsOf", () => {
  it("ordena por $position, nao pela chave numerica", () => {
    expect(sectionsOf(data).map((s) => s.componentKey)).toEqual(["HeroSwiper", "CategoryBlocks"]);
  });
});

describe("summarizeSections", () => {
  it("conta colecoes aninhadas — e o que torna um diff legivel", () => {
    expect(summarizeSections(data)).toEqual(["HeroSwiper (slides=2)", "CategoryBlocks"]);
  });
});

describe("toDataPlaneShape", () => {
  it("converte {values} em array posicional, ordenado por $position, recursivamente", () => {
    const out = toDataPlaneShape(data) as { sections: Record<string, unknown>[] };
    expect(out.sections).toEqual([
      { $componentKey: "HeroSwiper", slides: [{}, {}] },
      { $componentKey: "CategoryBlocks" },
    ]);
  });

  it("tira id e $position de cada item convertido", () => {
    const out = toDataPlaneShape({ values: { a: { id: "a", $position: 0, x: 1 } } }) as Record<
      string,
      unknown
    >[];
    expect(out).toEqual([{ x: 1 }]);
  });

  it("nao mexe num leaf que ja e locale switch", () => {
    const leaf = swtch("https://x.png");
    expect(toDataPlaneShape(leaf)).toEqual(leaf);
  });

  it("deixa um array ja flat como esta, so recursando nos itens", () => {
    expect(toDataPlaneShape([{ values: { a: { id: 1, x: 2 } } }])).toEqual([[{ x: 2 }]]);
  });
});

describe("isAuthoredCollection", () => {
  it("is true for a collection the Admin built — it has ids to lose", () => {
    expect(
      isAuthoredCollection({
        $fnType: "collection",
        values: {
          "1787581807213": { id: 1787581807213, $position: 0, $componentKey: "HeroSwiper" },
        },
      }),
    ).toBe(true);
  });

  it("is false for one `parity cms create` made — dict-shaped with nothing to lose", () => {
    expect(
      isAuthoredCollection({
        $fnType: "collection",
        values: { "0": { $componentKey: "HeroSwiper" } },
      }),
    ).toBe(false);
  });

  it("is false for an array, a leaf and a locale switch", () => {
    expect(isAuthoredCollection([{ $componentKey: "HeroSwiper" }])).toBe(false);
    expect(isAuthoredCollection("https://cdn/x.png")).toBe(false);
    expect(isAuthoredCollection(localeSwitch("x"))).toBe(false);
  });
});

describe("toDataPlaneShape must not run on authored entries", () => {
  // The regression: it strips `id`/`$position`, the storefront keeps rendering because the data
  // plane wanted an array anyway, and the Admin editor then throws on that page. 22 live entries.
  it("would strip the ids the editor keys sections by", () => {
    const authored = {
      sections: {
        $fnType: "collection",
        values: {
          "1787581807213": { id: 1787581807213, $position: 0, $componentKey: "HeroSwiper" },
        },
      },
    };
    const converted = toDataPlaneShape(authored) as { sections: Record<string, unknown>[] };
    expect(Array.isArray(converted.sections)).toBe(true);
    expect(converted.sections[0]).not.toHaveProperty("id");
    // ...which is exactly why the guard has to be checked first.
    expect(isAuthoredCollection(authored.sections)).toBe(true);
  });
});

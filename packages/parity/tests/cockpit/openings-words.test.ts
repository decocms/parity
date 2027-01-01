import { describe, expect, it } from "vitest";
import {
  OPEN,
  type Opening,
  type OpeningViewport,
  candWords,
  differenceWords,
  prodWords,
  rowWords,
  viewportGroups,
} from "../../../cockpit/src/lib/openings-words.ts";

const vp = (over: Partial<OpeningViewport> = {}): OpeningViewport => ({
  viewport: "mobile",
  status: "open",
  links: 3,
  levels: 1,
  secondLevelLinks: 2,
  escapeCloses: true,
  outsideCloses: null,
  shot: true,
  candShot: false,
  compared: null,
  ...over,
});
const opening = (over: Partial<Opening> = {}): Opening => ({
  id: "menu-abrir-menu",
  kind: "menu",
  label: "Abrir menu",
  global: true,
  pages: 2,
  viewports: [vp()],
  row: { name: "side-drawer", as: "panel", status: "pending", closedEmpty: true },
  ...over,
});

describe("what opens, in the owner's words", () => {
  it("says what production shows, where it is in the plan, and what comes next", () => {
    expect(prodWords(vp())).toBe(
      "No celular, na loja, abre com 3 links, e 1 submenu com 2 links; Esc fecha.",
    );
    expect(rowWords(opening())).toContain("só aparece depois de abrir");
    const c = candWords(opening(), vp());
    expect(c.head).toBe("Ainda não comparado no novo site.");
    expect(c.lines[0]).toContain("Próximo: portar side-drawer");
  });

  it("says what differs from the fields, in Portuguese, with why it matters", () => {
    const compared = {
      verdict: "differs" as const,
      links: {
        prod: 3,
        cand: 3,
        missing: ["roupas → /roupas", "calçados → /calcados"],
        extra: ["ofertas → /ofertas"],
        outOfOrder: null,
        levels: { prod: [3, 2] as [number, number], cand: [3, 0] as [number, number] },
      },
      panel: { prod: [300, 839] as [number, number], cand: [300, 839] as [number, number] },
      facts: {
        prod: { focusInside: false, escapeCloses: true, outsideCloses: null, focusOpens: null },
        cand: { focusInside: false, escapeCloses: false, outsideCloses: null, focusOpens: null },
      },
    };
    const lines = differenceWords(compared);
    expect(lines).toEqual([
      "faltam 2 links da loja: roupas, calçados",
      "1 link que a loja não tem: ofertas",
      "a loja tem submenu (2 links); o novo site não abre nenhum",
      "Esc fecha na loja; no novo site, não",
    ]);
    const c = candWords(opening(), vp({ compared }));
    expect(c.tone).toBe("bad");
    expect(c.lines.at(-1)).toContain("Próximo: corrigir side-drawer");
  });

  it("says once what reads the same on the phone and the desktop, and apart what does not", () => {
    const same = opening({ viewports: [vp(), vp({ viewport: "desktop" })] });
    const g = viewportGroups(same);
    expect(g.map((x) => x.vps)).toEqual([["mobile", "desktop"]]);
    expect(prodWords(g[0]?.v as OpeningViewport, g[0]?.vps)).toMatch(/^No celular e no computador, na loja, abre/);
    const apart = opening({ viewports: [vp(), vp({ viewport: "desktop", links: 9 })] });
    expect(viewportGroups(apart)).toHaveLength(2);
  });

  it("a menu that does not open on the new site is never read as equal", () => {
    const c = candWords(
      opening(),
      vp({
        compared: {
          verdict: "inconclusive",
          side: "cand",
          reason: 'it does not open on the candidate ("Menu": x)',
          candTrigger: "Menu",
        },
      }),
    );
    expect(c.tone).toBe("warn");
    expect(c.head).toBe("No novo site não abre (“Menu”).");
    expect(c.head).not.toMatch(/igual/);
  });

  it("counts in the order a person asks, and none found is said as such", () => {
    const counts = {
      exist: 5,
      recorded: 4,
      ported: 1,
      compared: 2,
      same: 1,
      differs: 1,
      inconclusive: 0,
    };
    expect(OPEN.counts(counts)).toBe(
      "A loja tem 5 aberturas: 4 gravadas abertas, 1 portada, 2 comparadas no novo site.",
    );
    expect(OPEN.verdicts(counts)).toBe("Contando cada tela (celular, computador): 1 igual à loja · 1 diferente.");
    expect(OPEN.counts({ ...counts, exist: 0 })).toMatch(/^Nada que abre/);
  });
});

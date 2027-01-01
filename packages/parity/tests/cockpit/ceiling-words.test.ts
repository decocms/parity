import { describe, expect, it } from "vitest";
import {
  CEILING,
  type CeilingView,
  ceilingWords,
  changeWords,
  savedWords,
} from "../../../cockpit/src/lib/ceiling-words.ts";
import type { CeilingSpend } from "../../src/hub/run-ceiling.ts";

const none = { count: 0, usd: 0, unknown: 0 };
const view = (
  limitUsd: number | null,
  spend: Partial<CeilingSpend> = {},
  more: { invalid?: unknown; reached?: boolean } = {},
): CeilingView => ({
  limitUsd,
  reached: false,
  ...more,
  spend: {
    knownUsd: 5.19,
    floor: false,
    unpriced: none,
    running: none,
    committedUsd: 5.19,
    byRole: [],
    ...spend,
  },
});

describe("the spend against the ceiling", () => {
  it("says both, at list price; with everything priced and nothing running it adds nothing (false-positive guard)", () => {
    expect(ceilingWords(view(270))).toEqual({
      line: "US$ 5,19 de US$ 270 · preço de tabela",
      notes: [],
    });
  });

  it("a floor is said as a floor", () => {
    expect(ceilingWords(view(270, { floor: true })).line).toBe(
      "Pelo menos US$ 5,19 de US$ 270 · preço de tabela",
    );
  });

  it("no ceiling is said, and what runs is not counted against one", () => {
    const running = { count: 2, usd: 10, unknown: 0 };
    expect(ceilingWords(view(null, { running }))).toEqual({
      line: "US$ 5,19 · sem teto · preço de tabela",
      notes: [],
    });
  });

  it("agents running and agents with no price are said apart, at their maximum", () => {
    const w = ceilingWords(
      view(
        20,
        {
          running: { count: 2, usd: 10, unknown: 1 },
          unpriced: { count: 1, usd: 5, unknown: 0 },
          committedUsd: 20.19,
        },
        { reached: true },
      ),
    );
    expect(w.line).toBe("Pelo menos US$ 5,19 de US$ 20 · preço de tabela");
    expect(w.notes).toEqual([
      CEILING.reached,
      "Contam pelo máximo que podem gastar: 2 agentes rodando (US$ 10) e 1 agente que terminou sem preço (US$ 5). No total, US$ 20,19 contam para o teto.",
      "1 agente não tem máximo registrado e ficou fora da conta.",
    ]);
  });

  it("an unreadable or unpriced spend is never a zero", () => {
    const unpriced = { count: 1, usd: 0, unknown: 1 };
    const lines = [
      ceilingWords({ unreadable: "llm-usage.jsonl" }).line,
      ceilingWords(view(270, { knownUsd: 0, committedUsd: 0, unpriced })).line,
      ceilingWords(view(270, { knownUsd: 0, committedUsd: 0 })).line,
    ];
    expect(lines).toEqual([
      CEILING.unreadable,
      "Gasto sem preço conhecido · teto de US$ 270 · preço de tabela",
      "Nada gasto ainda · teto de US$ 270 · preço de tabela",
    ]);
  });

  it("a ceiling that is no amount is not 'no ceiling'", () => {
    const w = ceilingWords(view(0, {}, { invalid: "50", reached: true }));
    expect(w.line).toContain("teto inválido");
    expect(w.notes).toEqual([CEILING.badLimit]);
  });
});

describe("changing it", () => {
  it("shows the old and the new value, read as the question's answer is", () => {
    for (const typed of ["300,50", "US$ 300.50", "$300,5"])
      expect(changeWords(view(270), typed)).toEqual({
        text: "De US$ 270 para US$ 300,50.",
        warn: false,
      });
    expect(changeWords(view(null), "80")).toMatchObject({ text: "De sem teto para US$ 80." });
  });

  it("refuses an empty or invalid value with a sentence", () => {
    expect(changeWords(view(270), " ")).toEqual({ error: CEILING.empty });
    for (const bad of ["0", "-5", "1.000", "oitenta"])
      expect(changeWords(view(270), bad)).toEqual({ error: CEILING.invalid });
  });

  it("a value under what is spent says the run stops and asks; one above does not", () => {
    expect(changeWords(view(270), "5")).toMatchObject({
      warn: true,
      text: expect.stringContaining("vai parar e perguntar"),
    });
    expect(changeWords(view(270), "6")).toMatchObject({ warn: false });
  });

  it("says what was saved", () => {
    expect(savedWords(20, 80.5)).toMatch(/^Teto mudado de US\$ 20 para US\$ 80,50\./);
    expect(savedWords(null, 80)).toMatch(/^Teto mudado para US\$ 80\./);
  });
});

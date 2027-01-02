import { describe, expect, it } from "vitest";
import { REC, type RecordedView, sectionName } from "../../../cockpit/src/lib/recorded-words.ts";

const view = (over: Partial<RecordedView> = {}): RecordedView => ({
  state: "recording",
  recordedAt: null,
  total: 42,
  pages: [],
  waiting: [],
  ...over,
});
const page = (path: string) => ({
  path,
  viewports: ["desktop" as const],
  at: "2027-01-01T02:00:00.000Z",
});

describe("the recording of the current store, said", () => {
  it("counts the pages recorded against the plan's", () => {
    expect(REC.title(view({ pages: [page("/"), page("/c")] }))).toBe(
      "Loja atual: 2 de 42 páginas gravadas",
    );
    expect(REC.title(view({ total: 0, pages: [page("/")] }))).toBe("Loja atual: 1 página gravada");
  });

  it("says honestly when there is nothing yet, and why, in each state", () => {
    const leads = [
      REC.lead(view(), true),
      REC.lead(view({ pages: [page("/")] }), true),
      REC.lead(view(), false),
      REC.lead(view({ pages: [page("/")] }), false),
      REC.lead(view({ state: "none" }), false),
      REC.lead(view({ state: "none" }), false, true),
      REC.lead(
        view({ state: "installed", recordedAt: "2027-01-01T03:00:00.000Z", pages: [page("/")] }),
        false,
      ),
    ];
    expect(new Set(leads).size).toBe(leads.length);
    expect(leads[0]).toContain("ainda não fotografou nenhuma página");
    expect(leads[2]).toContain("não está rodando agora");
    expect(leads[4]).toContain("Nada foi gravado ainda");
    // Paused: the try's pictures are gone, and that is said, never "nothing recorded yet".
    expect(leads[5]).toContain("uma gravação interrompida não guarda fotos");
    expect(leads[6]).toMatch(/^Gravada em \d\d\/\d\d/);
  });

  it("names a section as a shop person does", () => {
    expect(sectionName({ role: "header", name: "header" })).toBe("Cabeçalho");
    expect(sectionName({ role: "product-shelf", name: "shelf" })).toBe("Vitrine de produtos");
    expect(REC.usedOn(12)).toBe("aparece em 12 páginas");
    expect(REC.usedOn(1)).toBe("só nesta página");
  });

  it("never says the store equals itself when nothing was compared", () => {
    const none = { compared: 0, steady: 0, moves: [], unchecked: [{ page: "/", viewport: "mobile" }] };
    expect(REC.noise(none)).toContain("ainda não foi comparada");
    expect(REC.noise({ ...none, compared: 4, steady: 3 })).toContain("3 de 4 fotos iguais");
  });
});

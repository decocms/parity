import { describe, expect, it } from "vitest";
import type { Readiness, ReadinessItem } from "../../../cockpit/src/lib/hub.ts";
import { capabilityOrigin, excludedItems, groupReadiness, readinessAction, readinessHead, readinessNotes, readinessSummary } from "../../../cockpit/src/lib/readiness.ts";

const item = (id: string, status: ReadinessItem["status"], link?: string): ReadinessItem => ({ id, label: id, status, detail: "", link });

describe("readiness grouping", () => {
  const items = [item("cards", "fail", "card:q1"), item("components", "fail", "components"), item("site-index", "fail", "components"), item("questions", "fail", "questions"), item("login", "unknown"), item("checkout", "unknown", "run:1"), item("score", "pass", "run:2")];
  it("splits blocking / never measured / ok and loses none", () => {
    const g = groupReadiness(items);
    expect(g.blocking.map((i) => i.id)).toEqual(["cards", "components", "site-index", "questions"]);
    expect(g.unmeasured.map((i) => i.id)).toEqual(["login", "checkout"]);
    expect(g.ok.map((i) => i.id)).toEqual(["score"]);
    expect(g.blocking.length + g.unmeasured.length + g.ok.length).toBe(items.length);
  });
  it("never measured is not a failure: an all-unknown list blocks on nothing", () => {
    expect(groupReadiness([item("a", "unknown"), item("b", "unknown")]).blocking).toEqual([]);
  });
  it("each blocking item gets the action that opens its evidence", () => {
    const by = Object.fromEntries(items.map((i) => [i.id, readinessAction(i)?.label ?? null]));
    expect(by).toMatchObject({ cards: "Ver cards", components: "Ver componentes", "site-index": "Ver varredura", questions: "Responder", login: null });
  });
  it("the coverage item opens the first uncovered page's worksheet, or the coverage list", () => {
    expect(readinessAction(item("coverage", "fail", "page:/p/sku"))).toEqual({ label: "Ver página", link: "page:/p/sku" });
    expect(readinessAction(item("coverage", "fail", "coverage"))?.label).toBe("Ver cobertura");
  });
  it("the QA checklist item opens the checklist tab", () => {
    expect(readinessAction(item("qa-checklist", "fail", "qa-checklist"))).toEqual({ label: "Abrir checklist", link: "qa-checklist" });
  });
  it("a link to a report the hub does not render gets no button", () => {
    expect(readinessAction(item("score", "pass", "run:2"))).toBeNull();
  });
});

describe("where a capability's state comes from", () => {
  it.each([
    [{ source: "file", reason: "measured elsewhere" }, "content", /^decisão salva: measured elsewhere$/],
    [{ source: "default", reason: "siteProfile: content", reasonCode: "content-site" }, "content", /^valor padrão: o site é de conteúdo, não uma loja$/],
    // An older server sends no code: its sentence shows as it came, never blank.
    [{ source: "default", reason: "siteProfile: content" }, "content", /^valor padrão: siteProfile: content$/],
    [{ source: "default", reason: "why", reasonCode: "brand-new-code" }, null, /^valor padrão: why$/],
    [{ source: "default" }, "commerce", /^valor padrão para uma loja$/],
    [{ source: "default" }, null, /^valor padrão: ligada$/],
  ] as const)("%j with profile %s", (c, profile, want) => {
    expect(capabilityOrigin(c, profile)).toMatch(want);
  });
});

describe("the go-live headline", () => {
  const of = (ready: boolean, ...items: ReadinessItem[]) => ({ ready, checkedAt: "", items });
  it("an empty answer is never ready, whatever its flag says", () => {
    expect(readinessHead(of(true))).toEqual({ tone: "neutral", label: "Ainda não: nada foi medido" });
  });
  it("no run measured is not the same as not ready", () => {
    const r = of(false, item("score", "unknown"), item("questions", "pass"));
    expect(readinessHead(r, 0).tone).toBe("neutral");
    expect(readinessHead(r, 3)).toEqual({ tone: "bad", label: "Ainda não" });
    // An older hub does not say how many runs there are: that is not "none".
    expect(readinessHead(r).tone).toBe("bad");
  });
  it("says ready only when the hub does", () => {
    expect(readinessHead(of(true, item("score", "pass")), 1)).toEqual({ tone: "ok", label: "Pronto" });
  });
});

describe("standalone QA in the go-live panel", () => {
  const items = [item("score", "pass", "run:2"), item("cards", "unknown"), item("coverage", "fail", "coverage")];
  const excluded = [
    { id: "login", label: "Login funciona na candidata", reason: "site de conteúdo: sem carrinho" },
    { id: "checkout", label: "Checkout até o Pix funciona", reason: "site de conteúdo: sem carrinho" },
  ];
  const standalone = { profile: "platform-change", output: "parity-output" };

  it("a migration (no excluded, no standalone) reads exactly as before: no extra group, no note", () => {
    const r: Readiness = { ready: false, checkedAt: "", items };
    expect(readinessSummary(r)).toBe("1 de 3 itens ok");
    expect(excludedItems(r)).toEqual([]);
    expect(readinessNotes(r)).toEqual([]);
  });

  it("excluded items are their own group, outside N and M, and the summary says how many", () => {
    const r: Readiness = { ready: false, checkedAt: "", items, excluded, standalone };
    expect(excludedItems(r).map((x) => x.id)).toEqual(["login", "checkout"]);
    // The judged groups are unchanged by what was excluded: nothing excluded lands in ok.
    const g = groupReadiness(r.items);
    expect(g.ok.map((i) => i.id)).toEqual(["score"]);
    expect(g.blocking.length + g.unmeasured.length + g.ok.length).toBe(items.length);
    expect(readinessSummary(r)).toBe("1 de 3 itens ok · 2 fora da conta");
  });

  it("false positive: an all-excluded profile with nothing judged never reads as all ok", () => {
    const r: Readiness = { ready: false, checkedAt: "", items: [], excluded, standalone };
    expect(readinessSummary(r)).toBe("0 de 0 itens ok · 2 fora da conta");
    expect(groupReadiness(r.items).ok).toEqual([]);
  });

  it("an empty excluded list adds nothing to the summary", () => {
    expect(readinessSummary({ ready: false, checkedAt: "", items, excluded: [], standalone })).toBe("1 de 3 itens ok");
  });

  it("notes name the profile and the runs dir, warn about a dir that was not read, and surface a qa.json error alone", () => {
    expect(readinessNotes({ ready: false, checkedAt: "", items, excluded, standalone: { ...standalone, site: "content" } })).toEqual([
      { tone: "neutral", text: "QA standalone, perfil platform-change, site de conteúdo; runs lidos de parity-output" },
    ]);
    const also = readinessNotes({ ready: false, checkedAt: "", items, excluded, standalone: { ...standalone, alsoFound: "../parity-output" } });
    expect(also).toHaveLength(2);
    expect(also[1]).toEqual({ tone: "warn", text: "também há runs em ../parity-output, não lidos (escolha com --output)" });
    const bad = readinessNotes({ ready: false, checkedAt: "", items: [item("qa.json", "unknown")], excluded: [], standalone: { ...standalone, error: "qa.json inválido" } });
    expect(bad).toEqual([{ tone: "bad", text: "qa.json inválido: nada foi julgado (parity qa show lista os erros)" }]);
  });
});

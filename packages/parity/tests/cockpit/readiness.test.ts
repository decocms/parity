import { describe, expect, it } from "vitest";
import type { ReadinessItem } from "../../../cockpit/src/lib/hub.ts";
import { capabilityOrigin, groupReadiness, readinessAction } from "../../../cockpit/src/lib/readiness.ts";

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
    [{ source: "file", reason: "measured elsewhere" }, "content", /^arquivo: measured elsewhere/],
    [{ source: "default", reason: "siteProfile: content" }, "content", /^padrão \(siteProfile: content\)/],
    [{ source: "default" }, "commerce", /^padrão do perfil do site/],
    [{ source: "default" }, null, /^sem registro/],
  ] as const)("%j with profile %s", (c, profile, want) => {
    expect(capabilityOrigin(c, profile)).toMatch(want);
  });
});

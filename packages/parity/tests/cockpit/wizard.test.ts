import { describe, expect, it } from "vitest";
import { type Form, buildIntake, contractWords, emptyForm, stepProblem } from "../../../cockpit/src/lib/wizard.ts";
import { parseIntake } from "../../src/intake/schema.ts";

const filled = (over: Partial<Form> = {}): Form => ({ ...emptyForm(), prodUrl: "https://shop.example.com", brand: "Shop", kind: "framework", codeAccess: "repo", sourceRepo: "acme/shop", targetId: "tanstack-deco", ...over });

describe("wizard form -> intake", () => {
  it("what the wizard builds is accepted by the real intake schema", () => {
    const r = parseIntake(buildIntake(filled({ cmsContent: true, pages: "/, /cart", commerce: "vtex", targetRepo: "acme/shop-next" }), "shop"));
    expect(r.errors).toEqual([]);
    expect(r.intake?.scope?.pages).toEqual(["/", "/cart"]);
    expect(r.intake?.target).toMatchObject({ id: "tanstack-deco", repo: "acme/shop-next", commerce: "vtex" });
  });
  it("an unanswered field is absent, not an empty string or a default nobody chose", () => {
    const i = buildIntake({ ...emptyForm(), prodUrl: "https://x.example.com", fixRounds: "", maxParallel: "", mode: "", stage: "", prMode: "", huntMinutes: "", allowCreateRepo: false }, "x");
    expect(i.kind).toBeUndefined();
    expect(i.source).toBeUndefined();
    expect(i.target).toBeUndefined();
    expect(i.budget).toBeUndefined();
    expect(i.autonomy).toBeUndefined();
    expect(i.scope).toEqual({ code: true });
    expect(parseIntake(i).errors).toEqual([]);
  });
  it("no code access sends no source repo, even one typed earlier", () => {
    const i = buildIntake(filled({ codeAccess: "none", sourceRepo: "acme/old", kind: "storefront-replatform" }), "shop") as { source: Record<string, unknown> };
    expect(i.source).toEqual({ codeAccess: "none" });
    expect(parseIntake(i).errors).toEqual([]);
  });
  it("delegating decisions is explicit; the default is the owner; creating the repo is authorised by name", () => {
    const owner = buildIntake(filled(), "shop") as { autonomy: Record<string, unknown> };
    expect(owner.autonomy).toMatchObject({ mode: "autonomous", decisions: "owner", onDoubt: "conservative", authorized: ["create-repo:shop"] });
    const del = buildIntake(filled({ delegate: true, targetRepo: "acme/exists" }), "shop") as { autonomy: Record<string, unknown> };
    expect(del.autonomy.decisions).toBe("delegated");
    expect(del.autonomy.authorized).toBeUndefined(); // a target repo exists: nothing to create
  });
  it("huntMinutes 0 means off and is kept", () => {
    expect((buildIntake(filled({ huntMinutes: "0" }), "s") as { autonomy: { huntMinutes: number } }).autonomy.huntMinutes).toBe(0);
  });
  it("junk numbers are dropped rather than sent", () => {
    expect((buildIntake(filled({ fixRounds: "abc", maxParallel: "-2" }), "s") as { budget?: unknown }).budget).toBeUndefined();
  });
});

describe("wizard steps and contract", () => {
  it("blocks an empty or non-http prod URL, a missing kind, code access, source repo and target", () => {
    expect(stepProblem(0, emptyForm())).toMatch(/production URL/);
    expect(stepProblem(0, { ...emptyForm(), prodUrl: "ftp://x.com" })).toMatch(/http/);
    expect(stepProblem(0, filled())).toBeNull();
    expect(stepProblem(1, { ...filled(), kind: "" })).toMatch(/kind/);
    expect(stepProblem(1, { ...filled(), codeAccess: "" })).toMatch(/source code/);
    expect(stepProblem(1, { ...filled(), sourceRepo: "" })).toMatch(/source repo/);
    expect(stepProblem(1, { ...filled(), codeAccess: "none", sourceRepo: "" })).toBeNull();
    expect(stepProblem(2, { ...filled(), targetId: "" })).toMatch(/target/);
  });
  it("the contract says plainly what is decided and what is not", () => {
    const w = contractWords(filled({ delegate: true }), { label: "deco TanStack", platformLogin: true });
    const text = w.join(" ");
    expect(text).toContain("Shop (shop.example.com)");
    expect(text).toContain("login and checkout stay on the commerce platform");
    expect(text).toContain("recorded and reviewable");
    const blank = contractWords(emptyForm()).join(" ");
    expect(blank).toContain("kind not chosen yet");
    expect(blank).toContain("target is not chosen yet");
  });
});

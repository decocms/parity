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
    const i = buildIntake({ ...emptyForm(), prodUrl: "https://x.example.com", fixRounds: "", maxParallel: "", mode: "", stage: "", prMode: "", huntMinutes: "", allowCreateRepo: false, milestonePages: "", milestoneFlows: "" }, "x");
    expect(i.kind).toBeUndefined();
    expect(i.source).toBeUndefined();
    expect(i.target).toBeUndefined();
    expect(i.budget).toBeUndefined();
    expect(i.autonomy).toBeUndefined();
    expect(i.scope).toEqual({ code: true });
    expect(parseIntake(i).errors).toEqual([]);
  });
  it("turbo is absent unless chosen, and the schema accepts it when it is", () => {
    expect(buildIntake(filled(), "shop").budget).toEqual({ fixRounds: 10, maxParallel: 3 });
    const r = parseIntake(buildIntake(filled({ turbo: true }), "shop"));
    expect(r.errors).toEqual([]);
    expect(r.intake?.budget?.turbo).toBe(true);
    expect(contractWords(filled({ turbo: true })).join(" ")).toContain("turbo");
    expect(contractWords(filled()).join(" ")).not.toContain("turbo");
  });
  it("the wizard pre-fills the purchase-journey milestone and writes it; the schema accepts it", () => {
    const r = parseIntake(buildIntake(filled(), "shop"));
    expect(r.errors).toEqual([]);
    expect(r.intake?.scope?.milestones).toEqual([{ id: "purchase", name: "Fluxo de compra", pages: ["home", "plp", "pdp", "cart", "checkout"], flows: ["purchase-journey", "checkout"] }]);
    const edited = parseIntake(buildIntake(filled({ milestonePages: "/, /cart\n/checkout", milestoneFlows: "" }), "shop"));
    expect(edited.intake?.scope?.milestones?.[0]).toMatchObject({ pages: ["/", "/cart", "/checkout"], flows: [] });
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

describe("wizard with a design file", () => {
  const staged = (over: Partial<Form> = {}): Form => ({
    ...emptyForm(),
    designFile: "/home/u/.config/parity/drafts/acme.fig",
    designName: "Acme.fig",
    kind: "new-site",
    codeAccess: "none",
    targetId: "tanstack-deco",
    ...over,
  });
  it("writes source.design, and no prodUrl when none was given", () => {
    const i = buildIntake(staged({ designFrames: ["0:2", "0:5"], designMode: "redesign", designRemoteId: "abc123" }), "acme") as { site: Record<string, unknown>; source: { design: unknown } };
    expect(i.site).toEqual({});
    expect(i.source.design).toEqual({ file: "/home/u/.config/parity/drafts/acme.fig", frames: ["0:2", "0:5"], mode: "redesign", remote: { fileId: "abc123" } });
  });
  it("leaves out what was not chosen: every frame, no mode, no remote", () => {
    const i = buildIntake(staged(), "acme") as { source: { design: unknown } };
    expect(i.source.design).toEqual({ file: "/home/u/.config/parity/drafts/acme.fig" });
  });
  it("keeps a prodUrl that was typed alongside the design (a redesign)", () => {
    const i = buildIntake(staged({ prodUrl: "https://shop.example.com", designMode: "redesign" }), "acme") as { site: { prodUrl: string } };
    expect(i.site.prodUrl).toBe("https://shop.example.com");
  });
  it("no design: an empty prodUrl is still sent as it was, and no source.design appears", () => {
    const i = buildIntake({ ...emptyForm() }, "x") as { site: { prodUrl: string }; source?: unknown };
    expect(i.site.prodUrl).toBe("");
    expect(i.source).toBeUndefined();
  });
  it("step 0 needs a prodUrl only without a staged design; a typed one must still be http(s)", () => {
    expect(stepProblem(0, emptyForm())).toMatch(/production URL/);
    expect(stepProblem(0, staged())).toBeNull();
    expect(stepProblem(0, staged({ prodUrl: "ftp://x.com" }))).toMatch(/http/);
  });
  it("the contract names the design and does not invent a site", () => {
    const text = contractWords(staged({ designMode: "new-site", designFrames: ["0:2"] })).join(" ");
    expect(text).toContain("Build Acme.fig from the design file");
    expect(text).toContain("1 chosen frame(s), as a new site");
    expect(text).toContain("the design file is the source");
    expect(text).not.toContain("undefined");
  });
});


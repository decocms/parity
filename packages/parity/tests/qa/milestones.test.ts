import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMilestones, milestonesCommand } from "../../src/commands/milestones.ts";
import { milestonesReport } from "../../src/hub/milestones.ts";
import { parseQaContract } from "../../src/qa/contract.ts";
import { qaMilestoneCommand } from "../../src/qa/milestone.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const base = {
  version: 1,
  profile: "fresh-to-tanstack",
  prodUrl: "https://prod.example",
  candUrl: "https://cand.example",
  pages: ["/", "/cart"],
  createdAt: "2026-12-01T00:00:00Z",
};
const ms = (over: Record<string, unknown> = {}) => ({ id: "m1", name: "Cart", pages: ["/cart"], flows: ["purchase-journey"], ...over });

describe("qa.json milestones: the schema", () => {
  it("accepts the intake's shape and normalises paths like `pages` (kinds stay as written)", () => {
    const r = parseQaContract({ ...base, milestones: [ms({ pages: ["/cart/", "/cart", "pdp"], target: 90 })] });
    expect(r.errors).toBeUndefined();
    expect(r.contract?.milestones).toEqual([{ id: "m1", name: "Cart", pages: ["/cart", "pdp"], flows: ["purchase-journey"], target: 90 }]);
  });

  it.each([
    ["an empty list (no milestone spelled as one)", { milestones: [] }, /milestones: an empty list/],
    ["a milestone with no page (it would scope to nothing)", { milestones: [ms({ pages: [] })] }, /at least one page/],
    ["an id that reads as a path", { milestones: [ms({ id: "/cart" })] }, /milestones\.0\.id/],
    ["an id that reads as a list", { milestones: [ms({ id: "a,b" })] }, /milestones\.0\.id/],
    ["two milestones with one id", { milestones: [ms(), ms({ name: "Other" })] }, /duplicate milestone id m1/],
    ["an unknown key (strict: a typo is never dropped)", { milestones: [ms({ taget: 90 })] }, /taget|Unrecognized/],
    ["a target out of range", { milestones: [ms({ target: 140 })] }, /target/],
    // judged by nothing: the milestone would read without the journey the owner asked for
    ["a flow readiness does not judge (a typo)", { milestones: [ms({ flows: ["purchse-journey"] })] }, /milestones\.0\.flows\.0/],
  ])("refuses %s", (_why, over, msg) => {
    const r = parseQaContract({ ...base, ...over });
    expect(r.contract).toBeUndefined();
    expect(r.errors?.join("\n")).toMatch(msg);
  });

  it("absent stays absent: a contract without milestones is unchanged", () => {
    expect(parseQaContract(base).contract?.milestones).toBeUndefined();
  });
});

describe("parity qa milestone", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let out: string[];
  const write = (c: Record<string, unknown>) => writeFileSync(join(dir, "qa.json"), JSON.stringify(c));
  const readQa = () => JSON.parse(readFileSync(join(dir, "qa.json"), "utf8"));
  const run = (o: Partial<Parameters<typeof qaMilestoneCommand>[0]>) => qaMilestoneCommand({ dir, id: "m1", ...o });

  beforeEach(() => {
    tmp = makeTmpDir("qa-milestone-");
    dir = tmp.path;
    out = [];
    vi.spyOn(console, "log").mockImplementation((s: unknown) => void out.push(String(s)));
    vi.spyOn(console, "error").mockImplementation((s: unknown) => void out.push(String(s)));
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  it("adds, updates and removes one milestone, and touches nothing else in the contract", () => {
    write({ ...base, target: 90 });
    expect(run({ pages: "/cart,/", flows: "purchase-journey,checkout" })).toBe(0);
    expect(readQa().milestones).toEqual([{ id: "m1", name: "m1", pages: ["/cart", "/"], flows: ["purchase-journey", "checkout"] }]);
    // an update replaces only what it was given
    expect(run({ name: "Carrinho", target: "85" })).toBe(0);
    expect(readQa().milestones[0]).toMatchObject({ name: "Carrinho", pages: ["/cart", "/"], flows: ["purchase-journey", "checkout"], target: 85 });
    expect(run({ id: "m2", pages: "/", flows: "" })).toBe(0);
    expect(readQa().milestones.map((m: { id: string }) => m.id)).toEqual(["m1", "m2"]);
    expect(readQa().milestones[1].flows).toEqual([]);
    expect(run({ remove: true })).toBe(0);
    expect(readQa().milestones.map((m: { id: string }) => m.id)).toEqual(["m2"]);
    // the last one removed drops the field: never an empty list
    expect(run({ id: "m2", remove: true })).toBe(0);
    expect("milestones" in readQa()).toBe(false);
    expect(readQa()).toMatchObject({ target: 90, pages: ["/", "/cart"], createdAt: base.createdAt });
  });

  it("keeps the attestations: editing milestones never costs the owner a human check", () => {
    const at = { by: "qa-team", at: "2026-12-02T00:00:00Z", note: "paid with a test card on cand", cand: "cand.example" };
    write({ ...base, profile: "platform-change", attestations: { checkout: at } });
    expect(run({ pages: "/" })).toBe(0);
    expect(readQa().attestations).toEqual({ checkout: at });
  });

  it("says out loud what qa.json's pages cannot resolve (a path it does not list, a kind), and keeps them", () => {
    write(base);
    expect(run({ pages: "/cart,/checkout,pdp", json: false })).toBe(0);
    expect(readQa().milestones[0].pages).toEqual(["/cart", "/checkout", "pdp"]);
    const text = out.join("\n");
    expect(text).toMatch(/not in qa\.json pages.*\/checkout/);
    expect(text).toMatch(/page kinds need a plan.*pdp/);
  });

  it.each([
    ["no --pages to create one", {}, /--pages is required/],
    ["an empty --pages", { pages: " , " }, /--pages is required/],
    ["an id that is a path", { id: "/cart", pages: "/" }, /milestone id/],
    ["removing one that does not exist", { remove: true }, /no milestone m1/],
    ["--remove with other options", { remove: true, pages: "/" }, /--remove takes no other option/],
    ["a target out of range", { pages: "/", target: "140" }, /--target/],
    ["an empty target (never read as 0)", { pages: "/", target: "" }, /--target/],
    ["a flow nothing judges (a typo)", { pages: "/", flows: "purchse-journey" }, /readiness judges no flow named purchse-journey/],
    ["a flow nothing judges beside a good one", { pages: "/", flows: "login,homepage" }, /no flow named homepage/],
  ])("refuses %s and writes nothing", (_why, o, msg) => {
    write(base);
    const before = readFileSync(join(dir, "qa.json"), "utf8");
    expect(run({ ...o, json: false })).toBe(2);
    expect(out.join("\n")).toMatch(msg);
    expect(readFileSync(join(dir, "qa.json"), "utf8")).toBe(before);
  });

  it("says when its first milestone starts hiding intake.json's, and when the last one removed brings them back", () => {
    write(base);
    writeFileSync(
      join(dir, "intake.json"),
      JSON.stringify({ site: { prodUrl: "https://prod.example" }, scope: { milestones: [{ id: "from-intake", name: "x", pages: ["/"], flows: [] }] } }),
    );
    expect(run({ pages: "/", json: false })).toBe(0);
    expect(out.join("\n")).toMatch(/intake\.json's \(from-intake\) are no longer read/);
    out.length = 0;
    expect(run({ id: "m2", pages: "/", json: false })).toBe(0); // a second one switches nothing
    expect(out.join("\n")).not.toMatch(/intake/);
    run({ id: "m2", remove: true });
    out.length = 0;
    expect(run({ remove: true, json: false })).toBe(0);
    expect(out.join("\n")).toMatch(/intake\.json's \(from-intake\) are read again/);
  });

  it("refuses a migration dir, a missing qa.json and an invalid one", () => {
    expect(run({ pages: "/" })).toBe(2); // no qa.json
    write({ ...base, taget: 1 });
    expect(run({ pages: "/" })).toBe(2);
    write(base);
    writeFileSync(join(dir, "migration.json"), "{}");
    expect(run({ pages: "/" })).toBe(2);
    expect(readQa().milestones).toBeUndefined();
  });
});

describe("loadMilestones in standalone QA", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const intake = { site: { prodUrl: "https://prod.example" }, scope: { milestones: [{ id: "from-intake", name: "x", pages: ["/"], flows: [] }] } };
  beforeEach(() => {
    tmp = makeTmpDir("qa-ms-load-");
    dir = tmp.path;
  });
  afterEach(() => tmp.cleanup());

  it("qa.json's milestones come before intake.json's", () => {
    writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
    writeFileSync(join(dir, "qa.json"), JSON.stringify({ ...base, milestones: [ms()] }));
    const r = loadMilestones(dir);
    expect(r.source).toBe("qa");
    expect(r.milestones.map((m) => m.id)).toEqual(["m1"]);
    expect(r.milestones[0]?.resolved).toEqual(["/cart"]);
  });

  it("with none in qa.json, the intake still answers (nothing changes for an existing QA dir)", () => {
    writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
    writeFileSync(join(dir, "qa.json"), JSON.stringify(base));
    expect(loadMilestones(dir).source).toBe("intake");
  });

  it("a kind cannot resolve without a plan: it stays in `missing`, never dropped", () => {
    writeFileSync(join(dir, "qa.json"), JSON.stringify({ ...base, milestones: [ms({ pages: ["/cart", "pdp", "/nope"] })] }));
    const m = loadMilestones(dir).milestones[0];
    expect(m?.resolved).toEqual(["/cart"]);
    expect(m?.missing).toEqual(["pdp", "/nope"]);
  });

  it("an invalid qa.json is reported, never a silent fall-back to the intake", () => {
    writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
    writeFileSync(join(dir, "qa.json"), JSON.stringify({ ...base, milestones: [ms({ flows: ["purchse-journey"] })] }));
    const r = loadMilestones(dir);
    expect(r.source).toBe("intake");
    expect(r.qaInvalid?.errors.join(" ")).toMatch(/milestones\.0\.flows/);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      milestonesCommand({ dir });
      expect(String(log.mock.calls[0]?.[0])).toMatch(/qa\.json is invalid, its milestones were not read/);
    } finally {
      log.mockRestore();
    }
  });

  it("a migration never reads qa.json's milestones", () => {
    writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
    writeFileSync(join(dir, "qa.json"), JSON.stringify({ ...base, milestones: [ms()] }));
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ queue: [] }));
    expect(loadMilestones(dir).source).toBe("intake");
  });

  it("the hub's milestone readiness counts the items the profile excluded, outside `total`", () => {
    // a content site: login, checkout and the purchase journey are excluded, whatever the milestone names
    writeFileSync(
      join(dir, "qa.json"),
      JSON.stringify({ ...base, site: { kind: "content", evidence: "stated by the owner" }, milestones: [ms({ pages: ["/"], flows: [] })] }),
    );
    const r = milestonesReport(dir).milestones[0]?.readiness;
    expect(r?.excluded).toBeGreaterThan(0);
    expect(r?.pass).toBe(0); // nothing measured: excluded items are never a pass
    expect((r?.pass ?? 0) + (r?.fail ?? 0) + (r?.unknown ?? 0)).toBe(r?.total);
  });

  it("a migration's milestone readiness has no `excluded` (renders as before)", () => {
    writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ queue: [] }));
    const r = milestonesReport(dir).milestones[0]?.readiness;
    expect(r).toBeDefined();
    expect(r && "excluded" in r).toBe(false);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { MODULES } from "../../src/checks/modules.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { ITEM_IDS, PROFILES, QA_PROFILE_IDS, profilesMarkdown, qaProfile, resolveProfile } from "../../src/qa/profiles.ts";

describe("qa profiles", () => {
  it("lists every profile once, with the floor the doc promises", () => {
    // A floor: an empty table would make every loop below pass having checked nothing.
    expect(PROFILES.length).toBe(5);
    expect(PROFILES.map((p) => p.id).sort()).toEqual([...QA_PROFILE_IDS].sort());
  });

  it("maps one-to-one onto the intake kinds, and resolves either name", () => {
    expect(new Set(PROFILES.map((p) => p.intakeKind)).size).toBe(PROFILES.length);
    for (const p of PROFILES) {
      expect(resolveProfile(p.id)).toBe(p);
      expect(resolveProfile(p.intakeKind)).toBe(p);
      // the kind is one the intake schema accepts
      expect(parseIntake({ kind: p.intakeKind, site: { prodUrl: "https://prod.example" } }).errors).toEqual([]);
    }
    expect(resolveProfile("commerce")).toBeUndefined(); // the store-versus-content word is not a profile
    expect(qaProfile("nope")).toBeUndefined();
  });

  it("decides every readiness item, and an item that is off or needs an attestation says why", () => {
    for (const p of PROFILES) {
      expect(Object.keys(p.readiness).sort()).toEqual([...ITEM_IDS].sort());
      for (const [id, rule] of Object.entries(p.readiness)) {
        if (rule === "on") continue;
        const why = "off" in rule ? rule.off : "attest" in rule ? rule.attest : "on" in rule ? rule.on : rule.optional;
        expect(why.trim().length, `${p.id}/${id}`).toBeGreaterThan(10);
      }
    }
  });

  it("names only modules and checks that exist", () => {
    for (const p of PROFILES) {
      for (const m of p.run.only ?? []) expect(MODULES[m], `${p.id}: module ${m}`).toBeDefined();
      for (const c of p.run.skipChecks ?? []) expect(ALL_CHECKS_BY_NAME[c], `${p.id}: check ${c}`).toBeDefined();
    }
  });

  it("encodes the design's calls: new-site has no prod and no score, platform-change no visual, cms-upgrade no sweep", () => {
    expect(qaProfile("new-site")).toMatchObject({ needsProd: false, run: { base: "e2e" } });
    expect(qaProfile("new-site")?.readiness.score).toHaveProperty("off");
    expect(qaProfile("platform-change")?.run.only).not.toContain("visual");
    // checkout cannot be judged by a run after a backend swap: reachable only by a human attestation
    expect(qaProfile("platform-change")?.readiness.checkout).toHaveProperty("attest");
    expect(qaProfile("cms-upgrade")?.sweep).toBe(false);
    expect(qaProfile("cms-upgrade")?.readiness["qa-sweep"]).toHaveProperty("off");
    for (const p of PROFILES) if (p.id !== "new-site") expect(p.needsProd).toBe(true);
  });

  it("docs/qa-profiles.md is exactly what `parity qa profiles --md` prints", () => {
    const doc = readFileSync(join(import.meta.dirname, "../../docs/qa-profiles.md"), "utf8");
    expect(doc).toBe(profilesMarkdown());
    expect(doc).toContain("`new-site`");
  });
});

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scenarioById } from "../../src/engine/scenarios.ts";
import { readiness } from "../../src/hub/readiness.ts";
import {
  MANUAL_TEMPLATES,
  caseUrl,
  evidenceDir,
  initManual,
  manualEvidence,
  manualFile,
  manualReadinessItem,
  readManual,
  recordManual,
} from "../../src/qa/manual.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
});
afterEach(() => tmp.cleanup());

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

describe("templates", () => {
  it("cover the oficina device cases, each tied to a known scenario", () => {
    expect(MANUAL_TEMPLATES.length).toBeGreaterThanOrEqual(8);
    const ids = MANUAL_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of MANUAL_TEMPLATES) {
      expect(scenarioById(t.scenario), `${t.id} → ${t.scenario}`).toBeDefined();
      if (t.linkScenario) expect(scenarioById(t.linkScenario)?.urlDecorations, t.id).toBeTruthy();
      expect(t.steps.length, t.id).toBeGreaterThan(0);
    }
    for (const s of ["voiceover", "ios-low-power", "inapp-whatsapp", "inapp-instagram", "inapp-facebook"]) {
      expect(MANUAL_TEMPLATES.some((t) => t.scenario === s), s).toBe(true);
    }
  });
});

describe("initManual", () => {
  it("writes every template as pending, with the page paths given", () => {
    const r = initManual(dir, { candUrl: "https://cand.example.com", pages: { pdp: "/x/p", plp: "/c" } });
    expect(r.added.length).toBe(MANUAL_TEMPLATES.length);
    const read = readManual(dir);
    expect(read.state).toBe("ok");
    const cases = read.state === "ok" ? read.checklist.cases : [];
    expect(cases.every((c) => c.status === "pending")).toBe(true);
    expect(cases.find((c) => c.id === "voiceover-pdp")?.path).toBe("/x/p");
    expect(cases.find((c) => c.id === "ios-slow-network")?.path).toBe("/c");
  });

  it("never overwrites a person's verdict on a re-run", () => {
    initManual(dir, {});
    recordManual(dir, "inapp-whatsapp", { status: "fail", note: "abre a home" });
    const r = initManual(dir, { pages: { pdp: "/other/p" } });
    expect(r.added).toEqual([]);
    const c = readManual(dir);
    const wa = c.state === "ok" ? c.checklist.cases.find((x) => x.id === "inapp-whatsapp") : undefined;
    expect(wa?.status).toBe("fail");
    expect(wa?.note).toBe("abre a home");
    expect(wa?.path).toBe("/");
  });

  it("refuses to touch an invalid file instead of replacing it", () => {
    initManual(dir, {});
    writeFileSync(manualFile(dir), "{ not json");
    expect(() => initManual(dir, {})).toThrow(/invalid/);
    expect(readFileSync(manualFile(dir), "utf8")).toBe("{ not json");
  });
});

describe("recordManual", () => {
  beforeEach(() => initManual(dir, {}));

  it("needs a note to fail or block", () => {
    expect(() => recordManual(dir, "voiceover-pdp", { status: "fail" })).toThrow(/note/);
    expect(() => recordManual(dir, "voiceover-pdp", { status: "blocked", note: "  " })).toThrow(/note/);
    expect(recordManual(dir, "voiceover-pdp", { status: "pass" }).status).toBe("pass");
  });

  it("stores evidence under qa/evidence and lists it on the case", () => {
    const c = recordManual(dir, "voiceover-pdp", { status: "pass", evidence: [{ name: "IMG_1.PNG", bytes: png }], now: new Date("2026-12-22T10:00:00Z") });
    expect(c.evidence).toHaveLength(1);
    const file = c.evidence[0]?.file ?? "";
    expect(file).toMatch(/^voiceover-pdp-.*\.png$/);
    expect(existsSync(join(evidenceDir(dir), file))).toBe(true);
    expect(manualEvidence(dir, file)?.bytes).toEqual(png);
  });

  it("refuses unknown cases, file types and empty files", () => {
    expect(() => recordManual(dir, "nope", { status: "pass" })).toThrow(/no case/);
    expect(() => recordManual(dir, "voiceover-pdp", { status: "pass", evidence: [{ name: "x.exe", bytes: png }] })).toThrow(/only/);
    expect(() => recordManual(dir, "voiceover-pdp", { status: "pass", evidence: [{ name: "x.png", bytes: Buffer.alloc(0) }] })).toThrow(/empty/);
  });

  it("serves evidence only by a name a case lists", () => {
    writeFileSync(join(dir, "qa", "secret.png"), png);
    expect(manualEvidence(dir, "secret.png")).toBeNull();
    expect(manualEvidence(dir, "../migration.json")).toBeNull();
  });
});

describe("caseUrl", () => {
  it("carries the in-app arrival params on in-app cases only", () => {
    initManual(dir, { pages: { pdp: "/x/p" } });
    const read = readManual(dir);
    const cases = read.state === "ok" ? read.checklist.cases : [];
    const wa = cases.find((c) => c.id === "inapp-whatsapp");
    const vo = cases.find((c) => c.id === "voiceover-pdp");
    expect(new URL(caseUrl(wa!, "https://cand.example.com") ?? "").searchParams.get("utm_source")).toBe("whatsapp");
    expect(caseUrl(vo!, "https://cand.example.com")).toBe("https://cand.example.com/x/p");
    expect(caseUrl(vo!, undefined)).toBeNull();
  });
});

describe("readiness item", () => {
  it("is absent with no checklist: opt-in, never a pass by absence", () => {
    expect(manualReadinessItem(dir)).toBeNull();
    expect(readiness(dir).items.some((i) => i.id === "manual-scenarios")).toBe(false);
  });

  it("is unknown while a case is pending, fail on a failure, pass only when all passed", () => {
    initManual(dir, {});
    expect(manualReadinessItem(dir)?.status).toBe("unknown");
    const ids = MANUAL_TEMPLATES.map((t) => t.id);
    for (const id of ids) recordManual(dir, id, { status: "pass" });
    expect(manualReadinessItem(dir)?.status).toBe("pass");
    recordManual(dir, ids[0] as string, { status: "blocked", note: "sem iPhone hoje" });
    expect(manualReadinessItem(dir)?.status).toBe("unknown");
    recordManual(dir, ids[1] as string, { status: "fail", note: "não anuncia o preço" });
    expect(manualReadinessItem(dir)?.status).toBe("fail");
    expect(readiness(dir).items.find((i) => i.id === "manual-scenarios")?.status).toBe("fail");
  });

  it("an empty checklist is unknown, not a pass", () => {
    initManual(dir, {});
    writeFileSync(manualFile(dir), JSON.stringify({ version: 1, cases: [] }));
    expect(manualReadinessItem(dir)?.status).toBe("unknown");
  });
});

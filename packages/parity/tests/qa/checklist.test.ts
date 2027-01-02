import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scenarioById } from "../../src/engine/scenarios.ts";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { printReadiness } from "../../src/commands/readiness.ts";
import { readiness, readinessExit } from "../../src/hub/readiness.ts";
import {
  SECTIONS,
  TEMPLATES,
  addItem,
  checklistAttestation,
  checklistEvidence,
  checklistFile,
  checklistReadinessItem,
  evidenceDir,
  initChecklist,
  itemUrl,
  readChecklist,
  recordItem,
  suggestions,
} from "../../src/qa/checklist.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
});
afterEach(() => tmp.cleanup());

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const items = () => {
  const r = readChecklist(dir);
  return r.state === "ok" ? r.checklist.items : [];
};

describe("templates", () => {
  it("cover pages, features, third parties, SEO and the device cases, with unique ids", () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(25);
    const ids = TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of ["pages", "features", "third-party", "forms", "seo", "performance", "security", "device"]) {
      expect(TEMPLATES.some((t) => t.section === s), s).toBe(true);
    }
  });

  it("back items only with checks that exist, and device cases with known scenarios", () => {
    const backed = TEMPLATES.filter((t) => t.backedBy?.length);
    expect(backed.length).toBeGreaterThan(10);
    for (const t of backed) for (const c of t.backedBy ?? []) expect(ALL_CHECKS_BY_NAME[c], `${t.id} → ${c}`).toBeDefined();
    const device = TEMPLATES.filter((t) => t.section === "device");
    expect(device.length).toBe(8);
    for (const t of device) {
      expect(scenarioById(t.scenario ?? ""), t.id).toBeDefined();
      expect(t.steps?.length, t.id).toBeGreaterThan(0);
      if (t.linkScenario) expect(scenarioById(t.linkScenario)?.urlDecorations, t.id).toBeTruthy();
    }
  });
});

describe("initChecklist", () => {
  it("writes every template as todo, with the page paths given", () => {
    const r = initChecklist(dir, { candUrl: "https://cand.example.com", pages: { pdp: "/x/p", plp: "/c" } });
    expect(r.added.length).toBe(TEMPLATES.length);
    expect(items().every((i) => i.status === "todo")).toBe(true);
    expect(items().find((i) => i.id === "voiceover-pdp")?.path).toBe("/x/p");
    expect(items().find((i) => i.id === "page-plp")?.path).toBe("/c");
  });

  it("can start with some sections only, and add the rest later", () => {
    initChecklist(dir, { sections: ["device"] });
    expect(new Set(items().map((i) => i.section))).toEqual(new Set(["device"]));
    const r = initChecklist(dir, {});
    expect(r.added.length).toBe(TEMPLATES.length - 8);
  });

  it("never overwrites a person's verdict on a re-run", () => {
    initChecklist(dir, {});
    recordItem(dir, "inapp-whatsapp", { status: "fail", note: "abre a home" });
    const r = initChecklist(dir, { pages: { pdp: "/other/p" } });
    expect(r.added).toEqual([]);
    const wa = items().find((x) => x.id === "inapp-whatsapp");
    expect(wa?.status).toBe("fail");
    expect(wa?.note).toBe("abre a home");
    expect(wa?.path).toBe("/");
  });

  it("refuses to touch an invalid file instead of replacing it", () => {
    initChecklist(dir, {});
    writeFileSync(checklistFile(dir), "{ not json");
    expect(() => initChecklist(dir, {})).toThrow(/never overwritten/);
    expect(readFileSync(checklistFile(dir), "utf8")).toBe("{ not json");
  });
});

describe("the #895 qa/manual.json", () => {
  const legacy = {
    version: 1,
    candUrl: "https://cand.example.com",
    cases: [
      { id: "inapp-whatsapp", scenario: "inapp-whatsapp", linkScenario: "inapp-whatsapp", title: "Link aberto no WhatsApp", device: "iPhone", path: "/x/p", steps: ["a"], expected: "b", status: "fail", note: "abre a home", by: "QA", at: "2026-12-22T10:00:00.000Z", evidence: [{ file: "inapp-whatsapp-1.png", at: "2026-12-22T10:00:00.000Z" }] },
      { id: "voiceover-pdp", scenario: "voiceover", title: "VoiceOver", device: "iPhone", path: "/", steps: ["a"], expected: "b", status: "pass", evidence: [] },
    ],
  };
  beforeEach(() => {
    mkdirSync(join(dir, "qa"), { recursive: true });
    writeFileSync(join(dir, "qa", "manual.json"), JSON.stringify(legacy));
  });

  it("is read as checklist items with every verdict kept", () => {
    const r = readChecklist(dir);
    expect(r.state === "ok" && r.legacy).toBe(true);
    const wa = items().find((i) => i.id === "inapp-whatsapp");
    expect(wa).toMatchObject({ section: "device", status: "fail", note: "abre a home", by: "QA" });
    expect(wa?.evidence[0]).toMatchObject({ file: "inapp-whatsapp-1.png", side: "device" });
    expect(items().find((i) => i.id === "voiceover-pdp")?.status).toBe("done");
  });

  it("is carried into checklist.json on the next write, and the old file stays", () => {
    initChecklist(dir, {});
    expect(existsSync(checklistFile(dir))).toBe(true);
    expect(existsSync(join(dir, "qa", "manual.json"))).toBe(true);
    expect(items().find((i) => i.id === "inapp-whatsapp")?.status).toBe("fail");
  });
});

describe("recordItem", () => {
  beforeEach(() => initChecklist(dir, {}));

  it("needs a note for anything short of done", () => {
    for (const status of ["partial", "fail", "blocked"] as const) {
      expect(() => recordItem(dir, "page-home", { status })).toThrow(/note/);
    }
    expect(recordItem(dir, "page-home", { status: "done" }).status).toBe("done");
  });

  it("an attesting item needs who and what to be done, and then answers as the attestation", () => {
    expect(() => recordItem(dir, "feature-checkout", { status: "done" })).toThrow(/attests/);
    expect(checklistAttestation(dir, "checkout")).toBeNull();
    recordItem(dir, "feature-checkout", { status: "done", by: "Gimenes", note: "compra até o Pix em produção, pedido cancelado" });
    expect(checklistAttestation(dir, "checkout")).toMatchObject({ by: "Gimenes" });
  });

  it("stores evidence with its side and serves only listed files", () => {
    const i = recordItem(dir, "page-pdp", { status: "done", evidence: [{ name: "prod.PNG", bytes: png, side: "prod" }] });
    const file = i.evidence[0]?.file ?? "";
    expect(i.evidence[0]?.side).toBe("prod");
    expect(existsSync(join(evidenceDir(dir), file))).toBe(true);
    expect(checklistEvidence(dir, file)?.bytes).toEqual(png);
    writeFileSync(join(dir, "qa", "secret.png"), png);
    expect(checklistEvidence(dir, "secret.png")).toBeNull();
    expect(checklistEvidence(dir, "../qa.json")).toBeNull();
  });

  it("refuses unknown items, file types and empty files", () => {
    expect(() => recordItem(dir, "nope", { status: "done" })).toThrow(/no item/);
    expect(() => recordItem(dir, "page-home", { status: "done", evidence: [{ name: "x.exe", bytes: png }] })).toThrow(/only/);
    expect(() => recordItem(dir, "page-home", { status: "done", evidence: [{ name: "x.png", bytes: Buffer.alloc(0) }] })).toThrow(/empty/);
  });
});

describe("itemUrl", () => {
  it("carries the in-app arrival params on in-app items only", () => {
    initChecklist(dir, { pages: { pdp: "/x/p" } });
    const wa = items().find((i) => i.id === "inapp-whatsapp");
    const vo = items().find((i) => i.id === "voiceover-pdp");
    expect(new URL(itemUrl(wa!, "https://cand.example.com") ?? "").searchParams.get("utm_source")).toBe("whatsapp");
    expect(itemUrl(vo!, "https://cand.example.com")).toBe("https://cand.example.com/x/p");
    expect(itemUrl(vo!, undefined)).toBeNull();
    expect(itemUrl({ path: undefined }, "https://cand.example.com")).toBeNull();
  });
});

describe("suggestions", () => {
  const writeRun = (id: string, checks: Array<{ name: string; status: string; summary?: string }>) => {
    const d = join(dir, "parity-output", "runs", id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "report.json"), JSON.stringify({ id, timestamp: id, checks }));
  };

  it("shows what the newest run of the item's checks said, and never sets the status", () => {
    initChecklist(dir, {});
    writeRun("2026-12-01T00-00-00Z", [{ name: "search-results", status: "pass" }, { name: "search-autocomplete", status: "pass" }]);
    writeRun("2026-12-02T00-00-00Z", [{ name: "not-found-parity", status: "fail", summary: "404 returns 200" }, { name: "search-results", status: "skipped" }]);
    const s = suggestions(items(), dir);
    expect(s["page-404"]?.state).toBe("fail");
    expect(s["page-search"]?.state).toBe("ok");
    expect(s["page-cart"]?.state).toBe("not-measured");
    expect(s["forms-newsletter"]).toBeUndefined();
    expect(items().every((i) => i.status === "todo")).toBe(true);
  });
});

describe("readiness item", () => {
  it("is absent with no checklist: opt-in, never a pass by absence", () => {
    expect(checklistReadinessItem(dir)).toBeNull();
    expect(readiness(dir).items.some((i) => i.id === "qa-checklist")).toBe(false);
  });

  it("is unknown while anything is open, fail on a failure, pass only when all are done", () => {
    initChecklist(dir, { sections: ["device"] });
    expect(checklistReadinessItem(dir)?.status).toBe("unknown");
    const ids = items().map((i) => i.id);
    expect(ids.length).toBe(8);
    for (const id of ids) recordItem(dir, id, { status: "done" });
    expect(checklistReadinessItem(dir)?.status).toBe("pass");
    recordItem(dir, ids[0] as string, { status: "partial", note: "só no iOS" });
    expect(checklistReadinessItem(dir)?.status).toBe("unknown");
    recordItem(dir, ids[1] as string, { status: "fail", note: "não anuncia o preço" });
    expect(checklistReadinessItem(dir)?.status).toBe("fail");
    expect(readiness(dir).items.find((i) => i.id === "qa-checklist")?.status).toBe("fail");
  });

  it("an empty checklist is unknown, not a pass", () => {
    initChecklist(dir, {});
    writeFileSync(checklistFile(dir), JSON.stringify({ version: 1, items: [] }));
    expect(checklistReadinessItem(dir)?.status).toBe("unknown");
  });

  it("the section list is the one the UI groups by", () => {
    expect(SECTIONS.length).toBeGreaterThanOrEqual(8);
  });
});

describe("cutover items", () => {
  const note = { id: "canonical-prefix", section: "cutover" as const, label: "canonical uses the public domain" };

  it("an open one is shown and does not count, but fails the --cutover gate until it is done", () => {
    addItem(dir, note);
    expect(items()).toHaveLength(1); // floor: there is an open item to ignore
    const plain = readiness(dir);
    expect(plain.cutover?.status).toBe("unknown");
    expect(plain.items.map((i) => i.id)).not.toContain("cutover");
    expect(checklistReadinessItem(dir)).toBeNull(); // only notes: no QA checklist was started

    const gate = readiness(dir, { cutover: true });
    expect(gate.items.find((i) => i.id === "cutover")?.status).toBe("unknown");
    expect(gate.ready).toBe(false);

    recordItem(dir, note.id, { status: "done" });
    expect(readiness(dir, { cutover: true }).items.find((i) => i.id === "cutover")?.status).toBe("pass");
  });

  it("does not hide an open QA item beside it", () => {
    initChecklist(dir, { sections: ["forms"] });
    addItem(dir, note);
    recordItem(dir, note.id, { status: "done" });
    expect(checklistReadinessItem(dir)?.status).toBe("unknown");
  });

  const state = (text: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), text);
  };
  const gate = () => readiness(dir, { cutover: true });
  const gateItem = () => gate().items.find((i) => i.id === "cutover");

  it("go-live notes still in migration.json block the --cutover gate", () => {
    for (const s of [{ goLiveNotes: ["check the tag"] }, { "go-live-checklist": { tag: "check" } }, { golivenote: "check the tag" }]) {
      state(JSON.stringify({ phase: "go-live", ...s }));
      expect(gateItem()?.status, JSON.stringify(s)).toBe("unknown");
      expect(gateItem()?.detail).toContain(Object.keys(s)[0]);
      expect(gateItem()?.detail).toContain("parity qa checklist add");
      expect(gate().ready).toBe(false);
      // Without the flag nothing about it is said.
      expect(readiness(dir)).not.toHaveProperty("cutover");
      expect(readiness(dir)).not.toHaveProperty("cutoverNote");
      expect(readiness(dir).items.map((i) => i.id)).not.toContain("cutover");
    }
  });

  it("moving one note does not open the gate for the ones left behind", () => {
    state(JSON.stringify({ goLiveNotes: ["tag", "dns", "redirects"], golivechecklist: { waf: "check" } }));
    expect(gateItem()?.detail).toContain("4 nota(s)");
    addItem(dir, note);
    expect(gateItem()?.detail).toContain("faltam"); // the checklist's own reading is still shown
    recordItem(dir, note.id, { status: "done" });
    expect(gateItem()?.status).toBe("unknown");
    expect(gateItem()?.detail).toContain("4 nota(s)");
    expect(gateItem()?.detail).toContain("apague a chave");
    expect(gate().ready).toBe(false);
    expect(gate().items.filter((i) => i.id === "cutover")).toHaveLength(1);
    // Without the flag the checklist reading is shown as before.
    expect(readiness(dir).cutover?.status).toBe("pass");

    recordItem(dir, note.id, { status: "fail", note: "wrong host" });
    expect(gateItem()?.status).toBe("fail"); // leftover notes never soften a failure
    expect(gateItem()?.detail).toContain("4 nota(s)");

    recordItem(dir, note.id, { status: "done" });
    state('{"goLiveNotes": ["tag"');
    expect(gateItem()?.status).toBe("unknown");
    state("{}");
    expect(gateItem()?.status).toBe("pass");
  });

  it("a migration.json that cannot be read is unknown, never \"no notes\"", () => {
    for (const text of ['{"goLiveNotes": ["check', "[]", "null"]) {
      state(text);
      expect(gateItem()?.status, text).toBe("unknown");
      expect(gateItem()?.detail).toContain("ilegível");
    }
  });

  it("with nothing noted anywhere the gate says so and its exit code does not move", () => {
    const says = () => {
      const { cutoverNote, ...rest } = gate();
      const plain = readiness(dir);
      expect(cutoverNote).toContain("nenhum item da virada");
      expect(rest.items).toEqual(plain.items);
      expect(readinessExit(gate())).toBe(readinessExit(plain));
      expect(plain).not.toHaveProperty("cutoverNote");
    };
    says(); // no .parity files at all
    for (const s of [{}, { goLiveNotes: [] }, { goLiveNotes: {} }, { goLiveNotes: " " }, { goLiveNotes: null }, { notes: ["x"] }]) {
      state(JSON.stringify(s));
      says();
    }
    initChecklist(dir, { sections: ["forms"] }); // a checklist, but no cutover item in it
    says();

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      printReadiness(gate());
      expect(log.mock.calls.flat().join("\n")).toContain("nenhum item da virada");
    } finally {
      log.mockRestore();
    }
  });

  it("add refuses an id in use, so a verdict is never replaced", () => {
    addItem(dir, note);
    recordItem(dir, note.id, { status: "fail", note: "wrong host" });
    expect(() => addItem(dir, note)).toThrow(/already/);
    expect(items()[0]?.status).toBe("fail");
  });
});

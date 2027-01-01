import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureKey, pairCaptures } from "../../src/checks/lib/pairing.ts";
import {
  SCENARIOS,
  decorateUrl,
  resolveScenarios,
  scenarioById,
  scenariosMarkdown,
} from "../../src/engine/scenarios.ts";
import { FlowCapture, ParityRc, StepCapture } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

describe("scenario table", () => {
  it("has the presets the plan names, with unique ids", () => {
    // Floor first: every assertion below iterates this table, and an empty one would pass them all.
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(13);
    const ids = SCENARIOS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["slow-3g", "low-power", "inapp-instagram", "returning", "keyboard", "voiceover"]) {
      expect(scenarioById(id), id).toBeDefined();
    }
  });

  it("keeps animations running in the motion scenario: freezing them would measure the freeze", () => {
    const lp = scenarioById("low-power");
    expect(lp?.media?.reducedMotion).toBe(true);
    expect(lp?.keepMotion).toBe(true);
  });

  it("marks every network/CPU/AX-tree scenario as needing CDP", () => {
    const cdp = SCENARIOS.filter((s) => s.network || s.cpuThrottle || s.a11y === "tree");
    expect(cdp.length).toBeGreaterThan(0);
    for (const s of cdp) expect(s.needsCdp, s.id).toBe(true);
  });

  it("gives every in-app scenario a user agent carrying its app token and arrival params", () => {
    // The real app on a phone is its own device-only item: no user agent stands in for it.
    const inApp = SCENARIOS.filter((s) => s.kind === "in-app" && !s.manualOnly);
    expect(inApp.length).toBe(3);
    const token: Record<string, RegExp> = {
      "inapp-instagram": /Instagram/,
      "inapp-facebook": /FBAN\/FBIOS/,
      "inapp-whatsapp": /WhatsApp/,
    };
    for (const s of inApp) {
      expect(s.userAgent, s.id).toMatch(token[s.id] as RegExp);
      expect(s.urlDecorations?.utm_source, s.id).toBeTruthy();
    }
  });
});

describe("resolveScenarios", () => {
  it("resolves known ids in order, de-duplicated", () => {
    const r = resolveScenarios(["slow-3g", " inapp-facebook ", "slow-3g", ""]);
    expect(r.ok && r.scenarios.map((s) => s.id)).toEqual(["slow-3g", "inapp-facebook"]);
  });

  it("refuses an unknown id instead of dropping it", () => {
    const r = resolveScenarios(["slow-3g", "slow-5g"]);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/unknown scenario: slow-5g/);
  });

  it("refuses a device-only scenario: it is a checklist, never automated coverage", () => {
    const r = resolveScenarios(["voiceover"]);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/real device/);
  });
});

describe("decorateUrl", () => {
  it("adds the arrival params without overriding ones the URL already carries", () => {
    const fb = scenarioById("inapp-facebook");
    const out = new URL(decorateUrl("https://example.com/p/x?utm_source=newsletter", fb));
    expect(out.searchParams.get("utm_source")).toBe("newsletter");
    expect(out.searchParams.get("fbclid")).toBe("parity");
  });

  it("leaves the URL alone with no scenario or no decorations", () => {
    expect(decorateUrl("https://example.com/", undefined)).toBe("https://example.com/");
    expect(decorateUrl("https://example.com/", scenarioById("slow-3g"))).toBe("https://example.com/");
  });
});

describe("pairing under scenarios", () => {
  it("keeps the exact pre-scenario key when no scenario is set (baselines match on it)", () => {
    const c = makePageCapture({ url: "https://example.com/p/x", viewport: "mobile" });
    expect(captureKey(c)).toBe("/p/x::mobile");
    expect(captureKey({ ...c, pairKey: "pdp" })).toBe("pdp::mobile");
  });

  it("never pairs a scenario capture with the default capture of the same page", () => {
    const prod = [
      makePageCapture({ side: "prod" }),
      makePageCapture({ side: "prod", scenario: "slow-3g" }),
    ];
    const cand = [makePageCapture({ side: "cand", url: "https://cand.example.com/", scenario: "slow-3g" })];
    const { pairs, orphansProd } = pairCaptures(prod, cand);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.prod.scenario).toBe("slow-3g");
    expect(orphansProd.map((p) => p.scenario)).toEqual([undefined]);
  });
});

describe("schema stays additive", () => {
  it("parses a step, a flow and an rc written before scenarios existed", () => {
    const step = { step: 1, name: "home", side: "prod", viewport: "mobile", status: "ok", durationMs: 1, screenshotPath: "/x.png" };
    expect(StepCapture.parse(step).scenario).toBeUndefined();
    expect(FlowCapture.parse({ flow: "homepage", side: "prod", viewport: "mobile", pages: [], totalDurationMs: 1 }).scenario).toBeUndefined();
    expect(ParityRc.parse({}).scenarios).toBeUndefined();
    expect(ParityRc.parse({ scenarios: ["slow-3g"] }).scenarios).toEqual(["slow-3g"]);
  });
});

describe("docs/scenarios.md", () => {
  it("carries exactly the generated table", () => {
    const doc = readFileSync(join(__dirname, "../../docs/scenarios.md"), "utf8");
    const m = doc.match(/<!-- generated[^\n]*-->\n([\s\S]*?)\n<!-- end generated -->/);
    expect(m, "generated block missing from docs/scenarios.md").not.toBeNull();
    expect(m?.[1]).toBe(scenariosMarkdown());
  });
});

describe("scenarioCdpCommands", () => {
  it("throttles the network in bytes per second", async () => {
    const { scenarioCdpCommands } = await import("../../src/engine/scenarios.ts");
    const cmds = scenarioCdpCommands(scenarioById("slow-3g")!);
    const net = cmds.find((c) => c.method === "Network.emulateNetworkConditions");
    expect(net?.params).toMatchObject({ offline: false, latency: 400, downloadThroughput: 51200 });
  });

  it("does not throttle offline-after-load up front: the load must finish first", async () => {
    const { scenarioCdpCommands } = await import("../../src/engine/scenarios.ts");
    expect(scenarioCdpCommands(scenarioById("offline-after-load")!)).toEqual([]);
  });

  it("re-lists reduced motion when it sets reduced data (one call sets every media feature)", async () => {
    const { scenarioCdpCommands } = await import("../../src/engine/scenarios.ts");
    const cmds = scenarioCdpCommands(scenarioById("low-power")!);
    expect(cmds.map((c) => c.method)).toEqual(["Emulation.setCPUThrottlingRate", "Emulation.setEmulatedMedia"]);
    const media = cmds[1]?.params.features as { name: string }[];
    expect(media.map((f) => f.name).sort()).toEqual(["prefers-reduced-data", "prefers-reduced-motion"]);
  });

  it("sends nothing for a scenario with no CDP need", async () => {
    const { scenarioCdpCommands } = await import("../../src/engine/scenarios.ts");
    expect(scenarioCdpCommands(scenarioById("inapp-instagram")!)).toEqual([]);
  });
});

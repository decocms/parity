import { describe, expect, it } from "vitest";
import type { SettingsView } from "../../../cockpit/src/lib/hub.ts";
import { SETTING_META, lockedText, needsWebhook, sourceText } from "../../../cockpit/src/lib/settings.ts";
import { SETTING_KEYS } from "../../src/server/hub-settings.ts";

const view = (over: Partial<Record<string, { set: boolean; source: "flag" | "env" | "file" | null; locked?: boolean }>> = {}): SettingsView => ({
  persisted: true,
  adminConfigured: true,
  canWrite: true,
  keys: SETTING_KEYS.map((key) => ({ key, secret: ["token", "adminToken", "notifyUrl", "chatBotToken", "chatSigningSecret"].includes(key), locked: false, ...(over[key] ?? { set: false, source: null }) })),
});

describe("settings page logic", () => {
  it("has a label and a hint for every key the server knows, in a single row each", () => {
    expect(SETTING_KEYS).toHaveLength(13); // floor: an empty enumeration would pass the equality below
    // `machineModes` is set per machine, in Configurações › Máquinas.
    expect([...SETTING_META.map((m) => m.key), "machineModes"].sort()).toEqual([...SETTING_KEYS].sort());
    for (const m of SETTING_META) {
      expect(m.label.length, m.key).toBeGreaterThan(0);
      expect(m.hint.length, m.key).toBeGreaterThan(0);
    }
  });

  it("says where a value comes from without having it", () => {
    expect(sourceText({ set: false, source: null })).toBe("não definido");
    expect(sourceText({ set: true, source: "env" })).toBe("definido (via env)");
    expect(sourceText({ set: true, source: "flag" })).toBe("definido (via flag)");
    expect(sourceText({ set: true, source: "file" })).toBe("definido (via arquivo)");
  });

  it("a key the process was given is read-only and says why; a file key is editable", () => {
    expect(lockedText({ locked: true, source: "env" })).toContain("variável de ambiente");
    expect(lockedText({ locked: true, source: "flag" })).toContain("flag");
    expect(lockedText({ locked: false, source: "file" })).toBeNull();
  });

  it("the attention bar offers the page only when the answer is 'no webhook'", () => {
    expect(needsWebhook(view())).toBe(true);
    expect(needsWebhook(view({ notifyUrl: { set: true, source: "file" } }))).toBe(false);
    expect(needsWebhook(view({ notifyUrl: { set: true, source: "env", locked: true } }))).toBe(false);
    // Unknown is not "unset": still loading, or a hub that predates the page, says nothing.
    expect(needsWebhook(undefined)).toBe(false);
    expect(needsWebhook(null)).toBe(false);
    expect(needsWebhook({ ...view(), keys: [] })).toBe(false);
  });
});

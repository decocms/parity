import { describe, expect, it } from "vitest";
import type { SettingsView } from "../../../cockpit/src/lib/hub.ts";
import { SETTING_META, botInstallUrl, chatState, hostOf, lockedText, needsWebhook, sourceText } from "../../../cockpit/src/lib/settings.ts";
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

  describe("deco.chat status", () => {
    const FILE = { set: true, source: "file" as const };
    const ALL = { chatUrl: FILE, chatRoom: FILE, publicUrl: FILE, chatBotId: FILE, chatBotToken: FILE, chatSigningSecret: FILE };
    const withChat = (over: Parameters<typeof view>[0], chat?: SettingsView["chat"]): SettingsView => ({ ...view(over), ...(chat ? { chat } : {}) });
    const ok = { at: 2000, status: 200, ok: true, words: "" };

    it("never says connected for an incomplete setup, whatever the last test said (false-positive fixture)", () => {
      // a stale pass from before a secret was removed must not show green
      for (const missing of ["chatUrl", "chatRoom", "publicUrl", "chatBotId", "chatBotToken", "chatSigningSecret"] as const) {
        const { [missing]: _drop, ...rest } = ALL;
        const s = chatState(withChat(rest, { configured: false, error: null, lastCheck: ok, lastInboundAt: 3000 }));
        expect(s.state, missing).toBe("incomplete");
      }
      expect(chatState(view())).toMatchObject({ state: "incomplete", step: 1 });
      expect(chatState(withChat({ chatUrl: FILE, chatRoom: FILE }))).toMatchObject({ state: "incomplete", step: 2 });
      expect(chatState(withChat({ chatUrl: FILE, chatRoom: FILE, publicUrl: FILE }))).toMatchObject({ state: "incomplete", step: 3 });
    });

    it("a complete setup nobody has tested is 'não testado', also on a hub that predates the status", () => {
      expect(chatState(withChat(ALL, { configured: true, error: null, lastCheck: null, lastInboundAt: null }))).toMatchObject({ state: "untested", text: expect.stringContaining("Não testado") });
      expect(chatState(withChat(ALL, { configured: true, error: null }))).toMatchObject({ state: "untested" });
      expect(chatState(withChat(ALL)).state).toBe("untested");
      // an inbound event alone is not a passed send test
      expect(chatState(withChat(ALL, { configured: true, error: null, lastCheck: null, lastInboundAt: 5 })).state).toBe("untested");
    });

    it("connected needs a passed test with no newer refusal; errors say it in words", () => {
      expect(chatState(withChat(ALL, { configured: true, error: null, lastCheck: ok })).state).toBe("connected");
      const refusal = { status: 404, at: 3000, words: "bot não instalado nesta sala" };
      expect(chatState(withChat(ALL, { configured: true, error: refusal, lastCheck: ok }))).toMatchObject({ state: "error", text: expect.stringContaining("bot não instalado") });
      expect(chatState(withChat(ALL, { configured: true, error: refusal, lastCheck: null })).state).toBe("error");
      // a refusal older than a passed test is history
      expect(chatState(withChat(ALL, { configured: true, error: { ...refusal, at: 1000 }, lastCheck: ok })).state).toBe("connected");
      expect(chatState(withChat(ALL, { configured: true, error: null, lastCheck: { at: 1, status: 401, ok: false, words: "token errado" } }))).toMatchObject({ state: "error", text: expect.stringContaining("token errado") });
    });

    it("several organizations on one hub: off, whatever a test once said", () => {
      expect(chatState(withChat(ALL, { configured: true, off: true, error: null, lastCheck: ok, lastInboundAt: 5 })).state).toBe("off");
      expect(chatState(withChat(ALL, { configured: true, off: false, error: null, lastCheck: ok })).state).toBe("connected");
    });

    it("an address nothing checked (env, file) is shown as written instead of breaking the page", () => {
      expect(hostOf("https://chat.example.test/x")).toBe("chat.example.test");
      expect(hostOf("chat.example.test")).toBe("chat.example.test");
      expect(hostOf("localhost:3000")).toBe("localhost:3000");
    });

    it("the install URL uses the public address, or the page's own only when it is not loopback", () => {
      expect(botInstallUrl("https://hub.example.test/", "http://localhost:3000")).toBe("https://hub.example.test/api/chat/bot");
      expect(botInstallUrl(undefined, "https://hub.example.test")).toBe("https://hub.example.test/api/chat/bot");
      for (const o of ["http://localhost:5173", "http://127.0.0.1:3000", "http://[::1]:3000", "http://0.0.0.0:80"]) expect(botInstallUrl(undefined, o), o).toBeNull();
      expect(botInstallUrl(undefined, "nonsense")).toBeNull();
    });

    it("the five chat keys live in the deco.chat tab, none left in the Hub tab", () => {
      const chat = SETTING_META.filter((m) => m.group === "chat").map((m) => m.key);
      expect(chat.sort()).toEqual(["chatBotId", "chatBotToken", "chatRoom", "chatSigningSecret", "chatUrl"]);
    });
  });
});

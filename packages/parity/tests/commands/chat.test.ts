import { describe, expect, it, vi } from "vitest";
import { chatSayCommand } from "../../src/commands/chat.ts";

const ok = () =>
  vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch &
    ReturnType<typeof vi.fn>;

describe("parity chat say", () => {
  it("posts to the local hub with the HUB token and the migration's dir, never a bot token", async () => {
    const f = ok();
    const env = {
      PARITY_HUB_TOKEN: "hub-tok",
      PARITY_HUB_CHAT_BOT_TOKEN: "bot-secret",
    } as NodeJS.ProcessEnv;
    expect(await chatSayCommand("tudo certo", { dir: ".parity", replyTo: "42" }, f, env)).toBe(0);
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://127.0.0.1:4400/api/chat/say");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer hub-tok");
    expect(JSON.stringify(init)).not.toContain("bot-secret");
    expect(JSON.parse(String(init.body))).toMatchObject({ text: "tudo certo", reply_to: 42 });
  });

  it("refuses an empty text, a bad --reply-to, and a hub token over plain http to another host", async () => {
    const f = ok();
    expect(await chatSayCommand("  ", { dir: ".parity" }, f, {})).toBe(1);
    expect(await chatSayCommand("x", { dir: ".parity", replyTo: "abc" }, f, {})).toBe(1);
    expect(
      await chatSayCommand("x", { dir: ".parity", hub: "http://hub.example.test" }, f, {}),
    ).toBe(1);
    expect(f).not.toHaveBeenCalled();
  });

  it("exits 1 when the hub refuses or is unreachable", async () => {
    const refuse = vi.fn(
      async () => new Response(JSON.stringify({ error: "no thread" }), { status: 409 }),
    ) as unknown as typeof fetch;
    expect(await chatSayCommand("x", { dir: ".parity" }, refuse, {})).toBe(1);
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await chatSayCommand("x", { dir: ".parity" }, down, {})).toBe(1);
  });
});

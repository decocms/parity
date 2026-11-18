import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// MAIL_WAIT_MS is read at import: shrink it so a 429 "wait" does not take a minute.
vi.stubEnv("PARITY_MAIL_WAIT_MS", "1");
const acc = await import("../../../src/engine/login/accounts.ts");
const sess = await import("../../../src/engine/login/session.ts");

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("disposable inbox (mocked mail.tm)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("creates an inbox, treats 429 as wait, and reads the code from the newest mail", async () => {
    let tokenCalls = 0;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      const u = String(url);
      if (u.endsWith("/domains")) return ok({ "hydra:member": [{ domain: "mail.example" }] });
      if (u.endsWith("/accounts")) return ok({});
      if (u.endsWith("/token")) {
        tokenCalls++;
        return tokenCalls === 1 ? new Response("slow down", { status: 429 }) : ok({ token: "T" });
      }
      if (u.endsWith("/messages"))
        return ok({ "hydra:member": [{ id: "m1", createdAt: new Date().toISOString() }] });
      if (u.endsWith("/messages/m1")) return ok({ subject: "Código", text: "Seu código: 731904" });
      throw new Error(`unexpected ${u}`);
    }) as typeof fetch;
    const inbox = await acc.createInbox();
    expect(inbox.email).toMatch(/@mail\.example$/);
    expect(tokenCalls).toBe(2); // the 429 waited and retried, it did not fail
    const code = await acc.waitForAccessCode(
      { provider: inbox.provider, token: inbox.token },
      Date.now() - 1000,
      5_000,
    );
    expect(code).toBe("731904");
  });

  it("falls back to mail.gw when mail.tm is down", async () => {
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes("api.mail.tm")) throw new Error("down");
      if (u.endsWith("/domains")) return ok({ "hydra:member": [{ domain: "gw.example" }] });
      if (u.endsWith("/token")) return ok({ token: "T" });
      return ok({});
    }) as typeof fetch;
    expect((await acc.createInbox()).provider).toBe("mail.gw");
  });
});

describe("resolveAccount rate-safety", () => {
  beforeEach(() => {
    process.env.PARITY_ACCOUNTS_DIR = mkdtempSync(join(tmpdir(), "parity-rs-"));
    process.env.PARITY_LOGIN_EMAIL = undefined;
    // biome-ignore lint/performance/noDelete: env vars stringify undefined
    delete process.env.PARITY_LOGIN_EMAIL;
  });
  // A page that fails the test if anything is typed into or clicked on it.
  const untouchedPage = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error("the page must not be touched");
      },
    },
  ) as never;

  it("autoAccount:false never creates anything", async () => {
    const r = await sess.resolveAccount("a.example", { autoAccount: false, page: untouchedPage });
    expect(r.account).toBeNull();
  });

  it("a remembered lockout stops the code request before the page is touched, inconclusive", async () => {
    acc.markLockout("locked.example");
    const r = await sess.resolveAccount("locked.example", { autoAccount: true, page: untouchedPage });
    expect(r).toMatchObject({ account: null, inconclusive: true });
    expect((r as { reason: string }).reason).toContain("not asking for a code again");
  });
});

describe("accessCodeLogin back-off", () => {
  it("stops after ONE send when the store answers with its lockout text; never reads the inbox", async () => {
    let clicks = 0;
    const loc = (visible: boolean, onClick?: () => void) => ({
      first: () => loc(visible, onClick),
      isVisible: async () => visible,
      fill: async () => undefined,
      click: async () => onClick?.(),
      count: async () => 0,
    });
    const page = {
      locator: (sel: string) =>
        sel.includes("type=email") ? loc(true) : sel.startsWith("button") ? loc(true, () => clicks++) : loc(false),
      waitForTimeout: async () => undefined,
      on: () => undefined,
      off: () => undefined,
      evaluate: async (_fn: unknown, src: string) =>
        new RegExp(src, "i").test(
          "Você digitou uma senha incorreta 5 vezes. Seu usuário foi bloqueado por uma hora.",
        ),
    } as never;
    const r = await sess.accessCodeLogin(page, {
      email: "x@mail.example",
      source: "created",
      inbox: { provider: "mail.tm", token: "t" },
    });
    expect(r).toMatchObject({ ok: false, backoff: true });
    expect(clicks).toBe(1);
  });
});

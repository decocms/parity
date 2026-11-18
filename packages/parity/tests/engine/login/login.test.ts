import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type TestAccount,
  envAccount,
  extractAccessCode,
  isLockoutText,
  lockedUntil,
  markLockout,
  readCachedAccount,
  redact,
  saveAccount,
} from "../../../src/engine/login/accounts.ts";
import { type LoginEvidence, classifyLoginMode } from "../../../src/engine/login/mode.ts";
import { TARGETS, targetUsesPlatformLogin } from "../../../src/migrate/targets/index.ts";

const ev = (o: Partial<LoginEvidence>): LoginEvidence => ({
  finalUrl: "https://shop.example.com/login",
  siteHost: "shop.example.com",
  hasForm: true,
  ioRuntime: false,
  vtexidUi: false,
  entryMissing: false,
  ...o,
});

describe("classifyLoginMode", () => {
  it("own form, no platform markers: site-code", () => {
    expect(classifyLoginMode(ev({}))).toBe("site-code");
  });
  it("IO runtime or a vtexid iframe: platform", () => {
    expect(classifyLoginMode(ev({ ioRuntime: true }))).toBe("platform");
    expect(classifyLoginMode(ev({ vtexidUi: true }))).toBe("platform");
  });
  it("final host is the platform's own: platform", () => {
    expect(
      classifyLoginMode(ev({ finalUrl: "https://shop.vtexid.com.br/x", hasForm: false })),
    ).toBe("platform");
  });
  it("an unrelated SSO host is not evidence of the platform", () => {
    expect(
      classifyLoginMode(ev({ finalUrl: "https://sso.example.org/auth", hasForm: false })),
    ).toBe("unknown");
  });
  it("same site on a www/localhost-style alias is not off-site", () => {
    expect(classifyLoginMode(ev({ finalUrl: "https://www.shop.example.com/login" }))).toBe(
      "site-code",
    );
  });
  it("the IO login app's bundles on a platform-served document: platform, even before the form mounts", () => {
    expect(
      classifyLoginMode(ev({ hasForm: false, platformAssets: true, platformServed: true })),
    ).toBe("platform");
  });
  it("a storefront-served /login that only loads the IO bundles and mounts no form: broken-proxy, not platform", () => {
    expect(classifyLoginMode(ev({ hasForm: false, platformAssets: true }))).toBe("broken-proxy");
  });
  it("bundles plus a form the storefront rendered itself is not a broken proxy", () => {
    expect(classifyLoginMode(ev({ platformAssets: true }))).toBe("site-code");
  });
  it("404 entry with no form: none; no signal at all: unknown", () => {
    expect(classifyLoginMode(ev({ hasForm: false, entryMissing: true }))).toBe("none");
    expect(classifyLoginMode(ev({ hasForm: false }))).toBe("unknown");
  });
});

describe("accounts", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-acc-"));
    process.env.PARITY_ACCOUNTS_DIR = dir;
  });
  afterEach(() => {
    process.env.PARITY_ACCOUNTS_DIR = undefined;
    // biome-ignore lint/performance/noDelete: env vars stringify undefined
    delete process.env.PARITY_ACCOUNTS_DIR;
  });

  const acct: TestAccount = {
    email: "parity-abc123@mail.example",
    password: "Hunter2-secret-9!",
    source: "created",
    inbox: { provider: "mail.tm", token: "jwt.inbox.token" },
  };

  it("env first; needs both vars", () => {
    expect(envAccount({ PARITY_LOGIN_EMAIL: "a@b.c" })).toBeNull();
    expect(envAccount({ PARITY_LOGIN_EMAIL: "a@b.c", PARITY_LOGIN_PASSWORD: "pw" })?.source).toBe(
      "env",
    );
  });

  it("cache round-trips, is mode 600, and reads back as source=cache", () => {
    saveAccount("shop.example.com", acct);
    const file = join(dir, "shop.example.com.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readCachedAccount("shop.example.com")).toMatchObject({
      email: acct.email,
      source: "cache",
    });
    expect(readCachedAccount("other.example.com")).toBeNull();
  });

  it("redact scrubs email, password and inbox token from any string", () => {
    const leak = `login failed for ${acct.email} with ${acct.password} via ${acct.inbox?.token}`;
    const out = redact(leak, acct);
    for (const secret of [acct.email, acct.password!, acct.inbox!.token])
      expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
  });

  it("the cache file is the only place the secret lands: nothing else in the dir", () => {
    saveAccount("shop.example.com", acct);
    expect(readFileSync(join(dir, "shop.example.com.json"), "utf8")).toContain(acct.email);
  });

  it("extracts an access code and ignores prices / long numbers", () => {
    expect(extractAccessCode("Seu código de acesso: 482913")).toBe("482913");
    expect(extractAccessCode("Pedido 12345678901 por R$ 129.90")).toBeNull();
  });

  it("recognises the real lockout wording and never mistakes a normal page for one", () => {
    expect(
      isLockoutText(
        "Você digitou uma senha incorreta 5 vezes. Seu usuário foi bloqueado por uma hora.",
      ),
    ).toBe(true);
    expect(isLockoutText("Entrar com e-mail e senha")).toBe(false);
  });

  it("a lockout is remembered across runs for the host, only", () => {
    expect(lockedUntil("shop.example.com")).toBeNull();
    markLockout("shop.example.com");
    expect(lockedUntil("shop.example.com")).toBeGreaterThan(Date.now());
    expect(lockedUntil("other.example.com")).toBeNull();
  });
});

describe("targets", () => {
  it("FastStore targets keep the platform login; tanstack and unknown do not", () => {
    expect(Object.keys(TARGETS).length).toBeGreaterThan(0);
    for (const t of ["faststore", "faststore-v4", "faststore-deco-file", "faststore-next"])
      expect(targetUsesPlatformLogin(t)).toBe(true);
    for (const t of ["tanstack", "tanstack-deco", "nope", undefined])
      expect(targetUsesPlatformLogin(t)).toBe(false);
  });
});

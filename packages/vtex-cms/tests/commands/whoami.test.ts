import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveTarget } from "../../src/client.ts";
import { whoamiCommand } from "../../src/commands/login.ts";

const NOW = 1_700_000_000_000;
const jwt = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

function home(
  opts: { session?: Record<string, unknown>; saved?: { account: string; store: string } } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "vtex-cms-whoami-"));
  if (opts.session) {
    mkdirSync(join(dir, ".config", "configstore"), { recursive: true });
    writeFileSync(join(dir, ".config", "configstore", "vtex.json"), JSON.stringify(opts.session));
  }
  if (opts.saved) saveTarget(opts.saved, dir);
  return dir;
}

const live = { account: "acme", login: "dev@example.com", token: jwt({ exp: NOW / 1000 + 3600 }) };
const env = (o: Record<string, string> = {}) => ({ PATH: "", ...o }) as NodeJS.ProcessEnv;

function run(e: NodeJS.ProcessEnv, h: string) {
  const code = whoamiCommand({ json: true }, e, h, NOW);
  return { code, out: JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0])) };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("whoami", () => {
  it("pronto depois de um login — e diz que o alvo veio do arquivo salvo", () => {
    const h = home({ session: live, saved: { account: "acme", store: "store1" } });
    const { code, out } = run(env(), h);
    expect(code).toBe(0);
    expect(out).toMatchObject({
      ready: true,
      account: "acme",
      store: "store1",
      session: "ok",
      login: "dev@example.com",
    });
    expect(out.storeFrom).toContain(join(".config", "vtex-cms", "config.json"));
  });

  it("env ganha e aparece como a origem, incluindo o nome antigo", () => {
    const h = home({ session: live, saved: { account: "acme", store: "store1" } });
    const { out } = run(env({ VTEX_CMS_ACCOUNT: "acme", PARITY_CMS_STORE: "legacy" }), h);
    expect(out).toMatchObject({ store: "legacy", accountFrom: "VTEX_CMS_ACCOUNT" });
    expect(out.storeFrom).toContain("deprecated");
  });

  it("sessao expirada e exit 1 com o comando que o humano tem que rodar", () => {
    const dead = { ...live, token: jwt({ exp: NOW / 1000 - 60 }) };
    const { code, out } = run(
      env(),
      home({ session: dead, saved: { account: "acme", store: "store1" } }),
    );
    expect(code).toBe(1);
    expect(out.session).toBe("expired");
    expect(out.advice).toContain("vtex-cms login acme");
  });

  it("sem conta nenhuma nao finge estar pronto", () => {
    const { code, out } = run(env(), home());
    expect(code).toBe(1);
    expect(out).toMatchObject({ ready: false, account: null, store: null });
    expect(out.advice).toContain("vtex-cms login");
  });

  it("conta sem store e exit 1 — todo comando recusaria", () => {
    const { code, out } = run(env({ VTEX_CMS_ACCOUNT: "acme", VTEX_CMS_TOKEN: "t" }), home());
    expect(code).toBe(1);
    expect(out.advice).toContain("VTEX_CMS_STORE");
  });
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Config,
  type ManageCaller,
  type ManageRequest,
  savedTargetFile,
} from "../src/client.ts";
import { loginCommand } from "../src/commands/login.ts";

/** A home where `vtex login` already wrote its session — what the injected login leaves behind. */
function loggedInHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "vtex-cms-login-"));
  mkdirSync(join(dir, ".config", "configstore"), { recursive: true });
  writeFileSync(join(dir, ".config", "configstore", "vtex.json"), JSON.stringify({ token: "tok" }));
  return dir;
}

function entriesIn(storeIds: string[]) {
  const calls: { cfg: Config; req: ManageRequest }[] = [];
  const call: ManageCaller = async <T>(cfg: Config, req: ManageRequest) => {
    calls.push({ cfg, req });
    return {
      entries: storeIds.map((storeId, i) => ({
        id: `e${i}`,
        name: "x",
        contentTypeId: "home",
        storeId,
      })),
    } as T;
  };
  return { calls, call };
}

const TOKEN = `h.${Buffer.from(JSON.stringify({ sub: "dev@example.com", exp: 9_999_999_999 })).toString("base64url")}.s`;
const ok = async () => ({ token: TOKEN, refreshToken: "rt-1", login: "dev@example.com" });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** An account whose stores endpoint answers; entries are never needed then. */
function storesAre(stores: { id: string; name?: string }[]) {
  const calls: CmsCall[] = [];
  const call: ManageCaller = async <T>(cfg: Config, req: ManageRequest) => {
    calls.push({ cfg, req });
    if (req.path.includes("/stores?")) return stores as T;
    throw new Error(`unexpected ${req.path}`);
  };
  return { calls, call };
}
type CmsCall = { cfg: Config; req: ManageRequest };

describe("loginCommand", () => {
  it("pergunta os stores direto — acha o store mesmo sem nenhuma entry ainda", async () => {
    const home = loggedInHome();
    const { calls, call } = storesAre([{ id: "store1", name: "Store" }]);
    expect(await loginCommand({ account: "acme" }, { login: ok, call, home })).toBe(0);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(savedTargetFile(home), "utf8")).store).toBe("store1");
  });

  it("varios stores: lista id e nome e nao escolhe", async () => {
    const home = loggedInHome();
    const { call } = storesAre([
      { id: "a", name: "Brasil" },
      { id: "b", name: "Chile" },
    ]);
    expect(await loginCommand({ account: "acme" }, { login: ok, call, home })).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toMatch(
      /"a" \(Brasil\), "b" \(Chile\)/,
    );
    expect(existsSync(savedTargetFile(home))).toBe(false);
  });

  it("sem o endpoint de stores, cai para inferir pelas entries — e salva", async () => {
    const home = loggedInHome();
    const { calls, call } = entriesIn(["store1", "store1"]);
    expect(await loginCommand({ account: "acme" }, { login: ok, call, home })).toBe(0);
    expect(calls.map((c) => c.req.path.split("?")[0]?.split("/").pop())).toEqual([
      "stores",
      "entries",
    ]);
    // The discovery call uses the token the login just returned, not whatever is on disk.
    expect(calls[0]!.cfg.token).toBe(TOKEN);
    expect(JSON.parse(readFileSync(savedTargetFile(home), "utf8"))).toEqual({
      account: "acme",
      store: "store1",
    });
  });

  it("zero entries nao e 'sem store' — recusa em vez de salvar um alvo vazio", async () => {
    const home = loggedInHome();
    const { call } = entriesIn([]);
    expect(await loginCommand({ account: "acme" }, { login: ok, call, home })).toBe(1);
    expect(existsSync(savedTargetFile(home))).toBe(false);
  });

  it("varios stores e uma escolha do humano — lista os dois e nao salva", async () => {
    const home = loggedInHome();
    const { call } = entriesIn(["a", "b"]);
    expect(await loginCommand({ account: "acme" }, { login: ok, call, home })).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toMatch(/"a", "b"/);
    expect(existsSync(savedTargetFile(home))).toBe(false);
  });

  it("--store dispensa a descoberta", async () => {
    const home = loggedInHome();
    const { calls, call } = entriesIn(["other"]);
    expect(await loginCommand({ account: "acme", store: "mine" }, { login: ok, call, home })).toBe(
      0,
    );
    expect(calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(savedTargetFile(home), "utf8")).store).toBe("mine");
  });

  it("login que falha nao le nem salva nada", async () => {
    const home = loggedInHome();
    const { calls, call } = entriesIn(["store1"]);
    expect(
      await loginCommand(
        { account: "acme" },
        {
          login: async () => {
            throw new Error("browser closed");
          },
          call,
          home,
        },
      ),
    ).toBe(1);
    expect(calls).toHaveLength(0);
    expect(existsSync(savedTargetFile(home))).toBe(false);
  });
});

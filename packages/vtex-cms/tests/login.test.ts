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

const ok = () => 0;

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
    expect(calls[0]!.cfg.token).toBe("tok");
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

  it("vtex login falhando para tudo — nada e lido nem salvo", async () => {
    const home = loggedInHome();
    const { calls, call } = entriesIn(["store1"]);
    expect(await loginCommand({ account: "acme" }, { login: () => 1, call, home })).toBe(1);
    expect(calls).toHaveLength(0);
    expect(existsSync(savedTargetFile(home))).toBe(false);
  });
});

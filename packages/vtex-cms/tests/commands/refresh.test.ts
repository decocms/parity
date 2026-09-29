import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, type ManageCaller, saveTarget } from "../../src/client.ts";
import { lsCommand } from "../../src/commands/entries.ts";
import { saveSession } from "../../src/session.ts";

const jwt = (exp: number) =>
  `h.${Buffer.from(JSON.stringify({ exp, sub: "dev@example.com" })).toString("base64url")}.s`;
const FRESH = jwt(9_999_999_999);

let home: string | undefined;
beforeEach(() => {
  home = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), "vtex-cms-refresh-"));
  saveTarget({ account: "acme", store: "store1" });
  saveSession("acme", { token: jwt(1), refreshToken: "rt-1", login: "dev@example.com" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.env.HOME = home;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function recorder() {
  const tokens: string[] = [];
  const call: ManageCaller = async <T>(cfg: Config) => {
    tokens.push(cfg.token);
    return { entries: [] } as T;
  };
  return { tokens, call };
}

describe("sessao expirada com refresh token", () => {
  it("renova antes do primeiro request — nenhum humano, nenhum 401", async () => {
    const refresh = vi.fn(async () => {
      const headers = new Headers();
      headers.append("set-cookie", `VtexIdclientAutCookie=${FRESH}; Path=/`);
      headers.append("set-cookie", "vid_rt=rt-2; Path=/");
      return new Response(JSON.stringify({ status: "Success" }), { headers });
    });
    vi.stubGlobal("fetch", refresh);
    const { tokens, call } = recorder();
    expect(await lsCommand({}, call)).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(tokens).toEqual([FRESH]);
  });

  it("refresh recusado: para antes de chamar a API e manda logar", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "Expired" }))),
    );
    const { tokens, call } = recorder();
    expect(await lsCommand({}, call)).toBe(1);
    expect(tokens).toHaveLength(0);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain("vtex-cms login acme");
  });
});

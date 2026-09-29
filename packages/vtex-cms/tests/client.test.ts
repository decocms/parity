import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Config,
  type ManageCaller,
  type ManageRequest,
  commitEntry,
  getLastVersion,
  getSchemaMeta,
  listEntries,
  listSchemaVersions,
  loadConfig,
  publishSchema,
  resolveTarget,
  saveTarget,
  undoEntry,
} from "../src/client.ts";

const cfg: Config = { account: "acme", store: "store1", token: "tok" };

function recorder(result: unknown = {}) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    return result as T;
  };
  return { calls, call };
}

const commit = {
  branchId: "4e3779e5-4065-423d-939f-aaa8675e83cb",
  contentTypeId: "home",
  entryId: "e1",
  entryName: "Home",
  baseHash: "hash1",
  data: { sections: {} },
  message: "m",
  author: "a@b.c",
};

describe("loadConfig", () => {
  it("devolve null quando falta account, store ou token", () => {
    const home = "/nonexistent-home";
    expect(loadConfig({} as NodeJS.ProcessEnv, home)).toBeNull();
    expect(loadConfig({ VTEX_CMS_ACCOUNT: "a" } as NodeJS.ProcessEnv, home)).toBeNull();
    expect(
      loadConfig({ VTEX_CMS_ACCOUNT: "a", VTEX_CMS_STORE: "s" } as NodeJS.ProcessEnv, home),
    ).toBeNull();
  });

  it("aceita token por env sem depender da sessao do vtex", () => {
    const env = {
      VTEX_CMS_ACCOUNT: "a",
      VTEX_CMS_STORE: "s",
      VTEX_CMS_TOKEN: "t",
    } as NodeJS.ProcessEnv;
    expect(loadConfig(env, "/nonexistent-home")).toEqual({ account: "a", store: "s", token: "t" });
  });
});

describe("resolveTarget", () => {
  function homeWith(saved?: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "vtex-cms-home-"));
    if (saved) saveTarget(saved as { account: string; store: string }, dir);
    return dir;
  }
  const env = (o: Record<string, string>) => o as NodeJS.ProcessEnv;

  it("VTEX_CMS_* ganha de PARITY_CMS_*, que ganha do que o login salvou", () => {
    const home = homeWith({ account: "saved", store: "sv" });
    expect(
      resolveTarget(
        env({
          VTEX_CMS_ACCOUNT: "v",
          VTEX_CMS_STORE: "vs",
          PARITY_CMS_ACCOUNT: "p",
          PARITY_CMS_STORE: "ps",
        }),
        home,
      ),
    ).toEqual({ account: "v", store: "vs" });
    expect(resolveTarget(env({ PARITY_CMS_ACCOUNT: "p", PARITY_CMS_STORE: "ps" }), home)).toEqual({
      account: "p",
      store: "ps",
    });
    expect(resolveTarget(env({}), home)).toEqual({ account: "saved", store: "sv" });
  });

  it("so empresta o store salvo quando ele e da mesma conta — store errado responde 200 []", () => {
    const home = homeWith({ account: "saved", store: "sv" });
    expect(resolveTarget(env({ VTEX_CMS_ACCOUNT: "saved" }), home)).toEqual({
      account: "saved",
      store: "sv",
    });
    expect(resolveTarget(env({ VTEX_CMS_ACCOUNT: "other" }), home)).toEqual({
      account: "other",
      store: undefined,
    });
  });

  it("sem env e sem login salvo, nao inventa alvo", () => {
    expect(resolveTarget(env({}), homeWith())).toEqual({ account: undefined, store: undefined });
  });
});

describe("listEntries", () => {
  /** An account with `total` entries, served `pageSize` at a time the way the API pages them. */
  function account(total: number) {
    const calls: ManageRequest[] = [];
    const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
      calls.push(req);
      const q = new URL(req.path, "https://x").searchParams;
      const page = Number(q.get("page"));
      const size = Number(q.get("pageSize"));
      const ids = Array.from({ length: total }, (_, i) => `e${i}`).slice(
        (page - 1) * size,
        page * size,
      );
      return {
        entries: ids.map((id) => ({ id, name: id, contentTypeId: "home", storeId: "s" })),
      } as T;
    };
    return { calls, call };
  }

  it("le todas as paginas — passava de 100 entries e o resto sumia sem aviso", async () => {
    const { calls, call } = account(250);
    const entries = await listEntries(cfg, {}, call);
    expect(entries).toHaveLength(250);
    expect(entries.at(-1)?.id).toBe("e249");
    expect(calls).toHaveLength(3);
  });

  it("para na primeira pagina curta, sem pedir uma pagina vazia a mais", async () => {
    const { calls, call } = account(40);
    expect(await listEntries(cfg, {}, call)).toHaveLength(40);
    expect(calls).toHaveLength(1);
  });

  it("recusa em vez de truncar quando o servidor ignora `page` e responde sempre cheio", async () => {
    let calls = 0;
    const full: ManageCaller = async <T>() => {
      calls += 1;
      return { entries: Array.from({ length: 100 }, (_, i) => ({ id: `e${i}` })) } as T;
    };
    await expect(listEntries(cfg, {}, full)).rejects.toThrow(/truncated/);
    expect(calls).toBe(100);
  });
});

describe("commitEntry", () => {
  it("nao manda commitType — mandar da 500 no insert da tabela commits", async () => {
    const { calls, call } = recorder({ id: "c1" });
    await commitEntry(cfg, commit, call);
    expect(calls[0]?.body).not.toHaveProperty("commitType");
  });

  it("manda search_keywords em snake_case, como a API espera", async () => {
    const { calls, call } = recorder({ id: "c1" });
    await commitEntry(cfg, { ...commit, searchKeywords: ["/x"] }, call);
    expect(calls[0]?.body).toMatchObject({ search_keywords: ["/x"] });
    expect(calls[0]?.body).not.toHaveProperty("searchKeywords");
  });

  it("recusa commit sem baseHash antes de tocar a rede", async () => {
    const { calls, call } = recorder();
    await expect(commitEntry(cfg, { ...commit, baseHash: "" }, call)).rejects.toThrow(/baseHash/);
    expect(calls).toHaveLength(0);
  });

  it("aceita baseHash null, que e a primeira versao de uma entry recem duplicada", async () => {
    const { calls, call } = recorder({ id: "c1" });
    await commitEntry(cfg, { ...commit, baseHash: null }, call);
    expect(calls[0]?.body).toMatchObject({ baseHash: null });
  });

  it("posta em branches/<id>/commits", async () => {
    const { calls, call } = recorder({ id: "c1" });
    await commitEntry(cfg, commit, call);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.path).toBe(
      `api/content-platform/manage/acme/store1/branches/${commit.branchId}/commits`,
    );
  });
});

describe("undoEntry", () => {
  it("usa DELETE no /undo da branch", async () => {
    const { calls, call } = recorder();
    await undoEntry(cfg, { branchId: "b1", entryId: "e1" }, call);
    expect(calls[0]).toMatchObject({
      method: "DELETE",
      path: "api/content-platform/manage/acme/store1/branches/b1/entries/e1/undo",
    });
  });
});

describe("getSchemaMeta", () => {
  it("le a raiz do registry, sem /content-types — e onde o $id mora", async () => {
    const { calls, call } = recorder({ $id: "acme.store1@1.7.0" });
    const meta = await getSchemaMeta(cfg, call);
    expect(calls[0]?.path).toBe("api/content-platform/schemas/acme.store1");
    expect(meta.$id).toBe("acme.store1@1.7.0");
  });
});

/** Records calls against the registry's own `<T>(cfg, path, init)` signature — a different host than `callManage`. */
function registryRecorder(result: unknown = {}) {
  const calls: { path: string; init?: { method?: string; body?: unknown } }[] = [];
  const call = async <T>(
    _c: Config,
    path: string,
    init?: { method?: "GET" | "PUT"; body?: unknown },
  ) => {
    calls.push({ path, init });
    return result as T;
  };
  return { calls, call };
}

describe("listSchemaVersions", () => {
  it("pede {account}.{store}/versions", async () => {
    const { calls, call } = registryRecorder([{ version: "1.2.0" }]);
    const versions = await listSchemaVersions(cfg, call);
    expect(calls[0]?.path).toBe("acme.store1/versions");
    expect(versions).toEqual([{ version: "1.2.0" }]);
  });

  it("trata 404 como lista vazia — schema sem versao publicada ainda, nao erro", async () => {
    const call = async () => {
      throw new Error("GET x: HTTP 404 not found");
    };
    expect(await listSchemaVersions(cfg, call)).toEqual([]);
  });

  it("propaga qualquer outro erro", async () => {
    const call = async () => {
      throw new Error("GET x: HTTP 401 unauthorized");
    };
    await expect(listSchemaVersions(cfg, call)).rejects.toThrow(/401/);
  });
});

describe("publishSchema", () => {
  it("recusa um $id sem versao explicita, antes de tocar a rede", async () => {
    const { calls, call } = registryRecorder();
    await expect(publishSchema(cfg, { $id: "acme.store1" }, call)).rejects.toThrow(
      /explicit version/,
    );
    expect(calls).toHaveLength(0);
  });

  it("da PUT no $id versionado, com o schema inteiro no corpo", async () => {
    const { calls, call } = registryRecorder();
    const schema = { $id: "acme.store1@1.1.0", properties: {} };
    await publishSchema(cfg, schema, call);
    expect(calls[0]).toEqual({ path: "acme.store1@1.1.0", init: { method: "PUT", body: schema } });
  });
});

describe("getLastVersion", () => {
  /** A branch only carries entries somebody changed on it — the first edit always hits this. */
  function branchWithout(entryOnMain: Record<string, unknown>) {
    const paths: string[] = [];
    const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
      paths.push(req.path);
      if (req.path.includes("branchId=main")) return entryOnMain as T;
      throw new Error('HTTP 404 {"error":{"code":"ENTRY_VERSIONS_NOT_FOUND"}}');
    };
    return { paths, call };
  }

  it("cai para main quando a branch nao tem override, marcando de onde veio", async () => {
    const { paths, call } = branchWithout({ branchId: "main", baseHash: "h", data: {} });
    const v = await getLastVersion(
      cfg,
      { contentType: "home", entryId: "e1", branchId: "b1" },
      call,
    );
    expect(v.inheritedFromMain).toBe(true);
    expect(v.branchId).toBe("b1");
    expect(paths).toHaveLength(2);
  });

  it("nao mascara um 404 real em main — la nao ha de onde herdar", async () => {
    const call: ManageCaller = async () => {
      throw new Error('HTTP 404 {"error":{"code":"ENTRY_VERSIONS_NOT_FOUND"}}');
    };
    await expect(
      getLastVersion(cfg, { contentType: "home", entryId: "e1", branchId: "main" }, call),
    ).rejects.toThrow(/ENTRY_VERSIONS_NOT_FOUND/);
  });
});

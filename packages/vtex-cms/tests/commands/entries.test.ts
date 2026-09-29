import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Config, ManageCaller, ManageRequest } from "../../src/client.ts";
import { diffCommand, lsCommand, pullCommand } from "../../src/commands/entries.ts";
import { stderr, stdout, useTarget } from "./env.ts";

useTarget();

const BRANCH = "4e3779e5-4065-423d-939f-aaa8675e83cb";
const hero = { values: { "1": { id: 1, $position: 0, $componentKey: "HeroSwiper" } } };
const version = {
  entryId: "e1",
  contentType: "home",
  branchId: BRANCH,
  commitId: "c0",
  baseHash: "hash1",
  entryName: "Home",
  identifierKeys: null,
  searchKeywords: null,
  data: { sections: hero },
};

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "vtex-cms-entries-"));
}

/** Answers branches, entries and last-version; `missingOnBranch` answers the 404 a fresh branch gives. */
function server(
  opts: { remote?: Record<string, unknown>; missingOnBranch?: boolean; storeId?: string } = {},
) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.endsWith("/branches")) return [{ id: BRANCH, name: "migration" }] as T;
    if (req.path.includes("/entries?")) {
      return {
        entries: [
          {
            id: "e1",
            name: "Home",
            contentTypeId: "home",
            storeId: opts.storeId ?? "store1",
            search_keywords: ["home", "/"],
            updatedAt: "2026-09-10T00:00:00Z",
            branches: [
              { branchId: BRANCH, branchName: "migration" },
              { branchId: "main", branchName: "main" },
            ],
          },
          {
            id: "e2",
            name: "FAQ",
            contentTypeId: "landingPage",
            storeId: opts.storeId ?? "store1",
            search_keywords: ["/faq"],
            updatedAt: "2026-08-01T00:00:00Z",
            branches: [{ branchId: "main", branchName: "main" }],
          },
        ],
      } as T;
    }
    // The shape a past version really has: no baseHash, no searchKeywords, no identifierKeys.
    if (req.path.includes("/versions/v1"))
      return { entryId: "e1", branchId: "main", data: { old: true } } as T;
    if (req.path.includes("last-version")) {
      if (opts.missingOnBranch && !req.path.endsWith("branchId=main")) {
        throw new Error("GET …: HTTP 404 ENTRY_VERSIONS_NOT_FOUND");
      }
      return { ...version, ...opts.remote } as T;
    }
    throw new Error(`unexpected ${req.path}`);
  };
  return { calls, call };
}

describe("ls", () => {
  it("filtra nome, data e branch do nosso lado — a API ignora esses parametros", async () => {
    const { call } = server();
    expect(await lsCommand({ name: "FA", json: true }, call)).toBe(0);
    expect(JSON.parse(stdout()).map((e: { id: string }) => e.id)).toEqual(["e2"]);
  });

  it("--since usa o updatedAt e --branch os branches da entry", async () => {
    const { call } = server();
    expect(await lsCommand({ since: "2026-09-01", branch: BRANCH, json: true }, call)).toBe(0);
    expect(JSON.parse(stdout()).map((e: { id: string }) => e.id)).toEqual(["e1"]);
  });

  it("--since fora do formato falha antes de listar", async () => {
    const { calls, call } = server();
    expect(await lsCommand({ since: "ontem" }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("so o store configurado por padrao, e avisa quando os outros tem entries", async () => {
    const { call } = server({ storeId: "other" });
    expect(await lsCommand({}, call)).toBe(0);
    expect(stdout()).not.toMatch(/e1\s+home/);
    expect(stdout()).toContain("--all-stores");
    expect(await lsCommand({ allStores: true }, call)).toBe(0);
    expect(stdout()).toMatch(/e1\s+home/);
  });

  it("lista entries com o slug tirado dos search_keywords", async () => {
    expect(await lsCommand({}, server().call)).toBe(0);
    expect(stdout()).toMatch(/e1\s+home\s+\/\s+Home/);
    expect(stdout()).toMatch(/e2\s+landingPage\s+\/faq\s+FAQ/);
  });

  it("--branches lista ids, que e o que toda escrita pede", async () => {
    expect(await lsCommand({ branches: true, json: true }, server().call)).toBe(0);
    expect(JSON.parse(stdout())).toEqual([{ id: BRANCH, name: "migration" }]);
  });

  it("sem alvo configurado nao faz request nenhum", async () => {
    delete process.env.VTEX_CMS_ACCOUNT;
    delete process.env.VTEX_CMS_STORE;
    const { calls, call } = server();
    // HOME pointed at an empty dir so a real saved login cannot fill the target in.
    const home = process.env.HOME;
    process.env.HOME = tmp();
    try {
      expect(await lsCommand({}, call)).toBe(1);
    } finally {
      process.env.HOME = home;
    }
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("vtex-cms login");
  });
});

describe("pull", () => {
  it("grava o arquivo com tudo que o push precisa, sem flags", async () => {
    const out = join(tmp(), "home.json");
    expect(
      await pullCommand({ contentType: "home", entry: "e1", branch: BRANCH, out }, server().call),
    ).toBe(0);
    const file = JSON.parse(readFileSync(out, "utf8"));
    expect(file).toMatchObject({
      entryId: "e1",
      contentType: "home",
      branchId: BRANCH,
      baseHash: "hash1",
    });
  });

  it("entry nunca editada no branch vem de main, e diz isso", async () => {
    const out = join(tmp(), "home.json");
    const { call } = server({ missingOnBranch: true });
    expect(await pullCommand({ contentType: "home", entry: "e1", branch: BRANCH, out }, call)).toBe(
      0,
    );
    expect(JSON.parse(readFileSync(out, "utf8")).branchId).toBe(BRANCH);
    expect(stdout()).toContain("content read from main");
  });

  it("--version-id grava o head com o data da versao antiga — pronto pro diff/push", async () => {
    const out = join(tmp(), "old.json");
    const { calls, call } = server();
    expect(
      await pullCommand(
        { contentType: "home", entry: "e1", branch: BRANCH, version: "v1", out },
        call,
      ),
    ).toBe(0);
    expect(calls.some((c) => /\/home\/entries\/e1\/versions\/v1$/.test(c.path))).toBe(true);
    const file = JSON.parse(readFileSync(out, "utf8"));
    // Live, a past version carries no baseHash/searchKeywords: the head's are kept, only data changes.
    expect(file).toMatchObject({ baseHash: "hash1", branchId: BRANCH, fromVersion: "v1" });
    expect(file.data).toEqual({ old: true });
    expect(stdout()).toContain("push --file");
  });

  it("recusa nome de branch — nome nao endereca branch nesta API", async () => {
    const { calls, call } = server();
    expect(await pullCommand({ contentType: "home", entry: "e1", branch: "migration" }, call)).toBe(
      1,
    );
    expect(calls).toHaveLength(0);
    expect(stderr()).toContain("not a branch id");
  });
});

describe("diff", () => {
  function pulledFile(
    data: Record<string, unknown> = { sections: hero },
    baseHash = "hash1",
  ): string {
    const file = join(tmp(), "entry.json");
    writeFileSync(file, JSON.stringify({ ...version, data, baseHash }));
    return file;
  }

  it("exit 0 quando local e remoto batem", async () => {
    expect(await diffCommand({ file: pulledFile() }, server().call)).toBe(0);
    expect(stdout()).toContain("no changes");
  });

  it("exit 1 quando difere, mostrando o que o push escreveria", async () => {
    const edited = {
      sections: { values: { "1": { ...hero.values["1"], $componentKey: "BannerText" } } },
    };
    expect(await diffCommand({ file: pulledFile(edited), json: true }, server().call)).toBe(1);
    const result = JSON.parse(stdout());
    expect(result.changed).toBe(true);
    expect(result.stale).toBe(false);
  });

  it("acusa stale quando o remoto andou desde o pull", async () => {
    const edited = { sections: {} };
    const { call } = server({ remote: { baseHash: "hash2" } });
    expect(await diffCommand({ file: pulledFile(edited), json: true }, call)).toBe(1);
    expect(JSON.parse(stdout()).stale).toBe(true);
  });

  it("arquivo que nao existe falha antes de qualquer request", async () => {
    const { calls, call } = server();
    expect(await diffCommand({ file: join(tmp(), "nope.json") }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

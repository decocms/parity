import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Config, ManageCaller, ManageRequest } from "../../src/client.ts";
import { exportCommand } from "../../src/commands/export.ts";
import { stderr, useTarget } from "./env.ts";

useTarget();

type Listed = { id: string; contentTypeId: string; storeId: string };

function server(entries: Listed[], opts: { failing?: string } = {}) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.includes("/entries?")) {
      return { entries: entries.map((e) => ({ ...e, name: e.id })) } as T;
    }
    const id = /entries\/([^/]+)\/last-version/.exec(req.path)?.[1];
    if (id === opts.failing) throw new Error("HTTP 500");
    return {
      entryId: id,
      contentType: "home",
      branchId: "main",
      baseHash: `h-${id}`,
      data: {},
    } as T;
  };
  return { calls, call };
}

const out = () => join(mkdtempSync(join(tmpdir(), "vtex-cms-export-")), "snap");

describe("export", () => {
  it("um arquivo por entry, no formato do pull, mais o index", async () => {
    const dir = out();
    const { call } = server([
      { id: "e2", contentTypeId: "landingPage", storeId: "store1" },
      { id: "e1", contentTypeId: "home", storeId: "store1" },
    ]);
    expect(await exportCommand({ branch: "main", out: dir }, call)).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["home-e1.json", "index.json", "landingPage-e2.json"]);
    expect(JSON.parse(readFileSync(join(dir, "home-e1.json"), "utf8")).baseHash).toBe("h-e1");
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    expect(index.entries.map((e: { entryId: string }) => e.entryId)).toEqual(["e1", "e2"]);
  });

  it("so exporta o store configurado — a listagem e da conta inteira", async () => {
    const dir = out();
    const { calls, call } = server([
      { id: "e1", contentTypeId: "home", storeId: "store1" },
      { id: "x1", contentTypeId: "home", storeId: "other" },
    ]);
    expect(await exportCommand({ branch: "main", out: dir }, call)).toBe(0);
    expect(calls.filter((c) => c.path.includes("last-version"))).toHaveLength(1);
    expect(existsSync(join(dir, "home-x1.json"))).toBe(false);
  });

  it("zero entries no store nao e um export vazio com sucesso — aponta o store errado", async () => {
    const dir = out();
    const { call } = server([{ id: "x1", contentTypeId: "home", storeId: "other" }]);
    expect(await exportCommand({ branch: "main", out: dir }, call)).toBe(1);
    expect(stderr()).toContain('"other"');
    expect(existsSync(dir)).toBe(false);
  });

  it("uma entry que falha nao derruba as outras, mas o exit diz que falhou", async () => {
    const dir = out();
    const { call } = server(
      [
        { id: "e1", contentTypeId: "home", storeId: "store1" },
        { id: "e2", contentTypeId: "home", storeId: "store1" },
      ],
      { failing: "e2" },
    );
    expect(await exportCommand({ branch: "main", out: dir }, call)).toBe(1);
    expect(existsSync(join(dir, "home-e1.json"))).toBe(true);
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    expect(index.entries.find((e: { entryId: string }) => e.entryId === "e2").error).toContain(
      "500",
    );
  });

  it("recusa nome de branch antes de listar qualquer coisa", async () => {
    const { calls, call } = server([{ id: "e1", contentTypeId: "home", storeId: "store1" }]);
    expect(await exportCommand({ branch: "migration", out: out() }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

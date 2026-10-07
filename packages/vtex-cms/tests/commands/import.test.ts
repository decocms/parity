import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Config, DeliveryCaller, ManageCaller, ManageRequest } from "../../src/client.ts";
import { importCommand } from "../../src/commands/import.ts";
import { stdout, useTarget } from "./env.ts";

useTarget();

const B1 = "4e3779e5-4065-423d-939f-aaa8675e83cb";
const section = (key: string) => ({ values: { "1": { id: 1, $position: 0, $componentKey: key } } });
const version = (entryId: string, key: string, baseHash = "h1") => ({
  entryId,
  contentType: "home",
  branchId: B1,
  commitId: "c",
  baseHash,
  entryName: entryId,
  identifierKeys: null,
  searchKeywords: null,
  data: { sections: section(key) },
});

/** Remote state per entry id; records commits. */
function server(remote: Record<string, ReturnType<typeof version>>) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.includes("content-types")) {
      const anyOf = ["Hero", "Banner"].map((k) => ({ $componentKey: k }));
      return { home: { properties: { sections: { items: { anyOf } } } } } as T;
    }
    const id = /entries\/([^/]+)\/last-version/.exec(req.path)?.[1];
    if (id) return remote[id] as T;
    return { id: "commit1" } as T;
  };
  return { calls, call };
}
const noDelivery: DeliveryCaller = async <T>() => ({}) as T;

function dir(files: Record<string, unknown>): string {
  const d = join(mkdtempSync(join(tmpdir(), "vtex-cms-import-")), "snap");
  mkdirSync(d);
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(d, name), JSON.stringify(body));
  return d;
}

const commits = (calls: ManageRequest[]) => calls.filter((c) => c.path.endsWith("/commits"));

describe("import", () => {
  it("so manda o que mudou, e ignora o index.json do export", async () => {
    const d = dir({
      "home-e1.json": version("e1", "Hero"),
      "home-e2.json": version("e2", "Banner"),
      "index.json": { entries: [] },
    });
    const { calls, call } = server({ e1: version("e1", "Hero"), e2: version("e2", "Hero") });
    expect(
      await importCommand({ dir: d, branch: B1, author: "a@b.c", yes: true }, call, noDelivery),
    ).toBe(0);
    expect(commits(calls)).toHaveLength(1);
    expect(stdout()).toMatch(/pushed 1 · unchanged 1 · failed 0 \(of 2\)/);
  });

  it("dry run passa pelas checagens do push e nao commita nada", async () => {
    const d = dir({ "home-e2.json": version("e2", "Banner") });
    const { calls, call } = server({ e2: version("e2", "Hero") });
    expect(await importCommand({ dir: d, branch: B1 }, call, noDelivery)).toBe(0);
    expect(commits(calls)).toHaveLength(0);
    expect(stdout()).toContain("would push 1");
  });

  it("entry que andou desde o export falha (stale), sem derrubar as outras", async () => {
    const d = dir({
      "home-e1.json": version("e1", "Banner"),
      "home-e2.json": version("e2", "Banner"),
    });
    const { calls, call } = server({
      e1: version("e1", "Hero", "moved"),
      e2: version("e2", "Hero"),
    });
    expect(
      await importCommand({ dir: d, branch: B1, author: "a@b.c", yes: true }, call, noDelivery),
    ).toBe(1);
    expect(commits(calls)).toHaveLength(1);
    expect(stdout()).toMatch(/failed 1/);
  });

  it("diretorio sem arquivos de entry nao e import vazio com sucesso", async () => {
    const { calls, call } = server({});
    expect(
      await importCommand({ dir: dir({ "index.json": {} }), branch: B1 }, call, noDelivery),
    ).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("main so com --allow-main", async () => {
    const { calls, call } = server({});
    expect(await importCommand({ dir: dir({}), branch: "main", yes: true }, call, noDelivery)).toBe(
      1,
    );
    expect(calls).toHaveLength(0);
  });
});

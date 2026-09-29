import { describe, expect, it } from "vitest";
import type { Config, ManageCaller, ManageRequest } from "../../src/client.ts";
import { rmCommand, undoCommand } from "../../src/commands/pages.ts";
import { stderr, useTarget } from "./env.ts";

useTarget();

function recorder() {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    return {} as T;
  };
  return { calls, call };
}

describe("rm", () => {
  it("dry run nao manda o DELETE", async () => {
    const { calls, call } = recorder();
    expect(await rmCommand({ entry: "e1" }, call)).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("--yes apaga a entry, uma chamada", async () => {
    const { calls, call } = recorder();
    expect(await rmCommand({ entry: "e1", yes: true }, call)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "DELETE" });
    expect(calls[0]?.path).toContain("e1");
  });
});

describe("rm --branch", () => {
  const B1 = "4e3779e5-4065-423d-939f-aaa8675e83cb";
  type Row = { branchId: string; branchName: string; isDeleteFromMainOnMerge?: boolean };
  const onMain: Row = { branchId: "main", branchName: "main" };

  /** Answers the entry lookup and its versions like the Admin reads them; records the rest. */
  function entry(versions: Row[] | unknown) {
    const calls: ManageRequest[] = [];
    const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
      calls.push(req);
      if (req.path.includes("/entries?"))
        return { entries: [{ id: "e1", contentTypeId: "home" }] } as T;
      if (req.path.endsWith("/versions")) return versions as T;
      return {} as T;
    };
    return { calls, call, marks: () => calls.filter((c) => c.method === "POST") };
  }

  it("marca para apagar no merge em vez de destruir agora", async () => {
    const { marks, call } = entry([onMain]);
    expect(await rmCommand({ entry: "e1", branch: B1, author: "a@b.c", yes: true }, call)).toBe(0);
    expect(marks()).toHaveLength(1);
    expect(marks()[0]).toMatchObject({ body: { author: "a@b.c" } });
    expect(marks()[0]?.path).toMatch(new RegExp(`/branches/${B1}/entries/e1/delete-on-merge$`));
  });

  it("le as versoes antes — o backend aceita qualquer coisa, quem valida e o Admin", async () => {
    const { calls, call } = entry([onMain]);
    await rmCommand({ entry: "e1", branch: B1 }, call);
    expect(calls.some((c) => c.path.endsWith("/home/entries/e1/versions"))).toBe(true);
  });

  it("dry run valida mas nao marca nada", async () => {
    const { marks, call } = entry([onMain]);
    expect(await rmCommand({ entry: "e1", branch: B1 }, call)).toBe(0);
    expect(marks()).toHaveLength(0);
  });

  it("sem versao no main nao ha o que apagar do main", async () => {
    const { marks, call } = entry([{ branchId: B1, branchName: "migration" }]);
    expect(await rmCommand({ entry: "e1", branch: B1, author: "a@b.c", yes: true }, call)).toBe(1);
    expect(marks()).toHaveLength(0);
    expect(stderr()).toContain("no version on main");
  });

  it("ja marcada nao marca de novo", async () => {
    const { marks, call } = entry([
      onMain,
      { branchId: B1, branchName: "migration", isDeleteFromMainOnMerge: true },
    ]);
    expect(await rmCommand({ entry: "e1", branch: B1, author: "a@b.c", yes: true }, call)).toBe(1);
    expect(marks()).toHaveLength(0);
  });

  it("com mudancas pendentes no branch, manda descartar antes", async () => {
    const { marks, call } = entry([onMain, { branchId: B1, branchName: "migration" }]);
    expect(await rmCommand({ entry: "e1", branch: B1, author: "a@b.c", yes: true }, call)).toBe(1);
    expect(marks()).toHaveLength(0);
    expect(stderr()).toContain("unmerged changes");
  });

  it("versoes num formato inesperado recusa em vez de marcar as cegas", async () => {
    const { marks, call } = entry({ versions: [] });
    expect(await rmCommand({ entry: "e1", branch: B1, author: "a@b.c", yes: true }, call)).toBe(1);
    expect(marks()).toHaveLength(0);
  });

  it("recusa main — apagar pelo main nao e revisao", async () => {
    const { calls, call } = entry([onMain]);
    expect(await rmCommand({ entry: "e1", branch: "main", author: "a@b.c", yes: true }, call)).toBe(
      1,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("undo (deprecated)", () => {
  it("avisa que esta deprecado e aponta rm / restore", async () => {
    const { call } = recorder();
    await undoCommand({ entry: "e1", branch: "4e3779e5-4065-423d-939f-aaa8675e83cb" }, call);
    expect(stderr()).toMatch(/deprecated.*rm --entry.*restore/s);
  });
});

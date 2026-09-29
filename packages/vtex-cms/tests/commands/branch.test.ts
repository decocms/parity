import { describe, expect, it } from "vitest";
import type { Config, ManageCaller, ManageRequest } from "../../src/client.ts";
import {
  branchCreateCommand,
  branchLsCommand,
  branchRmCommand,
  branchValidateCommand,
} from "../../src/commands/branch.ts";
import { stderr, stdout, useTarget } from "./env.ts";

useTarget();

const B1 = "4e3779e5-4065-423d-939f-aaa8675e83cb";
const NEW = "11111111-2222-4333-8444-555555555555";

/** A branch list that grows when a POST lands; `echoId` controls whether the POST answers the branch. */
function server(opts: { echoId?: boolean } = {}) {
  const calls: ManageRequest[] = [];
  const branches = [{ id: B1, name: "migration", isDev: false, mergedAt: null }];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.endsWith("/branches") && req.method === "POST") {
      const made = { id: NEW, name: (req.body as { name: string }).name };
      branches.push({ ...made, isDev: false, mergedAt: null });
      return (opts.echoId === false ? {} : made) as T;
    }
    if (req.path.endsWith("/branches")) return [...branches] as T;
    if (req.path.endsWith("/validate")) return { valid: true } as T;
    return {} as T;
  };
  return { calls, call };
}

const writes = (calls: ManageRequest[]) => calls.filter((c) => c.method && c.method !== "GET");

describe("branch ls", () => {
  it("lista id e nome", async () => {
    expect(await branchLsCommand({}, server().call)).toBe(0);
    expect(stdout()).toContain(`${B1}  migration`);
  });
});

describe("branch create", () => {
  it("dry run nao cria", async () => {
    const { calls, call } = server();
    expect(await branchCreateCommand({ name: "novo", author: "a@b.c" }, call)).toBe(0);
    expect(writes(calls)).toHaveLength(0);
  });

  it("manda o mesmo corpo que o Admin — branch de conteudo, isDev false", async () => {
    const { calls, call } = server();
    expect(
      await branchCreateCommand({ name: "novo", author: "a@b.c", yes: true, json: true }, call),
    ).toBe(0);
    expect(writes(calls)[0]).toMatchObject({
      method: "POST",
      body: { name: "novo", author: "a@b.c", isDev: false },
    });
    expect(JSON.parse(stdout()).id).toBe(NEW);
  });

  it("acha o id pela lista quando o POST nao devolve a branch", async () => {
    const { call } = server({ echoId: false });
    expect(
      await branchCreateCommand({ name: "novo", author: "a@b.c", yes: true, json: true }, call),
    ).toBe(0);
    expect(JSON.parse(stdout()).id).toBe(NEW);
  });

  it("recusa nome repetido, dizendo o id que ja existe", async () => {
    const { calls, call } = server();
    expect(await branchCreateCommand({ name: "migration", author: "a@b.c", yes: true }, call)).toBe(
      1,
    );
    expect(writes(calls)).toHaveLength(0);
    expect(stderr()).toContain(B1);
  });

  it("descricao acima de 120 — o limite do Admin, que a API nao confere", async () => {
    const { calls, call } = server();
    expect(
      await branchCreateCommand(
        { name: "x", description: "a".repeat(121), yes: true, author: "a@b.c" },
        call,
      ),
    ).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("recusa 'main'", async () => {
    const { calls, call } = server();
    expect(await branchCreateCommand({ name: "main", yes: true, author: "a@b.c" }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("branch rm", () => {
  it("nunca main, e sem --allow-main para escapar", async () => {
    const { calls, call } = server();
    expect(await branchRmCommand({ branch: "main", yes: true, author: "a@b.c" }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("dry run nao apaga e sugere exportar antes", async () => {
    const { calls, call } = server();
    expect(await branchRmCommand({ branch: B1 }, call)).toBe(0);
    expect(writes(calls)).toHaveLength(0);
    expect(stdout()).toContain(`export --branch ${B1}`);
  });

  it("--yes manda DELETE com o author no corpo, como o Admin", async () => {
    const { calls, call } = server();
    expect(await branchRmCommand({ branch: B1, yes: true, author: "a@b.c" }, call)).toBe(0);
    expect(writes(calls)[0]).toMatchObject({ method: "DELETE", body: { author: "a@b.c" } });
    expect(writes(calls)[0]?.path).toMatch(new RegExp(`/branches/${B1}$`));
  });

  it("branch que nao existe falha sem DELETE", async () => {
    const { calls, call } = server();
    expect(await branchRmCommand({ branch: NEW, yes: true, author: "a@b.c" }, call)).toBe(1);
    expect(writes(calls)).toHaveLength(0);
  });
});

describe("branch validate", () => {
  it("imprime a resposta como veio — o formato nao esta fixado aqui", async () => {
    const { calls, call } = server();
    expect(await branchValidateCommand({ branch: B1 }, call)).toBe(0);
    expect(calls[0]?.path).toMatch(/\/branches\/[^/]+\/validate$/);
    expect(JSON.parse(stdout())).toEqual({ valid: true });
  });
});

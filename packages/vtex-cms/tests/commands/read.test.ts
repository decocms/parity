import { describe, expect, it } from "vitest";
import type { Config, ManageCaller, ManageRequest, RegistryCaller } from "../../src/client.ts";
import {
  localesCommand,
  logCommand,
  schemaLsCommand,
  statusCommand,
  storesCommand,
} from "../../src/commands/read.ts";
import { stderr, stdout, useTarget } from "./env.ts";

useTarget();

const B1 = "4e3779e5-4065-423d-939f-aaa8675e83cb";

/** Routes by path suffix; anything unrouted is a test bug, so it throws. */
function server(routes: Record<string, unknown>) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    const path = req.path.split("?")[0]!;
    const hit = Object.keys(routes).find((k) => path.endsWith(k));
    if (!hit) throw new Error(`unrouted ${req.path}`);
    return routes[hit] as T;
  };
  return { calls, call };
}

describe("stores", () => {
  it("marca o store em uso", async () => {
    const { call } = server({ "/stores": [{ id: "store1", name: "Brasil" }, { id: "other" }] });
    expect(await storesCommand({}, call)).toBe(0);
    expect(stdout()).toMatch(/● store1\s+Brasil/);
    expect(stdout()).toMatch(/\s{2}other/);
  });
});

describe("status", () => {
  const e = (id: string, tag: string) => ({
    id,
    name: id,
    tag,
    storeId: "store1",
    contentTypeId: "home",
  });

  it("mostra o que o merge mudaria, sem os inalterados", async () => {
    const { calls, call } = server({
      [`/branches/${B1}/entries`]: {
        entries: [
          e("e1", "main"),
          e("e2", "new"),
          e("e3", "changed"),
          e("e4", "deleteFromMainOnMerge"),
        ],
        totalNew: 1,
        totalChanges: 3,
        totalEntries: 4,
      },
    });
    expect(await statusCommand({ branch: B1 }, call)).toBe(0);
    const out = stdout();
    expect(out).toMatch(/new\s+home\s+e2/);
    expect(out).toMatch(/changed\s+home\s+e3/);
    expect(out).toMatch(/delete on merge\s+home\s+e4/);
    expect(out).not.toContain("e1");
    expect(calls[0]?.path).toContain(`/store1/branches/${B1}/entries?`);
  });

  it("branch sem mudancas diz isso", async () => {
    const { call } = server({ [`/branches/${B1}/entries`]: { entries: [e("e1", "main")] } });
    expect(await statusCommand({ branch: B1 }, call)).toBe(0);
    expect(stdout()).toContain("nothing to merge");
  });

  it("lista vazia de entries nao e 'nada para mergear' — e store errado ou vazio", async () => {
    const { call } = server({ [`/branches/${B1}/entries`]: { entries: [] } });
    expect(await statusCommand({ branch: B1 }, call)).toBe(1);
    expect(stdout()).not.toContain("nothing to merge");
  });

  it("resposta sem lista falha em vez de virar verde", async () => {
    const { call } = server({ [`/branches/${B1}/entries`]: { totalChanges: 0 } });
    expect(await statusCommand({ branch: B1 }, call)).toBe(1);
    expect(stdout()).not.toContain("nothing to merge");
  });

  it("tag desconhecida aparece em vez de sumir", async () => {
    const { call } = server({ [`/branches/${B1}/entries`]: { entries: [e("e9", "scheduled")] } });
    expect(await statusCommand({ branch: B1 }, call)).toBe(0);
    expect(stdout()).toMatch(/scheduled\s+home\s+e9/);
  });

  it("main nao e branch para revisar", async () => {
    const { calls, call } = server({});
    expect(await statusCommand({ branch: "main" }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("log", () => {
  it("resume os campos conhecidos e aponta o pull --version-id", async () => {
    const { calls, call } = server({
      "/home/entries/e1/history": [
        {
          versionId: "v2",
          createdAt: "2026-09-29",
          branchName: "main",
          author: "a@b.c",
          message: "fix",
        },
      ],
    });
    expect(await logCommand({ entry: "e1", contentType: "home" }, call)).toBe(0);
    expect(stdout()).toMatch(/v2\s+.*2026-09-29.*main\s+a@b\.c\s+fix/);
    expect(stdout()).toContain("--version-id <versionId>");
    expect(calls).toHaveLength(1);
  });

  it("formato desconhecido e impresso cru, nunca descartado", async () => {
    const { call } = server({ "/home/entries/e1/history": { weird: true } });
    expect(await logCommand({ entry: "e1", contentType: "home" }, call)).toBe(0);
    expect(JSON.parse(stdout())).toEqual({ weird: true });
    expect(stderr()).toContain("unrecognized");
  });

  it("descobre o content type pela listagem", async () => {
    const { calls, call } = server({
      "/entries": { entries: [{ id: "e1", contentTypeId: "landingPage", storeId: "store1" }] },
      "/landingPage/entries/e1/history": [],
    });
    expect(await logCommand({ entry: "e1" }, call)).toBe(0);
    expect(calls.at(-1)?.path).toContain("/landingPage/entries/e1/history");
  });
});

describe("locales", () => {
  it("marca default, inativo e fallback", async () => {
    const { call } = server({
      "/store1/locales/config": {
        default: "pt-BR",
        localesList: [{ id: "pt-BR" }, { id: "es-AR", fallback: "pt-BR", active: false }],
      },
    });
    expect(await localesCommand({}, call)).toBe(0);
    expect(stdout()).toMatch(/pt-BR\s+\(default\)/);
    expect(stdout()).toMatch(/es-AR\s+\(inactive, falls back to pt-BR\)/);
  });
});

describe("schema ls", () => {
  const registry =
    (rows: unknown[]): RegistryCaller =>
    async <T>() =>
      rows as T;

  it("marca a versao que o store resolve", async () => {
    const { call } = server({
      "/acme.store1/resolution": { schema: { $id: "acme.store1@1.2.0" } },
    });
    expect(
      await schemaLsCommand({}, call, registry([{ version: "1.1.0" }, { version: "1.2.0" }])),
    ).toBe(0);
    expect(stdout()).toMatch(/● 1\.2\.0/);
    expect(stdout()).toMatch(/\s{2}1\.1\.0/);
  });

  it("sem resolucao ainda lista, e diz que nao sabe qual esta ativa", async () => {
    const { call } = server({});
    expect(await schemaLsCommand({}, call, registry([{ major: 1, minor: 0, patch: 0 }]))).toBe(0);
    expect(stdout()).toContain("1.0.0");
    expect(stdout()).toContain("could not read");
  });
});

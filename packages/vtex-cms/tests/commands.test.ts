import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, ManageCaller, ManageRequest } from "../src/client.ts";
import { pushCommand, restoreCommand } from "../src/commands/entries.ts";
import { createCommand, renameCommand, undoCommand } from "../src/commands/pages.ts";
import { doctorCommand, schemaPushCommand } from "../src/commands/schema.ts";

const BRANCH = "4e3779e5-4065-423d-939f-aaa8675e83cb";

const pulled = {
  entryId: "e1",
  contentType: "home",
  branchId: BRANCH,
  commitId: "c0",
  baseHash: "hash1",
  entryName: "Home",
  identifierKeys: null,
  searchKeywords: null,
  data: { sections: { values: { "1": { id: 1, $position: 0, $componentKey: "HeroSwiper" } } } },
};

function fixture(overrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "parity-cms-"));
  const file = join(dir, "entry.json");
  writeFileSync(file, JSON.stringify({ ...pulled, ...overrides }));
  return file;
}

/** Answers the two GETs push makes before writing, then records the commit. */
function server(
  opts: { remoteHash?: string; published?: string[]; types?: Record<string, unknown> | Error } = {},
) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.includes("content-types")) {
      if (opts.types instanceof Error) throw opts.types;
      if (opts.types) return opts.types as T;
      const anyOf = (opts.published ?? ["HeroSwiper"]).map((k) => ({ $componentKey: k }));
      // globalSections too: a content type missing from the schema is now fatal on push.
      const ct = { properties: { sections: { items: { anyOf } } } };
      return { home: ct, globalSections: ct } as T;
    }
    if (req.path.includes("last-version")) {
      return { ...pulled, baseHash: opts.remoteHash ?? "hash1" } as T;
    }
    return { id: "commit1", hash: "h", branchId: BRANCH, entryId: "e1" } as T;
  };
  return { calls, call };
}

beforeEach(() => {
  process.env.VTEX_CMS_ACCOUNT = "acme";
  process.env.VTEX_CMS_STORE = "store1";
  process.env.VTEX_CMS_TOKEN = "tok";
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  // `= undefined` would store the string "undefined", which the env fallback reads as a value.
  delete process.env.VTEX_CMS_ACCOUNT;
  delete process.env.VTEX_CMS_STORE;
  delete process.env.VTEX_CMS_TOKEN;
  vi.restoreAllMocks();
});

/** Answers listEntries (storeId discovery), the schema registry root, and content-types. */
function doctorServer(opts: { storeIds?: string[]; schemaId?: string } = {}) {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.includes("entries?")) {
      const ids = opts.storeIds ?? ["store1"];
      return {
        entries: ids.map((storeId, i) => ({
          id: `e${i}`,
          name: "x",
          contentTypeId: "home",
          storeId,
        })),
      } as T;
    }
    if (req.path.endsWith("content-types")) return {} as T;
    if (req.path.includes("/schemas/")) return { $id: opts.schemaId ?? "acme.store1@1.0.0" } as T;
    return {} as T;
  };
  return { calls, call };
}

describe("doctor", () => {
  it("passa quando o storeId das entries bate com VTEX_CMS_STORE", async () => {
    const { call } = doctorServer({ storeIds: ["store1"] });
    expect(await doctorCommand({ repo: "/nonexistent" }, call)).toBe(0);
  });

  it("acusa VTEX_CMS_STORE errado — a conta usa outro storeId", async () => {
    const { call } = doctorServer({ storeIds: ["electrolux"] });
    const code = await doctorCommand({ repo: "/nonexistent", json: true }, call);
    expect(code).toBe(1);
  });

  it("nao acusa nada quando a conta ainda nao tem entries", async () => {
    const { call } = doctorServer({ storeIds: [] });
    expect(await doctorCommand({ repo: "/nonexistent" }, call)).toBe(0);
  });

  it("expoe o $id do schema publicado no json", async () => {
    const { call } = doctorServer({ schemaId: "acme.store1@2.3.0" });
    const logSpy = vi.spyOn(console, "log");
    await doctorCommand({ repo: "/nonexistent", json: true }, call);
    const printed = JSON.parse(logSpy.mock.calls[0]?.[0] as string);
    expect(printed.schemaId).toBe("acme.store1@2.3.0");
  });
});

/** A repo with cms/faststore/schema.json, ready for `cms schema push`. */
function repoWithSchema(schema: Record<string, unknown> = { properties: {} }): string {
  const dir = mkdtempSync(join(tmpdir(), "parity-schema-push-"));
  mkdirSync(join(dir, "cms", "faststore"), { recursive: true });
  writeFileSync(join(dir, "cms", "faststore", "schema.json"), JSON.stringify(schema));
  return dir;
}

/** Answers content-types (empty, so no drift) and registry calls (versions + publish). */
function schemaPushServer(opts: { versions?: { version: string }[] } = {}) {
  const cmsCalls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    cmsCalls.push(req);
    return {} as T;
  };
  const registryCalls: { path: string; init?: { method?: string; body?: unknown } }[] = [];
  const registryCall = async <T>(
    _c: Config,
    path: string,
    init?: { method?: "GET" | "PUT"; body?: unknown },
  ) => {
    registryCalls.push({ path, init });
    if (path.endsWith("/versions")) return (opts.versions ?? []) as T;
    return {} as T;
  };
  return { cmsCalls, registryCalls, call, registryCall };
}

describe("schema push", () => {
  it("e dry run por padrao: nao publica sem --yes", async () => {
    const { registryCalls, call, registryCall } = schemaPushServer();
    const code = await schemaPushCommand({ repo: repoWithSchema() }, call, registryCall);
    expect(code).toBe(0);
    expect(registryCalls.some((c) => c.init?.method === "PUT")).toBe(false);
  });

  it("sugere 1.0.0 quando a conta nao tem nada publicado, e publica com --yes", async () => {
    const { registryCalls, call, registryCall } = schemaPushServer();
    const code = await schemaPushCommand({ repo: repoWithSchema(), yes: true }, call, registryCall);
    expect(code).toBe(0);
    const put = registryCalls.find((c) => c.init?.method === "PUT");
    expect(put?.path).toBe("acme.store1@1.0.0");
    expect((put?.init?.body as { $id: string }).$id).toBe("acme.store1@1.0.0");
  });

  it("usa --version quando informado, em vez de sugerir", async () => {
    const { registryCalls, call, registryCall } = schemaPushServer({
      versions: [{ version: "1.0.0" }],
    });
    await schemaPushCommand(
      { repo: repoWithSchema(), version: "2.0.0", yes: true },
      call,
      registryCall,
    );
    const put = registryCalls.find((c) => c.init?.method === "PUT");
    expect(put?.path).toBe("acme.store1@2.0.0");
  });

  it("nao deleta o schema.json local depois de publicar", async () => {
    const repo = repoWithSchema();
    const { call, registryCall } = schemaPushServer();
    await schemaPushCommand({ repo, yes: true }, call, registryCall);
    expect(existsSync(join(repo, "cms", "faststore", "schema.json"))).toBe(true);
  });

  it("recusa quando nao ha schema.json pra ler", async () => {
    const { call, registryCall } = schemaPushServer();
    const code = await schemaPushCommand(
      { repo: mkdtempSync(join(tmpdir(), "parity-empty-")) },
      call,
      registryCall,
    );
    expect(code).toBe(1);
  });
});

describe("push — guardrails", () => {
  it("e dry run por padrao: nao commita sem --yes", async () => {
    const { calls, call } = server();
    const code = await pushCommand({ file: fixture() }, call);
    expect(code).toBe(0);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("recusa main sem --allow-main, antes de qualquer rede", async () => {
    const { calls, call } = server();
    const code = await pushCommand(
      { file: fixture({ branchId: "main" }), author: "a@b.com", yes: true },
      call,
    );
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("keeps the authoring ids an Admin-built entry depends on", async () => {
    // Regression: `toDataPlaneShape` used to run unconditionally and strip `id`/`$position`. The
    // storefront kept rendering — the data plane wants an array anyway — and the Admin editor threw
    // a client-side exception on every page it touched. 22 live entries before anyone noticed.
    const { calls, call } = server();
    await pushCommand({ file: fixture(), yes: true, author: "a@b.com" }, call);

    const commit = calls.find((c) => c.path.includes("/commits"))!;
    const sections = (commit.body as { data: { sections: { values: Record<string, unknown> } } })
      .data.sections;
    expect(Array.isArray(sections)).toBe(false);
    expect(sections.values["1"]).toMatchObject({ id: 1, $position: 0 });
  });

  it("recusa nome de branch — so id enderec,a uma branch", async () => {
    const { calls, call } = server();
    const code = await pushCommand({ file: fixture(), branch: "test", yes: true }, call);
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("recusa baseHash velho em vez de sobrescrever a edic,ao de outro", async () => {
    const { calls, call } = server({ remoteHash: "hash2" });
    const code = await pushCommand({ file: fixture(), yes: true, author: "a@b.com" }, call);
    expect(code).toBe(1);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("recusa section que a conta nao publicou — commitaria e renderizaria nada", async () => {
    const { calls, call } = server({ published: ["CategoryBlocks"] });
    const code = await pushCommand({ file: fixture(), yes: true, author: "a@b.com" }, call);
    expect(code).toBe(1);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("commita quando tudo passa", async () => {
    const { calls, call } = server();
    const code = await pushCommand({ file: fixture(), yes: true, author: "a@b.com" }, call);
    expect(code).toBe(0);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.path).toContain(`/branches/${BRANCH}/commits`);
  });

  // Este teste usava o fixture padrao, que tem `id`/`$position`, e afirmava que o push os jogava
  // fora. Era o bug escrito como asserção: passava verde enquanto 22 entries de producao ficavam
  // inabriveis no Admin. O caso do #349 e uma entry SEM id — e so essa que pode ser achatada.
  it("commita sections como array posicional quando a entry nao tem id a perder (#349)", async () => {
    const { calls, call } = server();
    const code = await pushCommand(
      {
        file: fixture({ data: { sections: { values: { "0": { $componentKey: "HeroSwiper" } } } } }),
        yes: true,
        author: "a@b.com",
      },
      call,
    );
    expect(code).toBe(0);
    const body = calls.find((c) => c.method === "POST")?.body as { data: { sections: unknown } };
    expect(body.data.sections).toEqual([{ $componentKey: "HeroSwiper" }]);
  });

  it("globalSections e a excecao confirmada: mantem o dict, ja funciona assim no data plane", async () => {
    const { calls, call } = server();
    const code = await pushCommand(
      { file: fixture({ contentType: "globalSections" }), yes: true, author: "a@b.com" },
      call,
    );
    expect(code).toBe(0);
    const body = calls.find((c) => c.method === "POST")?.body as { data: { sections: unknown } };
    expect(body.data.sections).toEqual(pulled.data.sections);
  });
});

/** Answers listEntries (for the content-type lookup), last-version (for the backup) and the undo DELETE. */
function undoServer() {
  const calls: ManageRequest[] = [];
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.includes("entries?")) {
      return {
        entries: [{ id: "e1", name: "Home", contentTypeId: "home", storeId: "store1" }],
      } as T;
    }
    if (req.path.includes("last-version")) return { ...pulled } as T;
    return undefined as T;
  };
  return { calls, call };
}

const richTextPlusOther = {
  sections: {
    values: {
      "1": { id: 1, $position: 0, $componentKey: "RichText" },
      "2": { id: 2, $position: 1, $componentKey: "ElectroluxServices" },
    },
  },
};

/**
 * #349: a commit succeeded, read back byte-identical from the control plane, and rendered zero
 * sections — the delivery plane drops a `sections` that is not a flat array. `push` now reads the
 * entry back from delivery and refuses to call that a success.
 */
describe("push — verifies the content actually rendered (#349)", () => {
  const withSlug = {
    slug: { $fnType: "switch", defaultCase: "/cuida" },
    sections: { values: { "1": { id: 1, $position: 0, $componentKey: "HeroSwiper" } } },
  };

  it("passes when the data plane returns the sections as an array", async () => {
    const { call } = server();
    const delivery = async () => ({ slug: "/cuida", sections: [{ $componentKey: "HeroSwiper" }] });
    const code = await pushCommand(
      {
        file: fixture({ data: withSlug, branchId: "main" }),
        yes: true,
        allowMain: true,
        author: "a@b.com",
      },
      call,
      delivery as never,
    );
    expect(code).toBe(0);
  });

  it("fails loudly when the data plane returns sections as a dict — the silent-render bug", async () => {
    const { call } = server();
    const delivery = async () => ({ slug: "/cuida", sections: { values: {} } });
    const code = await pushCommand(
      {
        file: fixture({ data: withSlug, branchId: "main" }),
        yes: true,
        allowMain: true,
        author: "a@b.com",
      },
      call,
      delivery as never,
    );
    expect(code).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toMatch(
      /render it as zero sections/,
    );
  });

  it("fails when the data plane returns an empty array but sections were pushed", async () => {
    const { call } = server();
    const delivery = async () => ({ slug: "/cuida", sections: [] });
    const code = await pushCommand(
      {
        file: fixture({ data: withSlug, branchId: "main" }),
        yes: true,
        allowMain: true,
        author: "a@b.com",
      },
      call,
      delivery as never,
    );
    expect(code).toBe(1);
  });

  it("skips the check on a working branch — the data plane only serves published content", async () => {
    const { call } = server();
    let called = false;
    const delivery = async () => {
      called = true;
      return {};
    };
    const code = await pushCommand(
      { file: fixture({ data: withSlug }), yes: true, author: "a@b.com" },
      call,
      delivery as never,
    );
    expect(code).toBe(0);
    expect(called).toBe(false);
  });

  it("skips when the entry has no slug to resolve by — create makes routeless entries on purpose", async () => {
    const { call } = server();
    let called = false;
    const delivery = async () => {
      called = true;
      return {};
    };
    const code = await pushCommand(
      { file: fixture({ branchId: "main" }), yes: true, allowMain: true, author: "a@b.com" },
      call,
      delivery as never,
    );
    expect(code).toBe(0);
    expect(called).toBe(false);
  });

  it("does not turn a failed verification request into a verdict", async () => {
    const { call } = server();
    const delivery = async () => {
      throw new Error("GET x: HTTP 503 upstream");
    };
    const code = await pushCommand(
      {
        file: fixture({ data: withSlug, branchId: "main" }),
        yes: true,
        allowMain: true,
        author: "a@b.com",
      },
      call,
      delivery as never,
    );
    expect(code).toBe(0);
  });
});

describe("push — RichText VALIDATION_ERROR (#348)", () => {
  it("avisa no dry run quando RichText esta ao lado de outra section", async () => {
    const { call } = server({ published: ["RichText", "ElectroluxServices"] });
    const logSpy = vi.spyOn(console, "log");
    await pushCommand({ file: fixture({ data: richTextPlusOther }) }, call);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("RichText alongside another section");
  });

  it("nao avisa quando RichText esta sozinho", async () => {
    const { call } = server({ published: ["RichText"] });
    const logSpy = vi.spyOn(console, "log");
    await pushCommand(
      {
        file: fixture({
          data: { sections: { values: { "1": { id: 1, $componentKey: "RichText" } } } },
        }),
      },
      call,
    );
    expect(logSpy.mock.calls.flat().join("\n")).not.toContain("alongside another section");
  });

  it("enriquece um VALIDATION_ERROR do commit com a pista do RichText, sem inventar uma causa certa", async () => {
    const { call } = server({ published: ["RichText", "ElectroluxServices"] });
    const failing: ManageCaller = async (cfg, req) => {
      if (req.method === "POST") throw new Error('HTTP 400 {"error":{"code":"VALIDATION_ERROR"}}');
      return call(cfg, req);
    };
    const code = await pushCommand(
      { file: fixture({ data: richTextPlusOther }), yes: true, author: "a@b.com" },
      failing,
    );
    expect(code).toBe(1);
    const errSpy = vi.mocked(console.error);
    expect(errSpy.mock.calls.flat().join("\n")).toContain("known to answer VALIDATION_ERROR");
  });

  it("nao mexe num VALIDATION_ERROR sem RichText no meio", async () => {
    const { call } = server();
    const failing: ManageCaller = async (cfg, req) => {
      if (req.method === "POST") throw new Error('HTTP 400 {"error":{"code":"VALIDATION_ERROR"}}');
      return call(cfg, req);
    };
    await pushCommand({ file: fixture(), yes: true, author: "a@b.com" }, failing);
    const errSpy = vi.mocked(console.error);
    expect(errSpy.mock.calls.flat().join("\n")).not.toContain("RichText");
  });
});

describe("push — validates against the published schema (#348)", () => {
  const types = {
    home: {
      properties: {
        sections: {
          type: "array",
          items: {
            anyOf: [
              {
                $componentKey: "RichText",
                required: ["content"],
                properties: { content: { type: "string" } },
              },
              { $componentKey: "ElectroluxServices" },
            ],
          },
        },
      },
    },
  };
  const valid = {
    sections: {
      values: {
        "1": { id: 1, $position: 0, $componentKey: "RichText", content: "<p>x</p>" },
        "2": { id: 2, $position: 1, $componentKey: "ElectroluxServices" },
      },
    },
  };
  const commits = (calls: ManageRequest[]) => calls.filter((c) => c.method === "POST");

  it("commits a valid multi-section payload", async () => {
    const { call, calls } = server({ types });
    const code = await pushCommand(
      { file: fixture({ data: valid }), yes: true, author: "a@b.com" },
      call,
    );
    expect(code).toBe(0);
    expect(commits(calls)).toHaveLength(1);
  });

  it("blocks before POSTing and names the failing path", async () => {
    const { call, calls } = server({ types });
    const code = await pushCommand(
      { file: fixture({ data: richTextPlusOther }), yes: true, author: "a@b.com" },
      call,
    );
    expect(code).toBe(1);
    expect(commits(calls)).toHaveLength(0);
    const err = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(err).toContain('✗ sections[0] RichText: missing required property "content"');
    expect(err).toContain("nothing was written");
  });

  it("--no-validate lets a suspect schema through", async () => {
    const { call, calls } = server({ types });
    const code = await pushCommand(
      { file: fixture({ data: richTextPlusOther }), yes: true, author: "a@b.com", validate: false },
      call,
    );
    expect(code).toBe(0);
    expect(commits(calls)).toHaveLength(1);
  });

  it("an unreadable schema is fatal — it also backs the renderability guard", async () => {
    const { call, calls } = server({ types: new Error("HTTP 503") });
    const code = await pushCommand(
      { file: fixture({ data: valid }), yes: true, author: "a@b.com" },
      call,
    );
    expect(code).toBe(1);
    expect(commits(calls)).toHaveLength(0);
  });

  it("a content type missing from the schema is fatal — renderability would pass on nothing", async () => {
    const { call, calls } = server({ types: { other: types.home } });
    const code = await pushCommand(
      { file: fixture({ data: valid }), yes: true, author: "a@b.com" },
      call,
    );
    expect(code).toBe(1);
    expect(commits(calls)).toHaveLength(0);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
      "home is not in the published schema",
    );
  });

  it("a missing content type with --no-validate commits and says both checks were skipped", async () => {
    const { call, calls } = server({ types: { other: types.home } });
    const code = await pushCommand(
      { file: fixture({ data: valid }), yes: true, author: "a@b.com", validate: false },
      call,
    );
    expect(code).toBe(0);
    expect(commits(calls)).toHaveLength(1);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(
      "home is not in the published schema — --no-validate: schema validation AND the renderability check were both skipped",
    );
  });

  it("an unreadable schema with --no-validate commits and says both checks were skipped", async () => {
    const { call, calls } = server({ types: new Error("HTTP 503") });
    const code = await pushCommand(
      { file: fixture({ data: valid }), yes: true, author: "a@b.com", validate: false },
      call,
    );
    expect(code).toBe(0);
    expect(commits(calls)).toHaveLength(1);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(
      "schema validation AND the renderability check were both skipped",
    );
  });
});

describe("undo — guardrails", () => {
  it("e dry run por padrao", async () => {
    const { calls, call } = server();
    expect(await undoCommand({ entry: "e1", branch: BRANCH }, call)).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("recusa main sem --allow-main", async () => {
    const { calls, call } = server();
    expect(await undoCommand({ entry: "e1", branch: "main", yes: true }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("recusa deletar sem --allow-delete, mesmo com --yes", async () => {
    const { calls, call } = undoServer();
    const code = await undoCommand({ entry: "e1", branch: BRANCH, yes: true }, call);
    expect(code).toBe(1);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("faz backup antes de deletar, com --allow-delete", async () => {
    const { calls, call } = undoServer();
    const code = await undoCommand(
      { entry: "e1", branch: BRANCH, yes: true, allowDelete: true },
      call,
    );
    expect(code).toBe(0);
    expect(calls.some((c) => c.path.includes("last-version"))).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.path.includes("/undo"))).toBe(true);
  });
});

describe("restore", () => {
  it("e dry run por padrao: nao commita sem --yes", async () => {
    const { calls, call } = server();
    const code = await restoreCommand({ file: fixture() }, call);
    expect(code).toBe(0);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("recomita contra o baseHash atual, nao o do backup", async () => {
    const { calls, call } = server({ remoteHash: "hash-current" });
    const code = await restoreCommand({ file: fixture(), author: "a@b.com", yes: true }, call);
    expect(code).toBe(0);
    const post = calls.find((c) => c.method === "POST")?.body as { baseHash: string };
    expect(post.baseHash).toBe("hash-current");
  });
});

/**
 * Create has to talk to six endpoints in order, and the one that matters is the last: if the
 * commit fails, the duplicate it already made must not survive. `commitFails` exercises that.
 */
function createServer(
  opts: {
    singleton?: boolean;
    existing?: string[];
    commitFails?: boolean;
    withContent?: string[];
    noPublishedSchema?: boolean;
    switchLeaves?: boolean;
  } = {},
) {
  const calls: ManageRequest[] = [];
  let duplicated = false;
  const existing = (opts.existing ?? ["Landing Page"]).map((name, i) => ({
    id: `src${i}`,
    name,
    contentTypeId: "landingPage",
    storeId: "store1",
  }));
  const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
    calls.push(req);
    if (req.path.includes("content-types")) {
      return { landingPage: { $singleton: Boolean(opts.singleton) } } as T;
    }
    // The registry root, where `create` reads the published version to bind the new entry to.
    if (req.path.includes("/schemas/")) {
      return (opts.noPublishedSchema ? {} : { $id: "acme.store1@1.12.0" }) as T;
    }
    if (req.path.includes("/duplicate")) {
      duplicated = true;
      return undefined as T;
    }
    if (req.path.includes("entries?")) {
      const copy = {
        id: "new1",
        name: "Landing Page - Copy",
        contentTypeId: "landingPage",
        storeId: "store1",
      };
      return { entries: duplicated ? [...existing, copy] : existing } as T;
    }
    if (req.path.includes("last-version")) {
      const owner = req.path.match(/entries\/([^/]+)\/last-version/)?.[1] ?? "";
      const filled = (opts.withContent ?? []).includes(owner);
      // Shaped like the live account that exposed #400: plain scalars, and an `seo` carrying
      // fields (`canonical`, `$componentTitle`) that `create` must not drop. `switchLeaves`
      // flips it to the locale-switch convention `cms/authoring.ts` documents, which other
      // accounts do use — both shapes have to survive a create.
      const blank = opts.switchLeaves
        ? {
            slug: { $fnType: "switch", defaultCase: "" },
            seo: { slug: { $fnType: "switch", defaultCase: "/" }, canonical: "" },
            sections: { $fnType: "array", values: {} },
          }
        : {
            slug: "",
            seo: { slug: "/", title: "FastStore Starter", canonical: "", $componentTitle: "SEO" },
            sections: { $fnType: "array", values: {} },
          };
      const full = {
        slug: { $fnType: "switch", defaultCase: "/tyc" },
        sections: {
          $fnType: "array",
          values: { "1": { id: 1, $position: 0, $componentKey: "Hero" } },
        },
      };
      return { baseHash: "h0", data: filled ? full : blank } as T;
    }
    if (req.path.endsWith("/commits")) {
      if (opts.commitFails) throw new Error("boom");
      return { id: "commit1", hash: "h1", branchId: BRANCH, entryId: "new1" } as T;
    }
    return undefined as T;
  };
  return { calls, call };
}

describe("push — author", () => {
  it("recusa author que nao e email, antes de commitar", async () => {
    const { calls, call } = server();
    const code = await pushCommand({ file: fixture(), author: "parity", yes: true }, call);
    expect(code).toBe(1);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("create", () => {
  it("e dry run por padrao: nao duplica sem --yes", async () => {
    const { calls, call } = createServer();
    const code = await createCommand(
      { contentType: "landingPage", slug: "/x", branch: BRANCH },
      call,
    );
    expect(code).toBe(0);
    expect(calls.some((c) => c.path.includes("/duplicate"))).toBe(false);
  });

  it("recusa main sem --allow-main, antes de qualquer rede", async () => {
    const { calls, call } = createServer();
    const code = await createCommand(
      { contentType: "landingPage", slug: "/x", branch: "main", author: "a@b.com", yes: true },
      call,
    );
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("recusa slug que nao comeca com barra", async () => {
    const { calls, call } = createServer();
    const code = await createCommand(
      { contentType: "landingPage", slug: "x", branch: BRANCH, author: "a@b.com", yes: true },
      call,
    );
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("recusa singleton, que ja tem sua unica entry", async () => {
    const { call } = createServer({ singleton: true });
    const code = await createCommand(
      { contentType: "landingPage", slug: "/x", branch: BRANCH, author: "a@b.com", yes: true },
      call,
    );
    expect(code).toBe(1);
  });

  it("recusa nome que ja existe, para nao criar pagina duplicada", async () => {
    const { calls, call } = createServer({ existing: ["Preguntas Frecuentes"] });
    const code = await createCommand(
      {
        contentType: "landingPage",
        slug: "/x",
        name: "Preguntas Frecuentes",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    expect(code).toBe(1);
    expect(calls.some((c) => c.path.includes("/duplicate"))).toBe(false);
  });

  it("duplica, renomeia e commita o slug", async () => {
    const { calls, call } = createServer();
    const code = await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        name: "FAQ",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    expect(code).toBe(0);
    expect(calls.find((c) => c.path.includes("/rename"))?.body).toEqual({ name: "FAQ" });
    const commit = calls.find((c) => c.path.endsWith("/commits"))?.body as {
      entryId: string;
      baseHash: string;
      data: { slug: unknown };
    };
    expect(commit.entryId).toBe("new1");
    // Plain scalar, because that is what this fixture's template stores — see `newPageData`.
    expect(commit.data.slug).toBe("/cuida/faq");
    expect(commit.baseHash).toBe("h0");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("recusa copiar uma entry que responde um slug: a copia nasce em main na mesma rota", async () => {
    const { calls, call } = createServer({ withContent: ["src0"] });
    const code = await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    expect(code).toBe(1);
    expect(calls.some((c) => c.path.includes("/duplicate"))).toBe(false);
  });

  it("recusa --from apontando para uma entry que responde um slug", async () => {
    const { calls, call } = createServer({ withContent: ["src0"] });
    const code = await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        branch: BRANCH,
        from: "src0",
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    expect(code).toBe(1);
    expect(calls.some((c) => c.path.includes("/duplicate"))).toBe(false);
  });

  it("apaga a copia se o commit falhar, para nao deixar pagina pela metade", async () => {
    const { calls, call } = createServer({ commitFails: true });
    const code = await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    expect(code).toBe(1);
    expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/entries/new1"))).toBe(true);
  });

  /**
   * #400: the commit was rejected because `create` synthesized `data` from scratch — locale-switch
   * leaves and a bare `seo` — on an account whose entries store plain scalars and carry extra `seo`
   * fields. Confirmed live: deriving the payload from the copied entry makes the same create
   * succeed and the page resolve on the data plane.
   */
  it("derives the new page's data from the copied entry rather than synthesizing it", async () => {
    const { calls, call } = createServer();
    const code = await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        name: "FAQ",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    expect(code).toBe(0);
    const body = calls.find((c) => c.path.endsWith("/commits"))?.body as {
      data: { slug: unknown; seo: Record<string, unknown>; sections: unknown };
    };
    // The template in this fixture stores plain scalars, so the new page must too.
    expect(body.data.slug).toBe("/cuida/faq");
    expect(body.data.seo.slug).toBe("/cuida/faq");
    expect(body.data.seo.title).toBe("FAQ");
    // Inherited from the template, not invented here.
    expect(body.data.seo.canonical).toBe("");
    expect(body.data.sections).toEqual({ $fnType: "array", values: {} });
  });

  it("keeps the locale-switch envelope on an account that uses it", async () => {
    const { calls, call } = createServer({ switchLeaves: true });
    await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        name: "FAQ",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    const body = calls.find((c) => c.path.endsWith("/commits"))?.body as {
      data: { slug: { $fnType?: string; defaultCase?: string } };
    };
    expect(body.data.slug.$fnType).toBe("switch");
    expect(body.data.slug.defaultCase).toBe("/cuida/faq");
  });

  it("sends no schemaBinding — the platform assigns the published one itself", async () => {
    const { calls, call } = createServer();
    await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    const body = calls.find((c) => c.path.endsWith("/commits"))?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty("schemaBinding");
  });

  it("saves the rejected payload when the commit fails, since VALIDATION_ERROR names no field", async () => {
    const { call } = createServer({ commitFails: true });
    await createCommand(
      {
        contentType: "landingPage",
        slug: "/cuida/faq",
        branch: BRANCH,
        author: "a@b.com",
        yes: true,
      },
      call,
    );
    const printed = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(printed).toMatch(/rejected payload: .*new1-rejected\.json/);
  });
});

describe("rename", () => {
  /** `ls` first, so the output can name what it is renaming instead of echoing a uuid. */
  function renameServer(entries: { id: string; name: string; contentTypeId: string }[]) {
    const calls: ManageRequest[] = [];
    const call: ManageCaller = async <T>(_c: Config, req: ManageRequest) => {
      calls.push(req);
      if (req.path.includes("/entries?")) return { entries } as T;
      return {} as T;
    };
    return { calls, call };
  }
  const one = [
    {
      id: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
      name: "Landing Page - Copy",
      contentTypeId: "landingPage",
    },
  ];

  it("renames, and says what it renamed", async () => {
    const { calls, call } = renameServer(one);
    const code = await renameCommand(
      { entry: one[0]!.id, name: "Centro de Ayuda", yes: true },
      call,
    );
    expect(code).toBe(0);
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.path).toContain(`/entries/${one[0]!.id}/rename`);
    expect(put?.body).toEqual({ name: "Centro de Ayuda" });
  });

  it("is a dry run without --yes", async () => {
    const { calls, call } = renameServer(one);
    expect(await renameCommand({ entry: one[0]!.id, name: "X" }, call)).toBe(0);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("refuses an id that is not on the account, instead of writing into the void", async () => {
    const { calls, call } = renameServer([]);
    expect(await renameCommand({ entry: one[0]!.id, name: "X", yes: true }, call)).toBe(1);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("refuses an empty name", async () => {
    const { call } = renameServer(one);
    expect(await renameCommand({ entry: one[0]!.id, name: "   ", yes: true }, call)).toBe(1);
  });
});

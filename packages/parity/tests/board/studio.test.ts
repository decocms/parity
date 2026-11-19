import { describe, expect, it } from "vitest";
import {
  LANE_TO_STUDIO,
  PARITY_COMMENT_PREFIX,
  type StudioConfig,
  type ToolCaller,
  cardDescription,
  cardTitle,
  fetchClientNotes,
  mcpEndpoint,
  parseRpcBody,
  postParityComment,
  studioConfigFromEnv,
  syncBoardToStudio,
} from "../../src/board/studio.ts";
import type { Board, BoardCard, PageColumn } from "../../src/migrate/plan.ts";

const cfg: StudioConfig = { url: "https://studio.example", token: "t" };

function card(path: string, column: PageColumn, blockers: string[] = []): BoardCard {
  return {
    path,
    kind: "pdp",
    column,
    blockers,
    counts: { build: 0, validate: 0, upgrade: 0, "as-is": 0, settled: 0 },
    ready: false,
  };
}

function boardWith(cards: BoardCard[]): Board {
  const columns = {
    triage: [],
    backlog: [],
    building: [],
    review: [],
    done: [],
    skipped: [],
  } as Board["columns"];
  for (const c of cards) columns[c.column].push(c);
  return {
    url: "https://shop.example/",
    columns,
    shell: [],
    unassigned: [],
    sampled: cards.length,
  };
}

/** Records calls so a sync can be asserted without a network. */
function recorder(
  items: {
    id: string;
    title: string;
    status: string;
    virtualMcpId?: string | null;
    repo?: string;
  }[] = [],
) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const call: ToolCaller = async <T>(_c: StudioConfig, name: string, args: unknown) => {
    calls.push({ name, args: args as Record<string, unknown> });
    return (name === "TASK_BOARD_ITEM_LIST" ? { items } : {}) as T;
  };
  return { calls, call };
}

describe("studioConfigFromEnv", () => {
  const noSession = { readSession: () => null };

  it("devolve null sem env completo e sem sessão do CLI — o board nunca derruba a migração", () => {
    expect(studioConfigFromEnv({} as NodeJS.ProcessEnv, noSession)).toBeNull();
    expect(
      studioConfigFromEnv(
        { PARITY_STUDIO_URL: "https://x.example" } as NodeJS.ProcessEnv,
        noSession,
      ),
    ).toBeNull();
    expect(
      studioConfigFromEnv({ PARITY_STUDIO_TOKEN: "y" } as NodeJS.ProcessEnv, noSession),
    ).toBeNull();
  });

  it("avisa quando PARITY_STUDIO_URL e PARITY_STUDIO_ORG divergem, e diz qual vale", () => {
    const warnings: string[] = [];
    const env = {
      PARITY_STUDIO_URL: "https://s.example/api/other/mcp/self",
      PARITY_STUDIO_TOKEN: "t",
      PARITY_STUDIO_ORG: "acme",
    } as NodeJS.ProcessEnv;
    const c = studioConfigFromEnv(env, { warn: (m) => warnings.push(m) });
    expect(c?.url).toBe("https://s.example/api/other/mcp/self");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"other"');
    expect(warnings[0]).toContain("using PARITY_STUDIO_URL");
  });

  it("não avisa quando URL e ORG apontam para a mesma org (falso positivo)", () => {
    const warnings: string[] = [];
    studioConfigFromEnv(
      {
        PARITY_STUDIO_URL: "https://s.example/api/acme/mcp/self",
        PARITY_STUDIO_TOKEN: "t",
        PARITY_STUDIO_ORG: "acme",
      } as NodeJS.ProcessEnv,
      { warn: (m) => warnings.push(m) },
    );
    expect(warnings).toEqual([]);
  });

  it("sem env, usa a sessão do `decocms auth login` (session.<host>.json em ~/deco)", () => {
    const files: string[] = [];
    const c = studioConfigFromEnv({ HOME: "/h" } as NodeJS.ProcessEnv, {
      readSession: (f) => {
        files.push(f);
        return { target: "https://studio.decocms.com", accessToken: "tok", expiresAt: 2_000 };
      },
      now: () => 1_000,
    });
    expect(files).toEqual(["/h/deco/session.studio.decocms.com.json"]);
    expect(c).toEqual({ url: "https://studio.decocms.com/mcp/self", token: "tok" });
  });

  it("a org vem de PARITY_STUDIO_ORG ou do path de PARITY_STUDIO_URL, que também escolhe o host", () => {
    const session = () => ({ target: "https://s.example", accessToken: "tok" });
    expect(
      studioConfigFromEnv({ HOME: "/h", PARITY_STUDIO_ORG: "acme" } as NodeJS.ProcessEnv, {
        readSession: session,
      })?.url,
    ).toBe("https://s.example/api/acme/mcp/self");
    const files: string[] = [];
    const c = studioConfigFromEnv(
      { HOME: "/h", PARITY_STUDIO_URL: "https://s.example/api/acme/mcp/self" } as NodeJS.ProcessEnv,
      {
        readSession: (f) => {
          files.push(f);
          return session();
        },
      },
    );
    expect(files).toEqual(["/h/deco/session.s.example.json"]);
    expect(c?.url).toBe("https://s.example/api/acme/mcp/self");
  });

  it("sessão vencida: renova pelo CLI uma vez; se continuar vencida, cai pro terminal", () => {
    let refreshed = 0;
    let exp = 500;
    const deps = {
      readSession: () => ({ accessToken: "tok", expiresAt: exp }),
      refresh: () => {
        refreshed++;
      },
      now: () => 1_000,
    };
    expect(studioConfigFromEnv({ HOME: "/h" } as NodeJS.ProcessEnv, deps)).toBeNull();
    expect(refreshed).toBe(1);
    deps.refresh = () => {
      refreshed++;
      exp = 5_000;
    };
    expect(studioConfigFromEnv({ HOME: "/h" } as NodeJS.ProcessEnv, deps)?.token).toBe("tok");
    expect(refreshed).toBe(2);
  });

  it("completa um host simples com o endpoint raiz", () => {
    const c = studioConfigFromEnv({
      PARITY_STUDIO_URL: "https://s.example/",
      PARITY_STUDIO_TOKEN: "y",
    } as NodeJS.ProcessEnv);
    expect(c).toEqual({ url: "https://s.example/mcp/self", token: "y" });
  });

  it("respeita um endpoint org-scoped completo — a org vive na URL, não só no token", () => {
    const c = studioConfigFromEnv({
      PARITY_STUDIO_URL: "https://studio.decocms.com/api/electrolux/mcp/self",
      PARITY_STUDIO_TOKEN: "y",
    } as NodeJS.ProcessEnv);
    expect(c?.url).toBe("https://studio.decocms.com/api/electrolux/mcp/self");
  });
});

describe("mapeamento de raia", () => {
  it("as 6 raias cabem nas 5 colunas fixas; skipped não vira card", () => {
    expect(LANE_TO_STUDIO).toEqual({
      triage: "triage",
      backlog: "todo",
      building: "in_progress",
      review: "in_review",
      done: "done",
      skipped: null,
    });
  });
});

describe("cardTitle / cardDescription", () => {
  it("título legível: o tipo da página, e o path quando não é a home", () => {
    expect(cardTitle({ path: "/", kind: "home" })).toBe("Home");
    expect(cardTitle({ path: "/p", kind: "pdp" })).toBe("Produto · /p");
  });

  it("página de amostra não mostra o placeholder como se fosse path", () => {
    expect(cardTitle({ path: "category-auto", kind: "plp" })).toBe("Listagem (página de amostra)");
  });

  it("descrição em markdown: status, checklist do que falta e quando está pronta", () => {
    const d = cardDescription(card("/p", "backlog", ["hero"]));
    expect(d).toContain("**Status:** Na fila");
    expect(d).toContain("- [ ] hero");
    expect(d).toContain("### Pronto quando");
    expect(d).not.toContain("blocked by:");
  });
});

describe("syncBoardToStudio — título antigo", () => {
  it("acha o card espelhado com o path cru e atualiza em vez de duplicar", async () => {
    const { calls, call } = recorder([{ id: "velho", title: "/p", status: "todo" }]);
    const res = await syncBoardToStudio(boardWith([card("/p", "building")]), cfg, {}, call);
    expect(res).toMatchObject({ created: 0, updated: 1 });
    expect(calls.find((x) => x.name === "TASK_BOARD_ITEM_UPDATE")?.args).toMatchObject({
      id: "velho",
      title: "Produto · /p",
    });
  });
});

describe("parseRpcBody", () => {
  it("lê resposta JSON simples", () => {
    expect(
      parseRpcBody('{"result":{"structuredContent":{"ok":true}}}').result?.structuredContent,
    ).toEqual({ ok: true });
  });

  it("lê resposta SSE pegando o último frame data:", () => {
    const body = 'event: message\ndata: {"result":{"structuredContent":{"n":1}}}\n\n';
    expect(parseRpcBody(body).result?.structuredContent).toEqual({ n: 1 });
  });
});

describe("syncBoardToStudio", () => {
  it("cria card por página e pula skipped", async () => {
    const { calls, call } = recorder();
    const res = await syncBoardToStudio(
      boardWith([card("/a", "backlog"), card("/b", "done"), card("/c", "skipped")]),
      cfg,
      {},
      call,
    );
    expect(res).toMatchObject({ created: 2, updated: 0, skipped: 1 });
    const created = calls.filter((c) => c.name === "TASK_BOARD_ITEM_CREATE");
    expect(created.map((c) => c.args.status).sort()).toEqual(["done", "todo"]);
  });

  it("atualiza em vez de duplicar quando o card já existe — rodar duas vezes não duplica", async () => {
    const { calls, call } = recorder([{ id: "id-1", title: "/a", status: "todo" }]);
    const res = await syncBoardToStudio(
      boardWith([card("/a", "building", ["hero"])]),
      cfg,
      {},
      call,
    );
    expect(res).toMatchObject({ created: 0, updated: 1, skipped: 0 });
    const update = calls.find((c) => c.name === "TASK_BOARD_ITEM_UPDATE");
    expect(update?.args).toMatchObject({ id: "id-1", status: "in_progress" });
    expect(calls.some((c) => c.name === "TASK_BOARD_ITEM_CREATE")).toBe(false);
  });
});

describe("syncBoardToStudio — âncora por id e fixes", () => {
  it("prefere o boardItemId guardado ao título — sobrevive a renomear o card", async () => {
    const { calls, call } = recorder([{ id: "kept", title: "outro nome", status: "todo" }]);
    const c = { ...card("/a", "building"), boardItemId: "kept" };
    const res = await syncBoardToStudio(boardWith([c]), cfg, {}, call);
    expect(res).toMatchObject({ created: 0, updated: 1 });
    expect(calls.find((x) => x.name === "TASK_BOARD_ITEM_UPDATE")?.args).toMatchObject({
      id: "kept",
    });
  });

  it("devolve o id por página pra quem chama persistir no plano", async () => {
    const call: ToolCaller = async <T>(_c: StudioConfig, name: string) =>
      (name === "TASK_BOARD_ITEM_LIST" ? { items: [] } : { item: { id: "novo" } }) as T;
    const res = await syncBoardToStudio(boardWith([card("/a", "backlog")]), cfg, {}, call);
    expect(res.ids).toEqual({ "/a": "novo" });
  });

  it("manda o repo no create — o card sabe onde o trabalho vive", async () => {
    const { calls, call } = recorder();
    await syncBoardToStudio(boardWith([card("/a", "backlog")]), cfg, { repo: "org/site" }, call);
    expect(calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE")?.args).toMatchObject({
      repo: "org/site",
    });
  });

  it("espelha fixes com o PR na descrição e fechado vira done", async () => {
    const { calls, call } = recorder();
    await syncBoardToStudio(
      boardWith([]),
      cfg,
      {
        fixes: [
          {
            title: "Corrigido: CLS no banner",
            prUrl: "https://github.com/o/r/pull/9",
            state: "closed",
          },
        ],
      },
      call,
    );
    const created = calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE");
    expect(created?.args).toMatchObject({ status: "done" });
    expect(String(created?.args.description)).toContain("https://github.com/o/r/pull/9");
  });
});

describe("syncBoardToStudio — fixes só avançam (#538)", () => {
  const fix = (state: "open" | "in_review" | "closed") => ({ title: "Corrigido: CLS", state });
  const update = async (current: string, state: "open" | "in_review" | "closed") => {
    const { calls, call } = recorder([{ id: "f1", title: "Corrigido: CLS", status: current }]);
    await syncBoardToStudio(boardWith([]), cfg, { fixes: [fix(state)] }, call);
    return calls.find((c) => c.name === "TASK_BOARD_ITEM_UPDATE")?.args.status;
  };

  it("não puxa de volta pra todo um card que o take pôs em in_progress", async () => {
    expect(await update("in_progress", "open")).toBe("in_progress");
  });
  it("avança normalmente", async () => {
    expect(await update("todo", "in_review")).toBe("in_review");
    expect(await update("in_progress", "closed")).toBe("done");
  });
});

describe("syncBoardToStudio — escopo do match", () => {
  it("com projeto, ignora o card de mesmo título fora do projeto e cria dentro dele", async () => {
    const { calls, call } = recorder([
      { id: "orfao", title: "/a", status: "todo", virtualMcpId: null, repo: "org/site" },
    ]);
    const c = { ...card("/a", "backlog"), boardItemId: "orfao" };
    const res = await syncBoardToStudio(
      boardWith([c]),
      { ...cfg, project: "vir_1" },
      { repo: "org/site" },
      call,
    );
    expect(res).toMatchObject({ created: 1, updated: 0 });
    expect(calls.find((x) => x.name === "TASK_BOARD_ITEM_CREATE")?.args).toMatchObject({
      virtualMcpId: "vir_1",
    });
  });

  it("com projeto, ainda atualiza o card que já está no projeto", async () => {
    const { calls, call } = recorder([
      { id: "meu", title: "/a", status: "todo", virtualMcpId: "vir_1" },
    ]);
    const res = await syncBoardToStudio(
      boardWith([card("/a", "building")]),
      { ...cfg, project: "vir_1" },
      {},
      call,
    );
    expect(res).toMatchObject({ created: 0, updated: 1 });
    expect(calls.find((x) => x.name === "TASK_BOARD_ITEM_UPDATE")?.args).toMatchObject({
      id: "meu",
    });
  });

  it("sem projeto, casa só no mesmo repo — o '/' de outro site não é o nosso", async () => {
    const { calls, call } = recorder([
      { id: "outro", title: "/", status: "done", repo: "org/outro" },
    ]);
    const res = await syncBoardToStudio(
      boardWith([card("/", "backlog")]),
      cfg,
      { repo: "org/site" },
      call,
    );
    expect(res).toMatchObject({ created: 1, updated: 0 });
    expect(calls.some((x) => x.name === "TASK_BOARD_ITEM_UPDATE")).toBe(false);
  });
});

describe("fetchClientNotes / postParityComment", () => {
  it("lê nota do cliente e ignora as nossas e as resolvidas", async () => {
    const call: ToolCaller = async <T>() =>
      ({
        comments: [
          {
            id: "c1",
            taskBoardItemId: "i1",
            authorId: "u",
            body: "usar o componente do site BR",
            resolved: false,
            createdAt: "t",
          },
          {
            id: "c2",
            taskBoardItemId: "i1",
            authorId: "u",
            body: "[parity] aplicado: referência → BR",
            resolved: false,
            createdAt: "t",
          },
          {
            id: "c3",
            taskBoardItemId: "i1",
            authorId: "u",
            body: "já resolvido",
            resolved: true,
            createdAt: "t",
          },
        ],
      }) as T;
    const notes = await fetchClientNotes([{ path: "/p", boardItemId: "i1" }], cfg, call);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ path: "/p", commentId: "c1" });
  });

  it("prefixa o que escrevemos, pra não virar insumo de novo no ciclo seguinte", async () => {
    const { calls, call } = recorder();
    await postParityComment("i1", "referência apontada para o site BR", cfg, call);
    const body = String(calls[0]?.args.body);
    expect(body.startsWith(PARITY_COMMENT_PREFIX)).toBe(true);
  });
});

describe("mcpEndpoint", () => {
  it.each([
    ["https://studio.decocms.com", "https://studio.decocms.com/mcp/self"],
    ["https://studio.decocms.com/", "https://studio.decocms.com/mcp/self"],
    [
      "https://studio.decocms.com/api/electrolux/mcp/self",
      "https://studio.decocms.com/api/electrolux/mcp/self",
    ],
    ["https://studio.decocms.com/api/org/mcp/self/", "https://studio.decocms.com/api/org/mcp/self"],
  ])("%s -> %s", (input, expected) => {
    expect(mcpEndpoint(input)).toBe(expected);
  });
});

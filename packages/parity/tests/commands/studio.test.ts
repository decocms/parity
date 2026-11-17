import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type StudioConfig,
  type StudioTask,
  type ToolCaller,
  findTask,
  listTasks,
} from "../../src/board/studio.ts";
import {
  studioCommentCommand,
  studioMoveCommand,
  studioShowCommand,
  studioTakeCommand,
  studioTasksCommand,
} from "../../src/commands/studio.ts";

const COLUMNS = [
  "triage",
  "todo",
  "in_progress",
  "in_review",
  "approved",
  "merged",
  "done",
  "archived",
].map((key, position) => ({ key, title: key, position }));

const task = (keySeq: number, status: string, extra: Partial<StudioTask> = {}): StudioTask => ({
  id: `board_${keySeq}`,
  keySeq: String(keySeq),
  title: `task ${keySeq}`,
  status,
  priority: "medium",
  type: "bug",
  repo: "acme/site",
  ...extra,
});

/** A board, faked at the tool level; records every call so writes can be counted. */
function board(items: StudioTask[], opts: { automations?: string[]; prsFail?: boolean } = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const call: ToolCaller = async <T>(_c: StudioConfig, name: string, args: unknown) => {
    calls.push({ name, args: args as Record<string, unknown> });
    switch (name) {
      case "TASK_BOARD_ITEM_LIST":
        return { items, repos: ["acme/site"], columns: COLUMNS } as T;
      case "AUTOMATION_LIST":
        return {
          automations: (opts.automations ?? []).map((column_key) => ({
            active: true,
            board_triggers: [{ type: "board_column_transition", column_key }],
          })),
        } as T;
      case "TASK_BOARD_COMMENT_LIST":
        return {
          comments: [
            { id: "c1", body: "open one", resolved: false, createdAt: "2026-09-01" },
            { id: "c2", body: "resolved one", resolved: true, createdAt: "2026-09-02" },
          ],
        } as T;
      case "TASK_BOARD_ITEM_PRS_GET":
        if (opts.prsFail) throw new Error("github is down");
        return {
          prs: [{ url: "https://github.com/acme/site/pull/9", number: 9, merged: true }],
        } as T;
      default:
        return {} as T;
    }
  };
  const writes = () =>
    calls.filter(
      (c) => c.name === "TASK_BOARD_ITEM_UPDATE" || c.name === "TASK_BOARD_COMMENT_CREATE",
    );
  return { calls, call, writes };
}

const out = () =>
  vi
    .mocked(console.log)
    .mock.calls.map((c) => c.join(" "))
    .join("\n");
const err = () =>
  vi
    .mocked(console.error)
    .mock.calls.map((c) => c.join(" "))
    .join("\n");

beforeEach(() => {
  process.env.PARITY_STUDIO_URL = "https://studio.example/api/acme/mcp/self";
  process.env.PARITY_STUDIO_TOKEN = "t";
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.PARITY_STUDIO_URL;
  delete process.env.PARITY_STUDIO_TOKEN;
  vi.restoreAllMocks();
});

describe("listTasks / findTask", () => {
  it("resposta sem lista de items falha — 'nada para fazer' e a resposta que ninguem pode receber por engano", async () => {
    const call: ToolCaller = async <T>() => ({ repos: [] }) as T;
    await expect(listTasks({ url: "u", token: "t" }, call)).rejects.toThrow(/no items list/);
  });

  it("acha por numero (#471 ou 471) ou por id", () => {
    const items = [task(471, "todo"), task(12, "todo")];
    expect(findTask(items, "#471")?.id).toBe("board_471");
    expect(findTask(items, "12")?.id).toBe("board_12");
    expect(findTask(items, "board_12")?.keySeq).toBe("12");
    expect(findTask(items, "#999")).toBeUndefined();
  });
});

describe("studio tasks", () => {
  const items = [
    task(1, "todo", { priority: "low" }),
    task(2, "done"),
    task(3, "archived"),
    task(4, "in_review", { priority: "urgent", type: "feature" }),
    task(5, "merged"),
    task(6, "todo", { priority: "urgent", repo: "acme/other" }),
  ];

  it("esconde done/archived/merged e diz quantos escondeu; mais urgente primeiro", async () => {
    const { call } = board(items);
    expect(await studioTasksCommand({ json: true }, call)).toBe(0);
    const res = JSON.parse(out());
    expect(res.total).toBe(6);
    expect(res.tasks.map((t: StudioTask) => t.keySeq)).toEqual(["4", "6", "1"]);
  });

  it("--status, --repo, --type e --search filtram", async () => {
    const { call } = board(items);
    await studioTasksCommand({ status: "done,merged", json: true }, call);
    expect(JSON.parse(out()).tasks.map((t: StudioTask) => t.keySeq)).toEqual(["2", "5"]);
    vi.mocked(console.log).mockClear();
    await studioTasksCommand({ repo: "acme/other", json: true }, call);
    expect(JSON.parse(out()).tasks.map((t: StudioTask) => t.keySeq)).toEqual(["6"]);
    vi.mocked(console.log).mockClear();
    await studioTasksCommand({ type: "feature", search: "TASK 4", json: true }, call);
    expect(JSON.parse(out()).tasks.map((t: StudioTask) => t.keySeq)).toEqual(["4"]);
  });

  it("sem Studio configurado nao chama nada", async () => {
    delete process.env.PARITY_STUDIO_TOKEN;
    // No CLI session either: point the session lookup at a directory that cannot exist.
    process.env.DECOCMS_HOME = "/nonexistent/parity-test-deco-home";
    const { calls, call } = board(items);
    expect(await studioTasksCommand({}, call)).toBe(1);
    expect(calls).toHaveLength(0);
    delete process.env.DECOCMS_HOME;
  });
});

describe("studio show", () => {
  it("mostra descricao, PRs e so os comentarios abertos", async () => {
    const { call } = board([task(7, "todo", { description: "do the thing" })]);
    expect(await studioShowCommand({ task: "#7" }, call)).toBe(0);
    expect(out()).toContain("do the thing");
    expect(out()).toContain("merged");
    expect(out()).toContain("open one");
    expect(out()).not.toContain("resolved one");
  });

  it("PRs indisponiveis nao escondem a task", async () => {
    const { call } = board([task(7, "todo")], { prsFail: true });
    expect(await studioShowCommand({ task: "7" }, call)).toBe(0);
    expect(out()).toContain("could not read linked PRs");
  });

  it("task inexistente falha dizendo como listar", async () => {
    const { call } = board([task(7, "todo")]);
    expect(await studioShowCommand({ task: "#8" }, call)).toBe(1);
    expect(err()).toContain("parity studio tasks");
  });
});

describe("studio take", () => {
  it("dry run nao escreve nada", async () => {
    const { call, writes } = board([task(7, "todo")]);
    expect(await studioTakeCommand({ task: "7", by: "Ana" }, call)).toBe(0);
    expect(writes()).toHaveLength(0);
    expect(out()).toContain("todo → in_progress");
  });

  it("--yes move para in_progress e comenta quem pegou, com o prefixo do parity", async () => {
    const { call, writes } = board([task(7, "todo")]);
    expect(await studioTakeCommand({ task: "7", by: "Ana", yes: true }, call)).toBe(0);
    expect(writes()).toEqual([
      { name: "TASK_BOARD_ITEM_UPDATE", args: { id: "board_7", status: "in_progress" } },
      {
        name: "TASK_BOARD_COMMENT_CREATE",
        args: { taskBoardItemId: "board_7", body: "[parity] taken by Ana" },
      },
    ]);
  });

  it("recusa uma task que ja saiu de todo — alguem pode estar nela", async () => {
    const { call, writes } = board([task(7, "in_review")]);
    expect(await studioTakeCommand({ task: "7", yes: true }, call)).toBe(1);
    expect(writes()).toHaveLength(0);
    expect(await studioTakeCommand({ task: "7", yes: true, force: true, by: "Ana" }, call)).toBe(0);
    expect(writes()).toHaveLength(2);
  });

  it("recusa cair numa coluna com automacao — dispararia o agente do board", async () => {
    const { call, writes } = board([task(7, "todo")], { automations: ["in_progress"] });
    expect(await studioTakeCommand({ task: "7", yes: true }, call)).toBe(1);
    expect(writes()).toHaveLength(0);
    expect(err()).toContain("--allow-automation");
    expect(
      await studioTakeCommand({ task: "7", yes: true, allowAutomation: true, by: "Ana" }, call),
    ).toBe(0);
    expect(writes()).toHaveLength(2);
  });
});

describe("studio move", () => {
  it("recusa coluna que o board nao tem", async () => {
    const { call, writes } = board([task(7, "todo")]);
    expect(await studioMoveCommand({ task: "7", to: "banana", yes: true }, call)).toBe(1);
    expect(writes()).toHaveLength(0);
  });

  it("move, e comenta o porque quando pedido", async () => {
    const { call, writes } = board([task(7, "in_progress")]);
    expect(
      await studioMoveCommand(
        { task: "7", to: "in_review", comment: "PR #9 open", yes: true },
        call,
      ),
    ).toBe(0);
    expect(writes().map((w) => w.name)).toEqual([
      "TASK_BOARD_ITEM_UPDATE",
      "TASK_BOARD_COMMENT_CREATE",
    ]);
  });

  it("ja esta na coluna: nao escreve", async () => {
    const { call, writes } = board([task(7, "done")]);
    expect(await studioMoveCommand({ task: "7", to: "done", yes: true }, call)).toBe(0);
    expect(writes()).toHaveLength(0);
  });
});

describe("studio comment", () => {
  it("dry run por padrao; --yes posta com prefixo", async () => {
    const { call, writes } = board([task(7, "todo")]);
    expect(await studioCommentCommand({ task: "7", body: "oi" }, call)).toBe(0);
    expect(writes()).toHaveLength(0);
    expect(await studioCommentCommand({ task: "7", body: "oi", yes: true }, call)).toBe(0);
    expect(writes()[0]?.args.body).toBe("[parity] oi");
  });

  it("corpo vazio falha antes de qualquer chamada", async () => {
    const { calls, call } = board([task(7, "todo")]);
    expect(await studioCommentCommand({ task: "7", body: "  ", yes: true }, call)).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

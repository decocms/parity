import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerCommands } from "../src/register.ts";

/** Every leaf command, as the path a user types: `schema push`, `media scan`, … */
function leaves(cmd: Command, prefix: string[] = []): string[] {
  return cmd.commands.flatMap((c) =>
    c.commands.length > 0 ? leaves(c, [...prefix, c.name()]) : [[...prefix, c.name()].join(" ")],
  );
}

describe("registerCommands", () => {
  const tree = registerCommands(new Command("vtex-cms"));
  const all = leaves(tree);

  it("monta a arvore inteira", () => {
    // Floor first: an empty tree would pass every per-command check below.
    expect(all.length).toBeGreaterThanOrEqual(27);
    expect(all).toEqual(
      expect.arrayContaining([
        "login",
        "whoami",
        "export",
        "stores",
        "status",
        "log",
        "locales",
        "schema ls",
        "import",
        "open",
        "branch ls",
        "branch create",
        "branch rm",
        "branch validate",
        "doctor",
        "schema push",
        "ls",
        "pull",
        "diff",
        "push",
        "create",
        "rename",
        "rm",
        "undo",
        "restore",
        "media scan",
        "media rehost",
      ]),
    );
  });

  it("todo comando explica o que faz — o agente escolhe pelo --help", () => {
    const walk = (c: Command): Command[] => c.commands.flatMap((x) => [x, ...walk(x)]);
    const cmds = walk(tree);
    expect(cmds.length).toBeGreaterThan(all.length);
    for (const c of cmds) expect(c.description(), c.name()).not.toBe("");
  });

  it("nenhuma escrita commita por padrao — --yes existe em toda escrita", () => {
    const writes = [
      "push",
      "create",
      "rename",
      "rm",
      "undo",
      "restore",
      "schema push",
      "media rehost",
    ];
    const find = (path: string) =>
      path
        .split(" ")
        .reduce<Command | undefined>((c, n) => c?.commands.find((x) => x.name() === n), tree);
    for (const w of writes) {
      const cmd = find(w);
      expect(cmd, w).toBeDefined();
      expect(
        cmd?.options.map((o) => o.long),
        w,
      ).toContain("--yes");
    }
  });
});

describe("createProgram — flags reach the command that declares them", () => {
  it("`--version` de um subcomando nao e engolido pelo --version da CLI", async () => {
    vi.resetModules();
    const schemaPushCommand = vi.fn(async () => 0);
    const pullCommand = vi.fn(async () => 0);
    vi.doMock("../src/commands/schema.ts", () => ({ schemaPushCommand, doctorCommand: vi.fn() }));
    vi.doMock("../src/commands/entries.ts", async (orig) => ({
      ...(await orig<typeof import("../src/commands/entries.ts")>()),
      pullCommand,
    }));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { createProgram } = await import("../src/register.ts");
      await createProgram("0.0.0-test").parseAsync(["schema", "push", "--version", "1.2.0"], {
        from: "user",
      });
      await createProgram("0.0.0-test").parseAsync(
        [
          "pull",
          "--content-type",
          "home",
          "--entry",
          "e1",
          "--branch",
          "main",
          "--version-id",
          "v1",
        ],
        { from: "user" },
      );
    } finally {
      exit.mockRestore();
      log.mockRestore();
      vi.doUnmock("../src/commands/schema.ts");
      vi.doUnmock("../src/commands/entries.ts");
    }
    expect(schemaPushCommand).toHaveBeenCalledWith(expect.objectContaining({ version: "1.2.0" }));
    expect(pullCommand).toHaveBeenCalledWith(expect.objectContaining({ version: "v1" }));
  });
});

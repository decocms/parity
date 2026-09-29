import { Command } from "commander";
import { describe, expect, it } from "vitest";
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
    expect(all.length).toBeGreaterThanOrEqual(22);
    expect(all).toEqual(
      expect.arrayContaining([
        "login",
        "whoami",
        "export",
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

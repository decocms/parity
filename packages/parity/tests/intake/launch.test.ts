import { existsSync, readFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { at, figKiwi, g, pi, solid, zip } from "../design/fixture.ts";
import { type Exec, cloneUrl, launchMigration, planLaunch, slugFor } from "../../src/intake/launch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const intake = {
  site: { prodUrl: "https://www.acme.com.br", brand: "Acme Store" },
  source: { repo: "acme/store" },
  target: { id: "tanstack-deco", repo: "acme/new-store" },
};
const IDLE = "\n\n────────────────\n❯ \n────────────────\n  ⏵⏵ accept edits on";

/** A fake tmux/git: records every command; `screen` is what capture-pane returns. */
function fake(opts: { sessionExists?: boolean; screen?: string; existing?: string[] } = {}) {
  const calls: string[][] = [];
  const envs: Array<Record<string, string | undefined> | undefined> = [];
  const exec: Exec = {
    run(cmd, _cwd, _input, env) {
      calls.push(cmd);
      envs.push(env);
      if (cmd[1] === "has-session") return { status: opts.sessionExists ? 0 : 1, stdout: "" };
      if (cmd[1] === "capture-pane") return { status: 0, stdout: opts.screen ?? IDLE };
      if (cmd[1] === "display-message") return { status: 0, stdout: "2 3\n" };
      return { status: 0, stdout: "" };
    },
    exists: (p) => (opts.existing ?? []).includes(p),
  };
  return { exec, calls, envs };
}

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir();
  process.env.PARITY_LAUNCH_POLL_MS = "1";
  process.env.PARITY_LAUNCH_WAIT_MS = "300";
});
afterEach(() => {
  tmp.cleanup();
  delete process.env.PARITY_LAUNCH_POLL_MS;
  delete process.env.PARITY_LAUNCH_WAIT_MS;
});

const opts = (extra = {}) => ({ intake, root: tmp.path, pluginDir: "/plugin", ...extra });

describe("planLaunch (what --dry-run prints)", () => {
  it("lays out source/target, a read-only source, and the claude command", () => {
    const p = planLaunch(opts(), fake().exec);
    expect(p.slug).toBe("acme-store");
    expect(p.session).toBe("migration-acme-store");
    const cmds = p.steps.map((s) => s.cmd.join(" "));
    expect(cmds).toContain(`git clone https://github.com/acme/store.git ${p.sourceDir}`);
    expect(cmds).toContain(`git -C ${p.sourceDir} remote set-url --push origin no_push`);
    expect(cmds).toContain(`git clone https://github.com/acme/new-store.git ${p.targetDir}`);
    const tmux = p.steps.find((s) => s.cmd[1] === "new-session")?.cmd as string[];
    expect(tmux.slice(0, 7)).toEqual(["tmux", "new-session", "-d", "-s", "migration-acme-store", "-c", p.targetDir]);
    expect(tmux[7]).toBe(`claude --model opus --permission-mode auto --add-dir ${p.dir} --add-dir /plugin`);
    expect(p.intake.source?.dir).toBe(p.sourceDir);
    expect(p.intake.target?.dir).toBe(p.targetDir);
  });

  it("no target repo: init an empty tree (repo-setup creates the remote); no source repo: no clone", () => {
    const p = planLaunch(opts({ intake: { site: intake.site } }), fake().exec);
    const cmds = p.steps.map((s) => s.cmd.join(" "));
    expect(cmds.some((c) => c.startsWith("git init"))).toBe(true);
    expect(cmds.some((c) => c.includes("clone"))).toBe(false);
    expect(p.intake.source?.dir).toBeUndefined();
  });

  it("for the hub to conduct: the folders, the clones and the intake, and no terminal session at all", async () => {
    const f = fake();
    const r = await launchMigration(opts({ conductor: "hub", env: { ANTHROPIC_API_KEY: "sk-x" } }), f.exec);
    expect(r.migrate).toBe("hub");
    expect(r.plan.steps.length).toBeGreaterThanOrEqual(4);
    const tmux = f.calls.filter((c) => c[0] === "tmux" && c[1] !== "has-session");
    expect(tmux).toEqual([]);
    expect(f.calls.some((c) => c.join(" ").includes("/parity:migrate"))).toBe(false);
    expect(existsSync(join(r.plan.targetDir, ".parity", "intake.json"))).toBe(true);
  });

  it("for the hub to conduct, a tmux session of the same name is no obstacle: tmux is never asked (#907)", () => {
    const f = fake({ sessionExists: true });
    expect(planLaunch(opts({ conductor: "hub", pluginDir: undefined }), f.exec).slug).toBe("acme-store");
    expect(f.calls.filter((c) => c[0] === "tmux")).toEqual([]);
  });

  it("refuses when the folder or the session exists", () => {
    const dir = join(tmp.path, "acme-store");
    expect(() => planLaunch(opts(), fake({ existing: [dir] }).exec)).toThrow("already exists");
    expect(() => planLaunch(opts(), fake({ sessionExists: true }).exec)).toThrow("session migration-acme-store");
  });

  it("refuses an invalid intake", () => {
    expect(() => planLaunch(opts({ intake: { site: {} } }), fake().exec)).toThrow("invalid intake");
  });

  it("--confirm-as stamps confirmedBy; without it nothing is invented", () => {
    const now = () => new Date("2026-11-18T10:00:00Z");
    expect(planLaunch(opts({ confirmAs: "jonas", now }), fake().exec).intake.autonomy?.confirmedBy).toEqual({
      who: "jonas",
      at: "2026-11-18T10:00:00.000Z",
    });
    expect(planLaunch(opts(), fake().exec).intake.autonomy?.confirmedBy).toBeUndefined();
  });

  it("slug and clone url helpers", () => {
    expect(slugFor({ site: { prodUrl: "https://www.loja.com.br/x" } })).toBe("loja-com-br");
    expect(slugFor(intake as never, "Custom Name!")).toBe("custom-name");
    expect(() => slugFor(intake as never, "!!!")).toThrow("--name");
    expect(cloneUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
    expect(cloneUrl("a/b")).toBe("https://github.com/a/b.git");
  });
});

describe("launchMigration", () => {
  it("writes the intake and types /parity:migrate into an idle pane, in order", async () => {
    const f = fake();
    const r = await launchMigration(opts(), f.exec);
    expect(r.migrate).toBe("sent");
    const file = join(r.plan.targetDir, ".parity", "intake.json");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).target.dir).toBe(r.plan.targetDir);
    const order = f.calls.map((c) => c[1]);
    // Launched from the hub's chat it is still a plugin session of its own, not one of the hub's.
    const tmux = f.envs[order.indexOf("new-session")];
    expect(tmux).toEqual({ PARITY_HUB_SESSION: undefined });
    expect(Object.keys(tmux ?? {})).toHaveLength(1);
    expect(order.indexOf("new-session")).toBeLessThan(order.indexOf("send-keys"));
    expect(f.calls.at(-1)).toEqual(["tmux", "send-keys", "-t", "migration-acme-store", "Enter"]);
  });

  it("never types into a dialog or a busy pane; the session stays up", async () => {
    const trust = readFileSync(join(__dirname, "..", "plugin", "fixtures", "panes", "trust-dialog.txt"), "utf8");
    const dialog = fake({ screen: trust });
    expect((await launchMigration(opts(), dialog.exec)).migrate).toBe("dialog-open");
    expect(dialog.calls.some((c) => c[1] === "send-keys")).toBe(false);
    const busy = fake({ screen: "working… (12s · esc to interrupt)" });
    expect((await launchMigration(opts({ name: "b2" }), busy.exec)).migrate).toBe("pane-not-idle");
    expect(busy.calls.some((c) => c[1] === "send-keys")).toBe(false);
  });

  it("a failing clone aborts before any session starts", async () => {
    const f = fake();
    const failing: Exec = { ...f.exec, run: (c) => (c[1] === "clone" ? { status: 128, stdout: "" } : f.exec.run(c)) };
    await expect(launchMigration(opts(), failing)).rejects.toThrow("clone the source failed");
    expect(f.calls.some((c) => c[1] === "new-session")).toBe(false);
  });
});

describe("design source", () => {
  const fig = () =>
    zip({
      "canvas.fig": figKiwi([
        { guid: g(0), type: "DOCUMENT" },
        { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Pages" },
        { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Home", size: { x: 40, y: 20 }, transform: at(0, 0), fillPaints: [solid(1, 1, 1)] },
      ]),
    });
  const stage = () => {
    const file = join(tmp.path, "staged.fig");
    writeFileSync(file, fig());
    return file;
  };
  const di = (file: string) => ({ site: { brand: "Acme Store" }, source: { design: { file } } });

  it("planLaunch: slug from the brand, an import step, no clone, the intake points at the imported copy", () => {
    const file = stage();
    const p = planLaunch(opts({ intake: di(file) }), fake({ existing: [file] }).exec);
    expect(p.slug).toBe("acme-store");
    expect(p.steps.map((s) => s.cmd[0])).toContain("design-import");
    expect(p.steps.some((s) => s.cmd.includes("clone"))).toBe(false);
    expect(p.intake.source?.design?.file).toBe(join(p.targetDir, ".parity", "design", "source.fig"));
  });

  it("no brand and no prodUrl: refuses to invent a slug", () => {
    const file = stage();
    expect(() => planLaunch(opts({ intake: { site: {}, source: { design: { file } } } }), fake({ existing: [file] }).exec)).toThrow("--name");
  });

  it("a staged file that is not there is refused before anything runs", () => {
    expect(() => planLaunch(opts({ intake: di("/nope/x.fig") }), fake().exec)).toThrow("not found");
  });

  it("launchMigration imports the .fig into <target>/.parity/design/", async () => {
    const file = stage();
    const r = await launchMigration(opts({ intake: di(file) }), fake({ existing: [file] }).exec);
    const d = join(r.plan.targetDir, ".parity", "design");
    expect(existsSync(join(d, "source.fig"))).toBe(true);
    expect(JSON.parse(readFileSync(join(d, "index.json"), "utf8")).pages[0].frames).toHaveLength(1);
  });

  it("a file that is not a .fig fails the launch", async () => {
    const file = join(tmp.path, "bad.fig");
    writeFileSync(file, "not a fig");
    await expect(launchMigration(opts({ intake: di(file) }), fake({ existing: [file] }).exec)).rejects.toThrow("import the design");
    // The person fixes the file and tries again: the folder of the failed launch would refuse them.
    expect(existsSync(join(tmp.path, "acme-store"))).toBe(false);
  });
});

describe("a launch on a given credential", () => {
  const KEY = "sk-ant-api03-RECOGNIZABLE";
  const env = { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: undefined, PARITY_HUB_URL: undefined };

  it("hands it to tmux over stdin: never in a command, the plan or the disk", async () => {
    const { exec, calls } = fake();
    const inputs: string[] = [];
    const spy: Exec = { ...exec, run: (cmd, cwd, input) => {
      if (input) inputs.push(input);
      return exec.run(cmd, cwd);
    } };
    const r = await launchMigration(opts({ env }), spy);
    expect(r.migrate).toBe("sent");
    expect(calls).toContainEqual(["tmux", "start-server", ";", "source-file", "-"]);
    expect(calls.some((c) => c[1] === "new-session")).toBe(false);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatch(new RegExp(`^new-session -e ANTHROPIC_API_KEY=${KEY} -d -s migration-acme-store -c `));
    // What would win over the key is unset, and the machine's own login cannot be the answer to a prompt.
    expect(inputs[0]).toContain("env -u CLAUDE_CODE_OAUTH_TOKEN -u PARITY_HUB_URL claude");
    expect(inputs[0]).toContain("apiKeyHelper");
    expect(JSON.stringify([calls, r.plan])).not.toContain(KEY);
    expect(readFileSync(join(r.plan.targetDir, ".parity", "intake.json"), "utf8")).not.toContain(KEY);
  });

  it("the clones run on it too, and nothing else does (a tmux server keeps what it starts with)", async () => {
    const { exec } = fake();
    const got: Array<[string, Record<string, string | undefined> | undefined]> = [];
    const spy: Exec = { ...exec, run: (cmd, cwd, input, e) => {
      got.push([cmd.slice(0, 2).join(" "), e]);
      return exec.run(cmd, cwd);
    } };
    const org = { ...env, GH_TOKEN: "github_pat_RECOGNIZABLE", SSH_AUTH_SOCK: undefined };
    await launchMigration(opts({ env: org }), spy);
    const clones = got.filter(([c]) => c === "git clone");
    expect(clones).toHaveLength(2); // source and target: the assertion below compares something
    for (const [, e] of clones) {
      expect(e).toMatchObject({ ...org, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" });
      // Neither the machine's git files nor its `gh` login: an `insteadOf` or a helper per address lives there.
      // The user file is parity's own, with only the proxy, certificate and author settings (org-git.ts).
      expect(e?.GIT_CONFIG_GLOBAL).toMatch(/git-kept\.gitconfig$/);
      expect(e?.GIT_CONFIG_SYSTEM).toBe(devNull);
      expect(e?.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(e?.GH_CONFIG_DIR).toMatch(/gh-none$/);
    }
    for (const [c, e] of got) if (c !== "git clone" && c !== "git -C") expect(e, c).toBeUndefined();
  });

  it("a refused session says so without it", async () => {
    const { exec } = fake();
    const no: Exec = { ...exec, run: (cmd, cwd) => (cmd[1] === "start-server" ? { status: 1, stdout: "" } : exec.run(cmd, cwd)) };
    const e = await launchMigration(opts({ env }), no).catch((x: Error) => x);
    expect((e as Error).message).toContain("start the tmux session failed");
    expect((e as Error).message).not.toContain(KEY);
  });

  it("without one, the command is the one it always was", () => {
    const p = planLaunch(opts(), fake().exec);
    expect(JSON.stringify(p.steps)).not.toMatch(/apiKeyHelper|"env/);
  });
});

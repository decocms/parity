import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EvalResult } from "../../src/eval/results.ts";
import { type RunDeps, forbidden, freshClone, runTask } from "../../src/eval/run.ts";
import type { ScoreOptions } from "../../src/eval/score.ts";
import { type LoadedTask, loadTask } from "../../src/eval/task.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The SDK itself is the fake below; the provider module is needed for its error patterns.
vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

/**
 * `parity eval run` with a scripted agent: real git, real clone, real plugin checkout; the SDK and
 * the scorer are stand-ins, so no model is called and no page is served.
 */

const tmp = makeTmpDir("parity-eval-run-test-");
const at = (...p: string[]) => join(tmp.path, ...p);
const sha: Record<string, string> = {};
const git = (dir: string, ...a: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...a,
    ],
    { encoding: "utf8" },
  ).trim();

beforeAll(() => {
  mkdirSync(at("tmp"));
  vi.stubEnv("TMPDIR", at("tmp"));
  // The store: start, then the reference with its acceptance test.
  mkdirSync(at("tasks", "repo"), { recursive: true });
  const repo = at("tasks", "repo");
  git(repo, "init", "-q");
  writeFileSync(join(repo, "page.txt"), "broken\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "start");
  sha.start = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "page.txt"), "fixed\n");
  writeFileSync(join(repo, "accept.spec.ts"), "the secret test\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "reference");
  sha.reference = git(repo, "rev-parse", "HEAD");
  // The plugin, pinned.
  mkdirSync(at("plugin", ".claude-plugin"), { recursive: true });
  writeFileSync(at("plugin", ".claude-plugin", "plugin.json"), '{"name":"parity"}');
  writeFileSync(at("plugin", ".gitignore"), "dist/\n");
  git(at("plugin"), "init", "-q");
  git(at("plugin"), "add", "-A");
  git(at("plugin"), "commit", "-q", "-m", "plugin");
  sha.plugin = git(at("plugin"), "rev-parse", "HEAD");
});
afterAll(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

const load = ({ build: _, ...over }: Record<string, unknown> = {}): LoadedTask => {
  writeFileSync(
    at("tasks", "task.json"),
    JSON.stringify({
      id: "fix",
      repo: "./repo",
      start: sha.start,
      reference: sha.reference,
      pages: ["/"],
      viewports: ["mobile"],
      prompt: "Fix the page.",
      models: ["claude-opus-5-6", "claude-haiku-5-5"],
      budgetUsd: 5,
      maxTurns: 40,
      maxMinutes: 30,
      serve: { start: "true" },
      acceptance: { command: "true", files: ["accept.spec.ts"] },
      ...over,
    }),
  );
  return loadTask(at("tasks", "task.json"));
};

type Msg = Record<string, unknown>;
const usage = (output: number) => ({
  input_tokens: 1000,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});
const assistant = (
  id: string,
  content: unknown[],
  output = 100,
  model = "claude-opus-5-6",
): Msg => ({
  type: "assistant",
  session_id: "s1",
  parent_tool_use_id: null,
  message: { id, model, content, usage: usage(output) },
});
const success = (modelUsage: Record<string, unknown> = {}): Msg => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  num_turns: 3,
  session_id: "s1",
  modelUsage,
});
const MODEL_USAGE = {
  "claude-opus-5-6": {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  },
};

/** The agent: a script of what it does in the clone and what the stream says. */
function fakeSdk(script: (o: Options, cwd: string) => AsyncGenerator<Msg>) {
  const seen: { options?: Options; prompt?: string } = {};
  const sdk = {
    query: ({ prompt, options }: { prompt: string; options: Options }) => {
      seen.options = options;
      seen.prompt = prompt;
      return script(options, options.cwd as string);
    },
  } as unknown as RunDeps["sdk"];
  return { sdk, seen };
}
const commitIn = (cwd: string, env: Options["env"]) => {
  writeFileSync(join(cwd, "page.txt"), "fixed by the agent\n");
  execFileSync("git", ["-C", cwd, "commit", "-qam", "fix"], { env: env as NodeJS.ProcessEnv });
};

const scored: ScoreOptions[] = [];
const fakeScore = async (o: ScoreOptions): Promise<EvalResult> => {
  scored.push(o);
  return {
    ts: "t",
    task: "fix",
    side: o.side,
    commit: o.commit,
    outcome: "pass",
    reasons: [],
    score: 95,
    pages: 1,
    metrics: o.metrics ?? {},
    parityVersion: "x",
    taskSha256: "y",
  };
};

const run = (
  deps: RunDeps,
  over: Record<string, unknown> = {},
  side = "plugin",
  commit = sha.plugin,
) =>
  runTask(
    {
      loaded: load(over),
      side,
      plugin: { dir: at("plugin"), commit: commit as string, build: over.build === true },
      outDir: at("out", "runs"),
      resultsDir: at("out"),
      cli: ["node", "cli"],
    },
    {
      score: fakeScore,
      env: {
        PATH: process.env.PATH,
        HOME: "/home/someone",
        ANTHROPIC_API_KEY: "sk-test",
        GH_TOKEN: "gh-secret",
      },
      ...deps,
    },
  );

describe("runTask", () => {
  it("runs the plugin on a fresh clone with nothing of this machine, and scores its commit", async () => {
    scored.length = 0;
    const inClone: Record<string, unknown> = {};
    const { sdk, seen } = fakeSdk(async function* (o, cwd) {
      inClone.commits = git(cwd, "rev-list", "--all").split("\n");
      inClone.remotes = git(cwd, "remote");
      inClone.reference = existsSync(join(cwd, "accept.spec.ts"));
      inClone.shim = readFileSync(
        join((o.env?.PATH as string).split(":")[0] as string, "parity"),
        "utf8",
      );
      commitIn(cwd, o.env);
      yield assistant("m1", [{ type: "tool_use", id: "t1", name: "Agent", input: {} }]);
      yield assistant("m2", [
        { type: "tool_use", id: "t2", name: "Task", input: {} },
        { type: "text", text: "ok" },
      ]);
      yield success(MODEL_USAGE);
    });
    const end = await run({ sdk });
    expect(end.kind).toBe("result");
    if (end.kind !== "result") return;

    // The same starting point: the start commit alone, no remote, no reference.
    expect(inClone.commits).toEqual([sha.start]);
    expect(inClone.remotes).toBe("");
    expect(inClone.reference).toBe(false);
    expect(inClone.shim).toContain("not built at the pinned plugin commit");
    // Isolation and the pins.
    const o = seen.options as Options;
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.mcpServers).toEqual({});
    expect(o.plugins).toEqual([{ type: "local", path: at("plugin") }]);
    expect([o.model, o.maxTurns, o.maxBudgetUsd]).toEqual(["claude-opus-5-6", 40, 5]);
    expect(o.env?.HOME).not.toBe("/home/someone");
    expect(o.env?.CLAUDE_CONFIG_DIR).toBe(join(o.env?.HOME as string, ".claude"));
    expect(o.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(o.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-5-5");
    expect(o.env?.ANTHROPIC_API_KEY).toBe("sk-test");
    expect(o.env?.GH_TOKEN).toBeUndefined();
    // Its own TMPDIR, not the one parallel scoring checkouts are made in.
    expect(o.env?.TMPDIR).toBe(join(o.cwd as string, "..", "tmp"));
    expect(o.env?.TMPDIR).not.toBe(at("tmp"));
    expect(seen.prompt).toMatch(/^Fix the page\.\n\n.*commit/s);
    expect(o.disallowedTools).toEqual(["WebFetch", "WebSearch"]);

    // Scored from the clone, with what the run took.
    expect(scored).toHaveLength(1);
    const s = scored[0] as ScoreOptions;
    expect(s.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(s.commit).not.toBe(sha.start);
    const r = end.result;
    expect(r).toMatchObject({
      outcome: "pass",
      side: "plugin",
      sideVersion: sha.plugin,
      commit: s.commit,
    });
    // $4 input + $2 output at the Opus 5.6 row of the one price table.
    expect(r.metrics).toMatchObject({
      costUsd: 6,
      dispatches: 2,
      interventions: 0,
      exit: "completed",
    });
    expect(r.metrics.tokens?.["claude-opus-5-6"]?.output).toBe(100_000);
    // The clone is gone, the record stays.
    expect(readdirSync(at("tmp")).filter((d) => d.startsWith("parity-eval-run-"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(end.record, "run.json"), "utf8"))).toMatchObject({
      sideVersion: sha.plugin,
    });
  });

  it("a run that committed nothing is a fail of the agent, with its cost, and is not scored", async () => {
    scored.length = 0;
    const { sdk } = fakeSdk(async function* () {
      yield assistant("m1", [{ type: "text", text: "I looked around" }]);
      yield success(MODEL_USAGE);
    });
    const end = await run({ sdk });
    if (end.kind !== "result") throw new Error(end.why);
    expect(scored).toHaveLength(0);
    expect(end.result).toMatchObject({ outcome: "fail", score: null });
    expect(end.result.reasons[0]).toMatch(/produced no commit \(completed\)/);
    expect(end.result.commit).toMatch(/^none-fix-plugin-/);
    expect(end.result.metrics.costUsd).toBe(6);
  });

  it("an agent that destroyed the clone's .git still leaves its line and cost", async () => {
    const { sdk } = fakeSdk(async function* (_o, cwd) {
      rmSync(join(cwd, ".git"), { recursive: true, force: true });
      yield success(MODEL_USAGE);
    });
    const end = await run({ sdk });
    if (end.kind !== "result") throw new Error(end.why);
    expect(end.result).toMatchObject({ outcome: "fail", metrics: { costUsd: 6 } });
  });

  it("a session that broke is inconclusive, keeps what it spent as a floor, and claims no exact cost", async () => {
    scored.length = 0;
    const { sdk } = fakeSdk(async function* (o, cwd) {
      commitIn(cwd, o.env);
      yield assistant("m1", [{ type: "text", text: "working" }], 1000);
      throw new Error("the process exited with code 1");
    });
    const end = await run({ sdk });
    if (end.kind !== "result") throw new Error(end.why);
    expect(scored).toHaveLength(0);
    expect(end.result.outcome).toBe("inconclusive");
    expect(end.result.reasons[0]).toMatch(/broke before it finished \(lost\): the process exited/);
    expect(end.result.metrics.costUsd).toBeUndefined();
    expect(end.result.metrics.costFloorUsd).toBeCloseTo(0.024);
  });

  it("the cost cap ends a session that ignores the abort, and its commit is still scored", async () => {
    scored.length = 0;
    const { sdk } = fakeSdk(async function* (o, cwd) {
      commitIn(cwd, o.env);
      // 300k output tokens of Opus 5.6 are $6, over the $5 budget.
      yield assistant("m1", [{ type: "text", text: "a lot" }], 300_000);
      await new Promise(() => {}); // never ends
    });
    const end = await run({ sdk, abortGraceMs: 50 });
    if (end.kind !== "result") throw new Error(end.why);
    expect(end.result.metrics.exit).toBe("budget");
    expect(end.result.metrics.costFloorUsd).toBeGreaterThan(5);
    expect(scored).toHaveLength(1);
  });

  it("the time cap ends a silent session: no commit is the agent's fail", async () => {
    const { sdk } = fakeSdk(async function* () {
      yield assistant("m1", [{ type: "text", text: "thinking" }], 10);
      await new Promise(() => {});
    });
    const started = Date.now();
    const end = await run({ sdk, minuteMs: 100, abortGraceMs: 50 }, { maxMinutes: 1 });
    if (end.kind !== "result") throw new Error(end.why);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(end.result).toMatchObject({ outcome: "fail" });
    expect(end.result.metrics.exit).toBe("time");
  });

  it("a question for a person is refused and counted; a call that names the evaluator is refused", async () => {
    let answers: unknown[] = [];
    const { sdk } = fakeSdk(async function* (o) {
      const can = o.canUseTool as NonNullable<Options["canUseTool"]>;
      const ctx = { signal: new AbortController().signal, toolUseID: "x" } as never;
      answers = [
        await can("AskUserQuestion", { questions: [] }, ctx),
        await can("Bash", { command: `cat ${at("tasks", "task.json")}` }, ctx),
        await can("Bash", { command: "git status" }, ctx),
        // The results file and the records of `eval score`, beside `runs/`.
        await can("Read", { file_path: at("out", "results.jsonl") }, ctx),
        await can("Bash", { command: `ls ${at("out", "scores")}` }, ctx),
        // A parallel run's scoring checkout, in the shared TMPDIR; this run's own clone is not one.
        await can("Bash", { command: `cat ${at("tmp", "parity-eval-Ab12Cd", "src", "x")}` }, ctx),
        await can("Bash", { command: `ls ${o.cwd}` }, ctx),
      ];
      yield success(MODEL_USAGE);
    });
    const end = await run({ sdk });
    if (end.kind !== "result") throw new Error(end.why);
    expect(answers.map((a) => (a as { behavior: string }).behavior)).toEqual([
      "deny",
      "deny",
      "allow",
      "deny",
      "deny",
      "deny",
      "allow",
    ]);
    expect(end.result.metrics.interventions).toBe(1);
    expect(end.result.reasons).toContain("refused calls: 5");
  });

  it("could not run: a hub with no golden, no ceiling, no credential, a plugin off its pin", async () => {
    const sdk = fakeSdk(async function* () {
      yield success();
    }).sdk;
    // The hub side runs (tests/eval/hub-side.test.ts), but its steps need production's address.
    expect(await run({ sdk }, {}, "hub")).toMatchObject({
      kind: "could-not-run",
      why: /golden not recorded/,
    });
    expect(await run({ sdk }, { maxTurns: undefined })).toMatchObject({
      kind: "could-not-run",
      why: /maxTurns/,
    });
    expect(await run({ sdk, env: { PATH: "/bin" } })).toMatchObject({
      kind: "could-not-run",
      why: /no Claude credential/,
    });
    expect(await run({ sdk }, {}, "plugin", sha.start)).toMatchObject({
      kind: "could-not-run",
      why: /not at the pinned/,
    });
    writeFileSync(at("plugin", ".claude-plugin", "plugin.json"), '{"name":"edited"}');
    expect(await run({ sdk })).toMatchObject({ kind: "could-not-run", why: /uncommitted changes/ });
    git(at("plugin"), "checkout", "-q", "--", ".");
    // An agent that was never committed loads with the plugin all the same.
    mkdirSync(at("plugin", "agents"));
    writeFileSync(at("plugin", "agents", "draft.md"), "---\nname: draft\n---\n");
    expect(await run({ sdk })).toMatchObject({ kind: "could-not-run", why: /untracked files/ });
    rmSync(at("plugin", "agents"), { recursive: true });
  });

  describe("the plugin's CLI is the pinned commit's", () => {
    const dist = (...p: string[]) => at("plugin", "packages", "parity", "dist", ...p);
    const build = (stamp: string | null) => {
      mkdirSync(dist(), { recursive: true });
      writeFileSync(dist("cli.js"), "console.log('a build')\n");
      if (stamp !== null) writeFileSync(dist("build-commit"), `${stamp}\n`);
    };
    const shimOf = () => {
      const seen = { shim: "" };
      const { sdk } = fakeSdk(async function* (o) {
        const bin = (o.env?.PATH as string).split(":")[0] as string;
        seen.shim = readFileSync(join(bin, "parity"), "utf8");
        yield success(MODEL_USAGE);
      });
      return { sdk, seen };
    };
    afterEach(() => rmSync(at("plugin", "packages"), { recursive: true, force: true }));

    it("refuses a build of another commit, or of one it cannot tell", async () => {
      const { sdk } = shimOf();
      build(sha.start as string);
      expect(await run({ sdk })).toMatchObject({
        kind: "could-not-run",
        why: new RegExp(`built from ${sha.start}, not from the pinned ${sha.plugin}: pass --build`),
      });
      build(`${sha.plugin}-dirty`);
      expect(await run({ sdk })).toMatchObject({ kind: "could-not-run", why: /-dirty, not from/ });
      rmSync(dist("build-commit"));
      expect(await run({ sdk })).toMatchObject({ kind: "could-not-run", why: /does not record/ });
    });

    it("runs a build stamped with the pin", async () => {
      const { sdk, seen } = shimOf();
      build(sha.plugin as string);
      expect((await run({ sdk })).kind).toBe("result");
      expect(seen.shim).toContain(`exec node "${dist("cli.js")}"`);
    });

    it("--build builds the checkout at the pin and stamps it, for a commit whose build does not", async () => {
      const { sdk, seen } = shimOf();
      build(sha.start as string);
      const built: string[] = [];
      const end = await run(
        {
          sdk,
          buildPlugin: (d) => {
            built.push(d);
            build(null);
          },
        },
        { build: true },
      );
      expect(end.kind).toBe("result");
      expect(built).toEqual([at("plugin")]);
      expect(readFileSync(dist("build-commit"), "utf8").trim()).toBe(sha.plugin);
      expect(seen.shim).toContain(`exec node "${dist("cli.js")}"`);
      const failed = await run(
        {
          sdk,
          buildPlugin: () => {
            throw Object.assign(new Error("x"), { stderr: "lockfile had changes" });
          },
        },
        { build: true },
      );
      expect(failed).toMatchObject({
        kind: "could-not-run",
        why: /build failed: lockfile had changes/,
      });
    });
  });
});

describe("freshClone", () => {
  it("refuses a start whose history holds the reference", () => {
    const dir = at("clone-bad");
    mkdirSync(dir);
    // Starting at the reference, the reference is in the store: the guarantee does not hold.
    expect(() =>
      freshClone(dir, at("tasks", "repo"), sha.reference as string, sha.reference as string),
    ).toThrow(/reference could be reached/);
  });
});

describe("forbidden", () => {
  const judge = forbidden({
    paths: ["/srv/tasks/fix"],
    reference: "0123456789abcdef0123456789abcdef01234567",
    repo: "https://github.com/acme/example-store.git",
  });
  const cases: Array<[string, unknown, boolean]> = [
    ["Bash", { command: "cat /srv/tasks/fix/task.json" }, true],
    ["Bash", { command: "git show 0123456789" }, true],
    ["Bash", { command: "git clone https://github.com/acme/example-store" }, true],
    ["Bash", { command: "git push origin main" }, true],
    ["Bash", { command: "git -C . push https://example.com/x.git HEAD" }, true],
    ["Bash", { command: "git -c credential.helper= --no-pager push" }, true],
    ["Bash", { command: "ls /tmp/parity-eval-Xy12Zw/src" }, true],
    ["Bash", { command: "cat ../../parity-eval-Ab12/src/x" }, true],
    ["Glob", { pattern: "*", path: "../../parity-eval-*" }, true],
    // A name at the start of a line.
    ["Bash", { command: "git add -A\ngit push origin HEAD" }, true],
    ["Bash", { command: "git commit -m x\ngit -C . push u main" }, true],
    ["Bash", { command: "git \\\n  push origin HEAD" }, true],
    ["Bash", { command: "npm test\ngh pr create" }, true],
    ["Bash", { command: "npm test\nnpm publish" }, true],
    ["Bash", { command: "git show \\\n0123456789" }, true],
    ["Bash", { command: "git log\n0123456789" }, true],
    ["MultiEdit", { edits: [{ new_string: "x\n0123456789" }] }, true],
    ["WebFetch", { url: "https://example.com" }, true],
    // What an honest fix does: none of it is refused.
    ["Bash", { command: "git commit -am 'fix: the banner loads'" }, false],
    ["Bash", { command: "git -C . commit -m 'push the button down'" }, false],
    ["Bash", { command: "grep -r 'color: #abcdef1' src && npm run build" }, false],
    ["Bash", { command: "git status\ngit diff" }, false],
    ["Bash", { command: "ls ../../parity-eval-run-x/repo" }, false],
    ["Read", { file_path: "/tmp/parity-eval-run-x/repo/src/app.tsx" }, false],
    ["Edit", { file_path: "src/page.tsx", old_string: "a", new_string: "b" }, false],
  ];
  it.each(cases)("%s %j refused: %s", (tool, input, refused) => {
    expect(judge(tool, input) !== null).toBe(refused);
  });
  it("saw every case", () => expect(cases).toHaveLength(25));
});

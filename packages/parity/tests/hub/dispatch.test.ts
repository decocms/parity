import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentKitRoot } from "../../src/agent-kit.ts";
import { agentsCommand } from "../../src/commands/agents.ts";
import { cacheEnv, dispatch, loadAgent, stopDispatches } from "../../src/hub/dispatch.ts";
import { askPreview } from "../../src/hub/preview-ask.ts";
import { readSteps } from "../../src/steps/ledger.ts";
import { INIT, SESSION, SUCCESS, failure, fakeSdk, git, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  r.cleanup();
});

const denials = (id: string) =>
  readSteps(r.dir, id).steps.filter((s) => s.type === "permission-denied");
const remoteHas = (branch: string) => git(r.remote, "branch", "--list", branch) !== "";
const never = () => new Promise<never>(() => {});

describe("the agent's definition", () => {
  const agents = join(import.meta.dirname, "../../../../agents");
  it("loads every agent of the repo with a prompt and a tool list", () => {
    const names = readdirSync(agents).filter((f) => f.endsWith(".md"));
    expect(names.length).toBeGreaterThan(15);
    for (const n of names) {
      const a = loadAgent(n.slice(0, -3));
      expect(a.tools.length, n).toBeGreaterThan(0);
      expect(a.prompt.length, n).toBeGreaterThan(100);
    }
  });
  it("says where it looked when there is none, and takes no path for a name", () => {
    expect(() => loadAgent("nobody")).toThrow(/looked for .*agents\/nobody\.md/);
    expect(() => loadAgent("../README")).toThrow(/not an agent name/);
    writeFileSync(join(r.dir, "bare.md"), "---\nname: bare\n---\nDo it.\n");
    expect(() => loadAgent("bare", r.dir)).toThrow(/tools/);
  });
});

describe("what the SDK is given", () => {
  it("isolates the agent: its tools only, no settings, an explicit environment", async () => {
    vi.stubEnv("GITHUB_TOKEN", "x");
    vi.stubEnv("ACME_SECRET", "x");
    vi.stubEnv("ANTHROPIC_API_KEY", "x");
    const sdk = fakeSdk([INIT, success()]);
    const out = await dispatch(
      r.input({ env: { EXTRA: "1", PARITY_DISPATCH_ID: "forged" }, effort: "low" }),
      sdk.deps,
    );
    const o = sdk.seen[0]?.options;
    expect(o).toMatchObject({
      cwd: r.work,
      maxTurns: 20,
      maxBudgetUsd: 2,
      effort: "low",
      model: "sonnet",
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: "default",
    });
    expect(o?.tools).toEqual(["Bash", "Read", "Write", "Edit", "Grep", "Glob", "Agent"]);
    // Naming a tool there approves it before anybody is asked.
    expect(o?.allowedTools).toBeUndefined();
    expect(o?.allowDangerouslySkipPermissions).toBeUndefined();
    expect(o?.hooks?.PreToolUse?.[0]).toMatchObject({ onFailure: "block" });
    expect(o?.hooks?.PreToolUse?.[0]?.matcher).toBeUndefined();
    expect(String(o?.systemPrompt)).toContain("# fixer");
    expect(String(o?.systemPrompt)).toContain("git push origin HEAD:refs/heads/fix/7-menu");
    // The prompt names knowledge by plugin-relative paths; the worktree is the target's, so the
    // dispatch says where they resolve, and they do.
    const kit = agentKitRoot();
    expect(String(o?.systemPrompt)).toContain(`${kit}/skills/knowledge-map/SKILL.md`);
    expect(String(o?.systemPrompt)).toMatch(/`skills\/knowledge-map\/SKILL\.md`/);
    expect(existsSync(join(kit, "skills/knowledge-map/SKILL.md"))).toBe(true);
    expect(Object.keys(o?.agents ?? {})).toEqual(["runner", "parity:runner"]);
    expect(o?.env).toMatchObject({ PARITY_AGENT: "fixer", EXTRA: "1", ANTHROPIC_API_KEY: "x" });
    // What its commands write to events.jsonl names this dispatch, and only the hub names it.
    expect(o?.env?.PARITY_DISPATCH_ID).toBe(out.dispatchId);
    expect(o?.env?.PATH).toBe(process.env.PATH);
    // What the agent edits under node_modules stays in its own worktree (#844).
    expect(o?.env).toMatchObject({ npm_config_package_import_method: "clone-or-copy" });
    if (process.platform !== "darwin") expect(o?.env?.BUN_OPTIONS).toBe("--backend=copyfile");
    expect(o?.env).not.toHaveProperty("GITHUB_TOKEN");
    expect(o?.env).not.toHaveProperty("ACME_SECRET");
    expect(existsSync(String(o?.env?.TMPDIR))).toBe(false); // gone with the dispatch
    // Where zsh writes a here-document: inside what the sandbox lets the agent write.
    expect(o?.env?.TMPPREFIX).toBe(join(String(o?.env?.TMPDIR), "zsh"));
  });
  it("scrubs the model credential from the agent's shell everywhere but behind the model relay", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "x");
    const org = () => ({ label: "org", env: { ANTHROPIC_API_KEY: "the-orgs" } });
    const relay = () => ({
      label: "container",
      env: { ANTHROPIC_BASE_URL: "http://10.231.7.1:4000", ANTHROPIC_AUTH_TOKEN: "t" },
    });
    // Every dispatch that holds a key: the machine's, an organization's, and one handed a relay token without the flag.
    const scrubbed = [{}, { credential: org }, { credential: relay }];
    expect(scrubbed).toHaveLength(3);
    for (const over of scrubbed) {
      const sdk = fakeSdk([INIT, success()]);
      await dispatch(r.input(over), sdk.deps);
      expect(sdk.seen[0]?.options.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    }
    const sdk = fakeSdk([INIT, success()]);
    await dispatch(r.input({ credential: relay, modelRelay: true }), sdk.deps);
    const env = sdk.seen[0]?.options.env;
    expect(env).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
    expect(env).toMatchObject(relay().env);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
  it("answers the agent's `parity preview up` from outside its shell, for its own task's preview only", async () => {
    const key = `task:${r.branch}`;
    const rec = (k: string) => ({
      key: k,
      kind: "task",
      branch: "x",
      port: 1,
      url: "http://127.0.0.1:1",
    });
    writeFileSync(
      join(r.dir, "previews.json"),
      JSON.stringify({ previews: [rec(key), rec("task:fix/other")] }),
    );
    writeFileSync(join(r.dir, "migration.json"), "{}");
    const sha = git(r.work, "rev-parse", "HEAD");
    const got: unknown[] = [];
    const sdk = fakeSdk([INIT, success()]);
    const query = sdk.deps.sdk?.query as (a: unknown) => unknown;
    const at = (a: unknown) =>
      String((a as { options: { env: Record<string, string> } }).options.env.PARITY_PREVIEW_ASK);
    const stream = (a: unknown) => {
      const inner = query(a) as AsyncIterable<unknown>;
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          for (const k of [key, "task:fix/other", "nope"])
            got.push(await askPreview(at(a), { key: k, sha }, 20));
          yield* inner;
        },
      };
    };
    const out = await dispatch(r.input(), {
      ...sdk.deps,
      sdk: { ...sdk.deps.sdk, query: stream } as never,
    });
    expect(out.status).toBe("done");
    expect(got).toHaveLength(3);
    // Its own reaches `ensurePreview`, which here has no target to serve; the others never do.
    expect(got[0]).toEqual({ refused: expect.stringMatching(/no registered target/) });
    expect(got.slice(1)).toEqual([
      { refused: "task:fix/other is not the preview of this task" },
      { refused: "nope is not the preview of this task" },
    ]);
    // Behind the model relay there is no such shell: the container serves its own.
    const relayed = fakeSdk([INIT, success()]);
    await dispatch(r.input({ modelRelay: true }), relayed.deps);
    expect(relayed.seen[0]?.options.env).not.toHaveProperty("PARITY_PREVIEW_ASK");
  });
  it("installs an organization's agent into its migration's cache, wherever it was started from, and yarn 1 apart (#909)", async () => {
    const keys = Object.keys(cacheEnv("/x"));
    expect(keys.length).toBe(8);
    const tools = () => ({ env: { GH_TOKEN: "ghp_a" }, secrets: { GH_TOKEN: "ghp_a" } });
    const cache = join(r.dir, "worktrees", ".cache");
    const envOf = async (over: Parameters<typeof r.input>[0]) => {
      const sdk = fakeSdk([INIT, success()]);
      await dispatch(r.input(over), sdk.deps);
      return sdk.seen[0]?.options.env ?? {};
    };

    // A step that dispatches on its own (scaffold's builder) in a tree that is no worker's worktree.
    const outside = await envOf({ tools });
    expect(keys.filter((k) => !String(outside[k]).startsWith(`${cache}/`))).toEqual([
      "YARN_CACHE_FOLDER",
    ]);
    expect(outside.npm_config_cache_dir).toBe(join(cache, "pnpm-cache"));
    expect(outside.npm_config_state_dir).toBe(join(cache, "pnpm-state"));
    // Its yarn 1 cache is the dispatch's own, gone with it: that tree may be shared, or used once.
    expect(outside.YARN_CACHE_FOLDER).toBe(join(String(outside.TMPDIR), "yarn"));
    expect(existsSync(cache)).toBe(true);

    // Two worker worktrees of one migration: neither shares yarn 1's cache with the other or with a setup's.
    const trees = ["a", "b"].map((k) => join(r.dir, "worktrees", k));
    expect(trees).toHaveLength(2);
    const yarns: unknown[] = [];
    for (const [i, tree] of trees.entries()) {
      git(r.work, "worktree", "add", "-q", "-b", `fix/${i}-tree`, tree);
      const env = await envOf({ tools, cwd: tree });
      expect(env.npm_config_cache).toBe(join(cache, "npm"));
      yarns.push(env.YARN_CACHE_FOLDER);
    }
    expect(yarns).toEqual(trees.map((t) => join(cache, `yarn-${t.slice(-1)}`)));
    expect(yarns).not.toContain(cacheEnv(cache).YARN_CACHE_FOLDER);

    // Without sign-in, the user's own caches, as before.
    const off = await envOf({});
    expect(keys.filter((k) => off[k] !== undefined)).toEqual([]);
  });
  it.each([
    { maxTurns: 0 },
    { maxBudgetUsd: Number.NaN },
    { maxBudgetUsd: Number.POSITIVE_INFINITY },
    { agent: "nobody" },
    { cwd: "/" },
  ])("does not start on %j", async (over) => {
    const sdk = fakeSdk([success()]);
    await expect(dispatch(r.input(over), sdk.deps)).rejects.toThrow();
    expect(sdk.seen).toHaveLength(0);
  });
});

describe("an agent without Bash", () => {
  it("has a runner that can run a command, and still may not run one itself", async () => {
    const said: string[] = [];
    const sdk = fakeSdk(async function* (_, call) {
      yield INIT;
      const git = { command: "git status" };
      said.push((await call("Bash", git)).behavior);
      said.push((await call("Bash", git, { id: "a1", type: "runner" })).behavior);
      yield success();
    });
    await dispatch(r.input({ agent: "triager" }), sdk.deps);
    // The SDK takes a tool that is not in this list from the subagents too.
    expect(sdk.seen[0]?.options.tools).toEqual(["Read", "Grep", "Glob", "Write", "Agent", "Bash"]);
    expect(said).toEqual(["deny", "allow"]);
  });
});

describe("a tool withheld from one dispatch", () => {
  it("is refused before it runs, while the agent's other tools stay", async () => {
    const cp = "mcp__plugin_parity_deco-control-plane__";
    const said: string[] = [];
    const sdk = fakeSdk(async function* (_, call) {
      yield INIT;
      said.push((await call(`${cp}SITE_CREATE`, { name: "acme" })).behavior);
      said.push((await call(`${cp}SITE_LIST`, { search: "acme" })).behavior);
      yield success();
    });
    const out = await dispatch(
      r.input({ agent: "deployer", withhold: [`${cp}SITE_CREATE`] }),
      sdk.deps,
    );
    expect(said).toEqual(["deny", "allow"]);
    expect(denials(out.dispatchId)).toEqual([
      expect.objectContaining({ toolName: `${cp}SITE_CREATE` }),
    ]);
  });
});

describe("a CMS entry the owner approved creating", () => {
  it("is created without a second question, and only for the dispatch that says so", async () => {
    const command = "parity cms create --content-type landingPage --slug /a --branch b-1 --yes";
    const said: string[] = [];
    const sdk = fakeSdk(async function* (_, call) {
      yield INIT;
      said.push((await call("Bash", { command })).behavior);
      yield success();
    });
    await dispatch(r.input({ cmsCreate: "/a" }), sdk.deps);
    const out = await dispatch(r.input(), sdk.deps);
    expect(said).toEqual(["allow", "deny"]);
    expect(out.status).toBe("parked");
  });
});

describe("how a dispatch ends", () => {
  it("done: only on a success result, with the agent's verdict beside it", async () => {
    const sdk = fakeSdk([
      INIT,
      success({ result: 'Fixed.\nPARITY_RESULT: {"ok": true, "signal": "8px → 0"}' }),
    ]);
    const out = await dispatch(r.input({ task: { card: "7", round: 2 } }), sdk.deps);
    expect(out).toMatchObject({ status: "done", ok: true, sessionId: SESSION, stepsLost: 0 });
    expect(out.wip).toBeUndefined();
    const [start] = r.events("agent-start");
    const [stop] = r.events("agent-stop");
    expect(start).toMatchObject({ agent: "parity:fixer", id: out.dispatchId, card: "7", round: 2 });
    expect(stop).toMatchObject({ id: out.dispatchId, ok: true, status: "done", signal: "8px → 0" });
    expect(sdk.closed()).toBe(1);
  });
  it("tells the agent only the parts of its file that apply to this migration, and counts it on those", async () => {
    const run = async () => {
      const sdk = fakeSdk([INIT, success()]);
      await dispatch(r.input(), sdk.deps);
      const start = r.events("agent-start").at(-1);
      return {
        system: String(sdk.seen[0]?.options?.systemPrompt),
        agent: JSON.stringify((start?.expects as { agent: unknown }).agent),
      };
    };
    // No migration.json: every part, as the plugin reads the file.
    const all = await run();
    expect(all.system).toContain("parity routes show");
    expect(all.system).toContain("## Deco v8 hard rules");
    expect(all.agent).toContain('["routes","show"]');
    // A FastStore target with no route list.
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ source: { kind: "vtex-io" }, target: { platform: "faststore-v4" } }),
    );
    const fit = await run();
    expect(fit.system).toContain("# fixer");
    expect(fit.system).not.toContain("parity routes show");
    expect(fit.system).not.toContain("## Deco v8 hard rules");
    expect(fit.agent).not.toContain('["routes","show"]');
    expect(fit.system.length).toBeLessThan(all.system.length);
  });

  it("records the parity commands its file and brief name, and the tools it said it skipped", async () => {
    const sdk = fakeSdk([
      INIT,
      success({
        result:
          'Done.\nPARITY_RESULT: {"ok": true, "toolsSkipped": [{"tool": "parity section", "why": "not-needed", "instead": "nothing"}, {"tool": "gate", "why": "because"}]}',
      }),
    ]);
    await dispatch(
      r.input({ prompt: "Measure with `parity probe --json`, then `parity route check`." }),
      sdk.deps,
    );
    const [start] = r.events("agent-start");
    expect(start?.expects).toMatchObject({ brief: [["probe"], ["route", "check"]] });
    expect(Array.isArray((start?.expects as { agent: unknown }).agent)).toBe(true);
    // A `why` outside the list is "not said", never guessed into one.
    expect(r.events("agent-stop")[0]?.toolsSkipped).toEqual([
      { tool: "section", why: "not-needed", instead: "nothing" },
      { tool: "gate" },
    ]);
  });
  it("done without a verdict is not reported as a success", async () => {
    const out = await dispatch(r.input(), fakeSdk([INIT, success()]).deps);
    expect(out.status).toBe("done");
    expect(out.ok).toBeUndefined();
    expect(r.events("agent-stop")[0]).not.toHaveProperty("ok");
  });
  it.each([
    ["an empty stream", "lost", []],
    ["a stream that stops after its first words", "lost", [INIT]],
    ["a success flagged as an error", "failed", [success({ is_error: true, result: "boom" })]],
    [
      "a success a hook cut short",
      "failed",
      [success({ terminal_reason: "hook_stopped" } as never)],
    ],
    ["an execution error", "failed", [failure("error_during_execution", { errors: ["boom"] })]],
    ["its budget", "limited", [failure("error_max_budget_usd")]],
    ["its turns", "limited", [failure("error_max_turns")]],
  ])("%s is %s", async (_, status, stream) => {
    const out = await dispatch(r.input(), fakeSdk(stream as never).deps);
    expect(out.status).toBe(status);
    expect(out.reason).toBeTruthy();
    expect(out.ok).toBeUndefined();
    expect(r.events("agent-stop")[0]).toMatchObject({ ok: false, status });
  });
  it("a stream that throws is a failure, and its ledger is still closed", async () => {
    const out = await dispatch(
      r.input(),
      fakeSdk(async function* () {
        yield INIT;
        throw new Error("process exited with code 1");
      }).deps,
    );
    expect(out).toMatchObject({ status: "failed", sessionId: SESSION });
    expect(out.reason).toContain("process exited with code 1");
    expect(readSteps(r.dir, out.dispatchId).steps.length).toBeGreaterThan(0);
  });
  it("the account's limit carries when it ends, and halts the run until a dispatch gets through", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const limit = {
      type: "rate_limit_event",
      session_id: SESSION,
      uuid: "u",
      rate_limit_info: { status: "rejected", resetsAt },
    };
    const out = await dispatch(
      r.input(),
      fakeSdk([INIT, limit, failure("error_during_execution")] as never).deps,
    );
    expect(out).toMatchObject({
      status: "limited",
      limit: "usage",
      resetAt: new Date(resetsAt * 1000).toISOString(),
    });
    expect(r.events("halt-start")).toHaveLength(1);
    await dispatch(r.input(), fakeSdk([INIT, success()]).deps);
    expect(r.events("halt-end")).toHaveLength(1);
  });
  it("a refused limit the SDK recovered from is not one", async () => {
    const event = (status: string) => ({ type: "rate_limit_event", rate_limit_info: { status } });
    const out = await dispatch(
      r.input(),
      fakeSdk([INIT, event("rejected"), event("allowed"), success()] as never).deps,
    );
    expect(out.status).toBe("done");
  });
  it("an abort ends a query that ignores it, and shutdown waits for the work to be saved", async () => {
    let started = () => {};
    const running = new Promise<void>((ok) => {
      started = ok;
    });
    const p = dispatch(
      r.input(),
      fakeSdk(async function* () {
        yield INIT;
        writeFileSync(join(r.work, "half.txt"), "half\n");
        started();
        await never();
      }).deps,
    );
    await running;
    const listeners = process.listenerCount("SIGTERM");
    await stopDispatches("the hub is closing");
    expect(remoteHas("fix/7-menu")).toBe(true);
    expect(await p).toMatchObject({ status: "aborted", reason: "the hub is closing" });
    expect(process.listenerCount("SIGTERM")).toBe(listeners - 1);
  });
  it("an agent that ran into a deadline failed: only a pause is not counted as an attempt", async () => {
    const out = await dispatch(
      r.input({ signal: AbortSignal.any([AbortSignal.timeout(300)]) }),
      fakeSdk(async function* () {
        yield INIT;
        await never();
      }).deps,
    );
    expect(out).toMatchObject({ status: "failed", reason: expect.stringMatching(/timeout/) });
  });
  it("an agent that reported is not held by a command it left running; one that did not is waited for", async () => {
    r = rig();
    const report = success({ result: 'Done.\nPARITY_RESULT: {"ok": true}' });
    const held = fakeSdk(async function* () {
      yield INIT;
      yield report;
      await never();
    });
    const out = await dispatch(r.input(), { ...held.deps, reportedGraceMs: 20 });
    expect(out).toMatchObject({ status: "done", ok: true });
    expect(held.closed()).toBe(1);

    // It waits for its own build: the command ends, past the grace, and brings the turn with the report.
    const waiting = fakeSdk(async function* () {
      yield INIT;
      yield success({ result: "The build runs; I report when it ends." });
      await new Promise((ok) => setTimeout(ok, 80));
      yield report;
    });
    expect(await dispatch(r.input(), { ...waiting.deps, reportedGraceMs: 20 })).toMatchObject({
      ...{ status: "done", ok: true },
    });
  });

  it("a signal that is already aborted starts nothing", async () => {
    const sdk = fakeSdk([success()]);
    const out = await dispatch(r.input({ signal: AbortSignal.abort("no") }), sdk.deps);
    expect(out).toMatchObject({ status: "aborted", reason: "no", costUsd: null });
    expect(sdk.seen).toHaveLength(0);
    expect(r.usage()).toHaveLength(0);
  });
});

describe("unfinished work", () => {
  const leaving = (files: Record<string, string>) =>
    fakeSdk(async function* () {
      yield INIT;
      for (const [f, body] of Object.entries(files)) writeFileSync(join(r.work, f), body);
      yield failure("error_max_turns");
    }).deps;

  it("is committed and pushed to the task's branch, without the secrets", async () => {
    const out = await dispatch(
      r.input(),
      leaving({ "b.txt": "b", ".env": "K=1", ".env.local": "K" }),
    );
    expect(out.wip).toMatchObject({ pushed: true });
    expect(out.wip?.left.sort()).toEqual([".env", ".env.local"]);
    expect(git(r.remote, "rev-parse", "fix/7-menu")).toBe(out.wip?.sha);
    expect(git(r.remote, "ls-tree", "--name-only", "fix/7-menu").split("\n")).toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(git(r.remote, "log", "--format=%s", "trunk")).toBe("first");
    expect(r.events("agent-stop")[0]).toMatchObject({ sessionId: SESSION, wip: { pushed: true } });
  });
  it.each([
    ["a default branch that is not main", "trunk", "trunk"],
    ["main on a remote whose default is another", "trunk", "main"],
  ])("never goes to %s", async (_, def, branch) => {
    r.cleanup();
    r = rig(def, branch);
    const before = git(r.remote, "for-each-ref");
    const out = await dispatch(r.input(), leaving({ "b.txt": "b" }));
    expect(out.wip).toMatchObject({ sha: null, pushed: false });
    expect(out.wip?.problem).toMatch(/may not be pushed/);
    expect(git(r.remote, "for-each-ref")).toBe(before);
  });
  it("never goes to the migration's own target branch", async () => {
    writeFileSync(join(r.dir, "migration.json"), '{"target":{"branch":"fix/7-menu"}}');
    const out = await dispatch(r.input(), leaving({ "b.txt": "b" }));
    expect(out.wip?.pushed).toBe(false);
    expect(remoteHas("fix/7-menu")).toBe(false);
  });
  it("is not saved from a branch the agent moved to", async () => {
    const out = await dispatch(
      r.input(),
      fakeSdk(async function* () {
        yield INIT;
        git(r.work, "checkout", "-q", "trunk");
        writeFileSync(join(r.work, "b.txt"), "b");
        yield failure("error_max_turns");
      }).deps,
    );
    expect(out.wip?.problem).toMatch(/on trunk/);
    expect(git(r.remote, "log", "--format=%s", "trunk")).toBe("first");
  });
  it("says so when the remote is gone: committed, not pushed", async () => {
    const sdk = fakeSdk(async function* () {
      yield INIT;
      writeFileSync(join(r.work, "b.txt"), "b");
      rmSync(r.remote, { recursive: true });
      yield failure("error_max_turns");
    });
    const out = await dispatch(r.input(), sdk.deps);
    expect(out.wip).toMatchObject({ pushed: false, sha: git(r.work, "rev-parse", "HEAD") });
    expect(out.wip?.problem).toMatch(/git push/);
  });
  it("of an agent that finished and said it failed is pushed too, as a wip commit on its branch", async () => {
    // A fixer whose gate failed in its worktree: its checkpoint commit is what the next round starts from.
    const sdk = fakeSdk(async function* () {
      yield INIT;
      writeFileSync(join(r.work, "b.txt"), "b");
      git(r.work, "add", "b.txt");
      git(r.work, "commit", "-q", "-m", "wip(fixer): 7");
      yield success({
        result: 'PARITY_RESULT: {"ok": false, "gates": "fail", "signal": "gate red"}',
      });
    });
    const out = await dispatch(r.input(), sdk.deps);
    expect(out).toMatchObject({ status: "done", ok: false, wip: { pushed: true } });
    expect(git(r.remote, "rev-parse", "fix/7-menu")).toBe(out.wip?.sha);
    expect(git(r.remote, "log", "--format=%s", "fix/7-menu")).toBe("wip(fixer): 7\nfirst");
    expect(r.events("agent-stop")[0]).toMatchObject({ ok: false, wip: { pushed: true } });
  });
  it("of an agent that said it succeeded, or said nothing, is the agent's own to push", async () => {
    for (const result of ['PARITY_RESULT: {"ok": true}', "no verdict"]) {
      const sdk = fakeSdk(async function* () {
        yield INIT;
        writeFileSync(join(r.work, "b.txt"), result);
        yield success({ result });
      });
      const out = await dispatch(r.input(), sdk.deps);
      expect(out.wip).toBeUndefined();
    }
    expect(remoteHas("fix/7-menu")).toBe(false);
  });
  it("keeps nothing when nothing was changed", async () => {
    const out = await dispatch(r.input(), leaving({}));
    expect(out.wip).toEqual({ sha: null, pushed: false, left: [] });
    expect(remoteHas("fix/7-menu")).toBe(false);
  });
});

describe("the prohibitions, in a dispatch", () => {
  it("refuses in the hook, for the agent and for its runner, and records each", async () => {
    const said: string[] = [];
    const out = await dispatch(
      r.input(),
      fakeSdk(async function* (_, call) {
        yield INIT;
        for (const [command, sub] of [
          ["git push origin HEAD:trunk", undefined],
          ["git push origin HEAD:trunk", { id: "a1", type: "parity:runner" }],
          ["git push origin HEAD:refs/heads/fix/7-menu", undefined],
        ] as const)
          said.push((await call("Bash", { command }, sub)).behavior);
        said.push((await call("Write", { file_path: "a" }, { id: "a1", type: "runner" })).behavior);
        yield success();
      }).deps,
    );
    expect(said).toEqual(["deny", "deny", "allow", "deny"]);
    expect(denials(out.dispatchId)).toHaveLength(3);
  });
  it("reads a relative path from the directory of the shell that runs it, the runner's too", async () => {
    const said: string[] = [];
    const sdk = fakeSdk(async function* (_, call) {
      yield INIT;
      const runner = { id: "sub-1", type: "parity:runner" };
      const write = { command: "echo x > a.txt" };
      said.push((await call("Bash", write, runner, r.path)).behavior);
      said.push((await call("Bash", write)).behavior);
      yield success();
    });
    await dispatch(r.input(), sdk.deps);
    expect(said).toEqual(["deny", "allow"]);
  });
  it("refuses a call the policy fails on", async () => {
    let behavior = "";
    await dispatch(
      r.input(),
      fakeSdk(async function* (_, call) {
        const trap = new Proxy(
          {},
          {
            get: () => {
              throw new Error("bug");
            },
          },
        );
        behavior = (await call("Bash", trap)).behavior;
        yield success();
      }).deps,
    );
    expect(behavior).toBe("deny");
  });
});

describe("the usage ledger", () => {
  const spent = (inputTokens: number, outputTokens: number) => ({
    modelUsage: {
      "claude-sonnet-5": {
        ...SUCCESS.modelUsage["claude-sonnet-5"],
        inputTokens,
        outputTokens,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 99,
      } as (typeof SUCCESS.modelUsage)["claude-sonnet-5"],
    },
  });

  it("writes one line per dispatch, priced from tokens and not from the SDK's own figure", async () => {
    const out = await dispatch(r.input(), fakeSdk([INIT, success(spent(1e6, 1e6))]).deps);
    expect(r.usage()).toHaveLength(1);
    expect(r.usage()[0]).toMatchObject({
      kind: "agent",
      agent: "parity:fixer",
      dispatchId: out.dispatchId,
      sessionId: SESSION,
      input: 1e6,
      output: 1e6,
      costUsd: null,
    });
    expect(out.costUsd).toBeGreaterThan(0);
    expect(out.costUsd).toBeLessThan(99);
  });
  it("counts a resumed session once: the SDK reports the session's total", async () => {
    await dispatch(r.input(), fakeSdk([INIT, failure("error_max_turns", spent(100, 10))]).deps);
    const sdk = fakeSdk([INIT, success(spent(250, 30))]);
    await dispatch(r.input({ resume: SESSION }), sdk.deps);
    expect(sdk.seen[0]?.options.resume).toBe(SESSION);
    expect(r.usage().map((l) => [l.input, l.output])).toEqual([
      [100, 10],
      [150, 20],
    ]);
  });
  it("keeps what the messages said when there was no result, as a floor", async () => {
    const message = (id: string) => ({
      type: "assistant",
      session_id: SESSION,
      message: {
        id,
        model: "claude-sonnet-5",
        content: [],
        usage: { input_tokens: 5, output_tokens: 7 },
      },
    });
    // One API message comes as one SDK message per block, each with the same usage.
    const stream = [INIT, message("m1"), message("m1"), message("m2")] as never;
    const out = await dispatch(r.input(), fakeSdk(stream).deps);
    expect(out).toMatchObject({ status: "lost", costPartial: true });
    expect(r.usage()[0]).toMatchObject({ input: 10, output: 14, costPartial: true });
  });
});

describe("an organization's credential", () => {
  // A pool and a login are there to fall back to, and neither may be touched.
  const poolCalls = () => {
    vi.stubEnv("PARITY_HUB_URL", "http://127.0.0.1:1");
    vi.stubEnv("PARITY_MACHINE_TOKEN", ["pmt", "test"].join("_"));
    vi.stubEnv("ANTHROPIC_API_KEY", "the-operators");
    const fetched = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetched);
    return fetched;
  };
  it("is the one the agent runs on, and the pool hears nothing of it", async () => {
    const pool = poolCalls();
    const sdk = fakeSdk([INIT, success()]);
    const credential = () => ({
      label: "main",
      env: { ANTHROPIC_API_KEY: "the-orgs", PARITY_HUB_URL: undefined },
    });
    const out = await dispatch(r.input({ credential }), sdk.deps);
    expect(out.status).toBe("done");
    expect(sdk.seen[0]?.options.env?.ANTHROPIC_API_KEY).toBe("the-orgs");
    expect(pool).not.toHaveBeenCalled();
  });
  it("its error ends the dispatch: no other account is leased", async () => {
    const pool = poolCalls();
    const sdk = fakeSdk([INIT, success()]);
    const credential = () => ({ error: "no key for this organization" });
    const out = await dispatch(r.input({ credential }), sdk.deps);
    expect(out).toMatchObject({ status: "failed", reason: "no key for this organization" });
    expect(sdk.seen).toHaveLength(0);
    expect(pool).not.toHaveBeenCalled();
  });
  it("none able to work now is a limit to wait for, not a failure", async () => {
    const earliestAt = new Date(Date.now() + 3_600_000).toISOString();
    const sdk = fakeSdk([INIT, success()]);
    const out = await dispatch(
      r.input({ credential: () => ({ error: "resting", earliestAt }) }),
      sdk.deps,
    );
    expect(out).toMatchObject({ status: "limited", limit: "usage", resetAt: earliestAt });
    expect(sdk.seen).toHaveLength(0);
  });
  it("at its limit the next account goes on in a minute and nothing halts; with no other, the run waits for it", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const limit = {
      ...{ type: "rate_limit_event", session_id: SESSION, uuid: "u" },
      rate_limit_info: { status: "rejected", resetsAt },
    };
    const run = (labels: string[]) => {
      const rested: Array<string | undefined> = [];
      const credential = () => ({
        label: labels[rested.length] ?? labels[0] ?? "",
        env: { CLAUDE_CODE_OAUTH_TOKEN: "x" },
        limited: (at?: string) => void rested.push(at),
      });
      const sdk = fakeSdk([INIT, limit, failure("error_during_execution")] as never);
      return dispatch(r.input({ credential }), sdk.deps).then((out) => ({ out, rested }));
    };
    const reset = new Date(resetsAt * 1000).toISOString();
    const two = await run(["a", "b"]);
    expect(two.rested).toEqual([reset]);
    expect(two.out).toMatchObject({ status: "limited", limit: "usage" });
    expect(Date.parse(two.out.resetAt ?? "") - Date.now()).toBeLessThan(61_000);
    expect(r.events("halt-start")).toHaveLength(0);
    const one = await run(["a"]);
    expect(one.out.resetAt).toBe(reset);
    expect(r.events("halt-start")).toHaveLength(1);
  });
});

describe("an agent whose capability is off", () => {
  const off = (json: string) => writeFileSync(join(r.dir, "capabilities.json"), json);
  const PERF_OFF = JSON.stringify({ enabled: { perf: false }, reasons: { perf: "not now" } });
  it("is refused before anything starts, with the reason", async () => {
    off(PERF_OFF);
    const sdk = fakeSdk([INIT, success()]);
    await expect(dispatch(r.input({ agent: "perf-optimizer" }), sdk.deps)).rejects.toThrow(
      /perf-optimizer was not started: capability perf is off \(not now\)/,
    );
    expect(sdk.seen).toHaveLength(0);
  });
  it("leaves the refusal as the plugin's hook does, and `parity agents` counts it (#903 c)", async () => {
    off(PERF_OFF);
    const input = r.input({
      agent: "perf-optimizer",
      id: "d-off",
      task: { round: 2, card: "c-1" },
    });
    await expect(dispatch(input, fakeSdk([INIT, success()]).deps)).rejects.toThrow(/not started/);
    expect(r.events("agent-start")).toEqual([
      expect.objectContaining({ agent: "parity:perf-optimizer", id: "d-off", round: 2 }),
    ]);
    expect(r.events("agent-stop")).toEqual([
      expect.objectContaining({
        ...{ agent: "parity:perf-optimizer", id: "d-off", round: 2, card: "c-1" },
        ...{ ok: false, signal: "denied", capability: "perf" },
        reason: expect.stringContaining("capability perf is off (not now)"),
      }),
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(agentsCommand({ dir: r.dir, json: true, noCollect: true })).toBe(0);
    const rows = JSON.parse(String(log.mock.calls.at(-1)?.[0])).agents;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent: "perf-optimizer",
      runs: 1,
      denied: 1,
      avgMinutes: null,
    });
  });
  it.each(["{", '{"enabled":{"nope":false}}'])("an invalid file denies: %s", async (json) => {
    off(json);
    const sdk = fakeSdk([INIT, success()]);
    await expect(dispatch(r.input(), sdk.deps)).rejects.toThrow(/invalid/);
    expect(sdk.seen).toHaveLength(0);
    // Denied with no capability to name: the reason says which file.
    const [stop] = r.events("agent-stop");
    expect(stop).toMatchObject({
      ok: false,
      signal: "denied",
      reason: expect.stringMatching(/invalid/),
    });
    expect(stop?.capability).toBeUndefined();
  });
  it.each([
    ["another capability's agent", "fixer", PERF_OFF],
    ["the agent, with its capability on", "perf-optimizer", '{"enabled":{"perf":true}}'],
    ["the agent, with no file", "perf-optimizer", null],
  ])("does not refuse %s", async (_, agent, json) => {
    if (json) off(json);
    expect((await dispatch(r.input({ agent }), fakeSdk([INIT, success()]).deps)).status).toBe(
      "done",
    );
  });
});

describe("the hub's account pool", () => {
  const hub = (status: number, body: unknown) => {
    vi.stubEnv("PARITY_HUB_URL", "http://127.0.0.1:1");
    vi.stubEnv("PARITY_MACHINE_TOKEN", ["pmt", "test"].join("_"));
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify(body), { status });
    });
    return calls;
  };
  it("runs on the leased credential, under the agent's role, and reports back", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "mine");
    const token = ["sk", "ant", "oat01", "leased"].join("-");
    const calls = hub(200, { label: "acc-1", token });
    const sdk = fakeSdk([INIT, success()]);
    await dispatch(r.input(), sdk.deps);
    expect(sdk.seen[0]?.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(sdk.seen[0]?.options.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0]?.body).toMatchObject({ role: "fixer" });
    expect(calls.at(-1)?.body).toMatchObject({ label: "acc-1", event: "ok" });
  });
  it("does not fall back to another credential when the hub does not answer", async () => {
    hub(500, { error: "down" });
    const sdk = fakeSdk([success()]);
    const out = await dispatch(r.input(), sdk.deps);
    expect(out.status).not.toBe("done");
    expect(sdk.seen).toHaveLength(0);
  });
});

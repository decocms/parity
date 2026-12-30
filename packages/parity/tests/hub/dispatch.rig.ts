import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HookInput, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as realSdk from "@anthropic-ai/claude-agent-sdk";
import { readEvents, readJsonl } from "../../src/hub/data.ts";
import type { DispatchDeps, DispatchInput } from "../../src/hub/dispatch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { STREAM } from "../steps/stream.fixture.ts";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** A bare remote, a clone on a task branch and an empty `.parity/`. */
export function rig(defaultBranch = "trunk", branch = "fix/7-menu") {
  const tmp = makeTmpDir();
  const root = realpathSync(tmp.path);
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const dir = join(root, ".parity");
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", "--bare", "-b", defaultBranch, remote]);
  execFileSync("git", ["clone", "-q", remote, work], { stdio: "ignore" });
  git(work, "config", "user.email", "qa@example.com");
  git(work, "config", "user.name", "qa");
  git(work, "checkout", "-q", "-B", defaultBranch);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "first");
  git(work, "push", "-q", "origin", defaultBranch);
  if (branch !== defaultBranch) git(work, "checkout", "-q", "-b", branch);
  return {
    ...tmp,
    remote,
    work,
    dir,
    branch,
    events: (type: string) => readEvents(dir).filter((e) => e.type === type),
    usage: () => readJsonl<Record<string, unknown>>(join(dir, "llm-usage.jsonl")),
    input: (over: Partial<DispatchInput> = {}): DispatchInput => ({
      dir,
      agent: "fixer",
      prompt: "Fix the menu",
      cwd: work,
      maxTurns: 20,
      maxBudgetUsd: 2,
      ...over,
    }),
  };
}

export const SESSION = "11111111-2222-4333-8444-555555555555";
type Result = Extract<SDKMessage, { type: "result" }>;
export const SUCCESS = STREAM.at(-1) as Extract<Result, { subtype: "success" }>;
export const INIT = STREAM[0] as SDKMessage;
export const success = (over: Partial<typeof SUCCESS> = {}): SDKMessage => ({
  ...SUCCESS,
  ...over,
});
export const failure = (subtype: string, over: object = {}): SDKMessage => {
  const { result: _, ...rest } = SUCCESS;
  return { ...rest, subtype, is_error: true, errors: [], ...over } as unknown as SDKMessage;
};

type Agent = (o: Options, call: ReturnType<typeof caller>) => AsyncGenerator<SDKMessage>;

/**
 * What Claude Code does with a tool call, as far as these tests need it: every PreToolUse hook, then
 * `canUseTool` for an `ask`. A hook that throws blocks only when its matcher says so.
 */
const caller =
  (o: Options) =>
  async (
    tool: string,
    input: Record<string, unknown>,
    sub?: { id: string; type: string },
    cwd = String(o.cwd),
  ) => {
    const signal = new AbortController().signal;
    let asked = false;
    for (const m of o.hooks?.PreToolUse ?? [])
      for (const h of m.hooks) {
        const said = (await h(
          {
            hook_event_name: "PreToolUse",
            session_id: SESSION,
            transcript_path: "",
            cwd,
            tool_name: tool,
            tool_input: input,
            tool_use_id: "toolu_x",
            ...(sub ? { agent_id: sub.id, agent_type: sub.type } : {}),
          } as HookInput,
          "toolu_x",
          { signal },
        )) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        };
        const d = said.hookSpecificOutput;
        if (d?.permissionDecision === "deny")
          return { behavior: "deny" as const, message: String(d.permissionDecisionReason) };
        asked ||= d?.permissionDecision === "ask";
      }
    if (!asked) return { behavior: "allow" as const };
    const a = await o.canUseTool?.(tool, input, {
      signal,
      toolUseID: "toolu_x",
      ...(sub ? { agentID: sub.id } : {}),
    } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
    return a ?? { behavior: "deny" as const, message: "nobody to ask" };
  };

/** The SDK with a scripted agent in place of the model. `seen` is what each `query()` was given. */
export function fakeSdk(agent: Agent | SDKMessage[]) {
  const seen: Array<{ prompt: unknown; options: Options }> = [];
  let closed = 0;
  const query = ((params: { prompt: unknown; options: Options }) => {
    seen.push(params);
    const run =
      typeof agent === "function"
        ? agent(params.options, caller(params.options))
        : (async function* () {
            yield* agent;
          })();
    return Object.assign(run, { close: () => closed++ });
  }) as unknown as typeof realSdk.query;
  const deps: DispatchDeps = {
    sdk: { query, createSdkMcpServer: realSdk.createSdkMcpServer, tool: realSdk.tool },
    abortGraceMs: 50,
  };
  return { deps, seen, closed: () => closed };
}

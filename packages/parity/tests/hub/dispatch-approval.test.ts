import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dispatchTools } from "../../src/hub/dispatch-tools.ts";
import { type DispatchResult, dispatch } from "../../src/hub/dispatch.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { readSteps } from "../../src/steps/ledger.ts";
import { INIT, failure, fakeSdk, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const DEPLOY = "wrangler deploy --env preview";
type Answer = { behavior: string; message?: string; interrupt?: boolean };
/** One dispatch whose agent tries these commands. */
const attempt = (...commands: string[]) =>
  calls(...commands.map((command) => ({ input: { command, description: `${Math.random()}` } })));
async function calls(
  ...list: Array<{ tool?: string; input: Record<string, unknown>; cwd?: string }>
): Promise<{ out: DispatchResult; said: Answer[] }> {
  const said: Answer[] = [];
  const sdk = fakeSdk(async function* (_, call) {
    yield INIT;
    for (const c of list) said.push(await call(c.tool ?? "Bash", c.input, undefined, c.cwd));
    yield said.some((a) => a.interrupt) ? failure("error_during_execution") : success();
  });
  const agent = list.some((c) => c.tool) ? "deployer" : "fixer";
  return { out: await dispatch(r.input({ agent, task: { card: "7" } }), sdk.deps), said };
}
const answer = (text: string) => {
  const open = readQuestions(r.dir).filter((q) => q.status === "open");
  expect(open).toHaveLength(1);
  expect(answerQuestion(r.dir, String(open[0]?.id), text, { by: "owner" }).ok).toBe(true);
};
const steps = (o: DispatchResult) =>
  readSteps(r.dir, o.dispatchId).steps.filter((s) => s.type.startsWith("permission-"));

it("parks the task until the owner answers, and nothing runs in the meantime", async () => {
  const { out, said } = await attempt(DEPLOY, "ls");
  expect(said).toMatchObject([{ behavior: "deny", interrupt: true }, { behavior: "deny" }]);
  expect(out).toMatchObject({ status: "parked" });
  const [q] = readQuestions(r.dir);
  expect(q).toMatchObject({ id: out.questionId, status: "open", kind: "hard-stop", blocks: "7" });
  expect(q?.question).toContain(DEPLOY);
  // What the screen draws, and the step it opens.
  expect(q?.approval).toMatchObject({
    action: "deploy",
    tool: "Bash",
    cwd: "",
    input: { command: DEPLOY },
    agent: "fixer",
    task: r.branch,
    dispatchId: out.dispatchId,
    toolUseId: "toolu_x",
  });
  expect(steps(out).map((s) => s.type)).toEqual([
    "permission-requested",
    "permission-resolved",
    "permission-denied",
  ]);
  // Trying again asks nothing new, and is still not a yes.
  expect((await attempt(DEPLOY)).out).toMatchObject({
    status: "parked",
    questionId: out.questionId,
  });
  expect(readQuestions(r.dir)).toHaveLength(1);
});

it("a yes covers one run of exactly that call", async () => {
  await attempt(DEPLOY);
  answer("approve");
  const { out, said } = await attempt(DEPLOY, `${DEPLOY} --force`);
  expect(said[0]?.behavior).toBe("allow");
  expect(said[1]).toMatchObject({ behavior: "deny", interrupt: true });
  expect(out.status).toBe("parked");
  expect(r.events("approval-resolved")).toHaveLength(1);
  // The one that was used is spent.
  answer("deny");
  expect((await attempt(DEPLOY)).out.status).toBe("parked");
});

it("shows and binds every argument of a tool that is not Bash", async () => {
  const tool = "mcp__plugin_parity_deco-control-plane__SITE_CREATE";
  const input = { site: "acme", description: "first", timeout: 5 };
  await calls({ tool, input });
  expect(readQuestions(r.dir)[0]?.question).toContain(JSON.stringify(input));
  answer("approve");
  for (const other of [{ description: "SECOND" }, { timeout: 999 }]) {
    const { said } = await calls({ tool, input: { ...input, ...other } });
    expect(said[0]).toMatchObject({ behavior: "deny", interrupt: true });
    answer("deny");
  }
  expect((await calls({ tool, input })).said[0]?.behavior).toBe("allow");
});

it("shows and binds what changes how a command runs", async () => {
  await calls({ input: { command: DEPLOY, run_in_background: true } });
  expect(readQuestions(r.dir)[0]?.question).toContain('{"run_in_background":true}');
  answer("approve");
  expect((await calls({ input: { command: DEPLOY } })).out.status).toBe("parked");
  answer("approve");
  // The model's own words about a command, a longer wait and a spelled-out default change nothing.
  const same = { command: DEPLOY, description: "x", timeout: 9, run_in_background: false };
  expect((await calls({ input: same })).said[0]?.behavior).toBe("allow");
});

it("shows and binds the directory", async () => {
  const app = join(r.work, "apps", "a");
  mkdirSync(app, { recursive: true });
  const input = { command: DEPLOY };
  await calls({ input, cwd: app });
  expect(readQuestions(r.dir)[0]?.question).toContain('in "apps/a"');
  answer("approve");
  expect((await calls({ input })).out.status).toBe("parked");
  expect(readQuestions(r.dir).at(-1)?.question).not.toContain("apps");
  answer("deny");
  expect((await calls({ input, cwd: app })).said[0]?.behavior).toBe("allow");
});

it.each(["deny", "not now", "approve the other one"])(
  "anything but the yes is a no: %s",
  async (text) => {
    await attempt(DEPLOY);
    answer(text);
    const { out, said } = await attempt(DEPLOY);
    expect(said[0]).toMatchObject({ behavior: "deny" });
    expect(said[0]?.interrupt).toBeUndefined();
    expect(said[0]?.message).toContain(text);
    expect(out.status).toBe("done"); // the agent heard the no and went on
  },
);

it("does not ask about a call too long to show whole", async () => {
  const { said } = await attempt(`${DEPLOY} --message '${"x ".repeat(1500)}'`);
  expect(said[0]).toMatchObject({ behavior: "deny" });
  expect(readQuestions(r.dir)).toHaveLength(0);
});

it("no approval lifts a prohibition", async () => {
  const { out, said } = await attempt("wrangler deploy && git push origin HEAD:trunk");
  expect(said[0]?.behavior).toBe("deny");
  expect(readQuestions(r.dir)).toHaveLength(0);
  expect(steps(out).map((s) => s.type)).toEqual(["permission-denied"]);
});

it("gives the agent the hub's reads as tools", async () => {
  type Tool = {
    name: string;
    handler: (a: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  };
  const server = dispatchTools(
    {
      tool: (name: string, _d: string, _s: object, handler: Tool["handler"]) => ({ name, handler }),
      createSdkMcpServer: (o: object) => o,
    } as never,
    r.dir,
  ) as unknown as { name: string; tools: Tool[] };
  expect(server.name).toBe("parity"); // `mcp__parity__*` is what the policy lets through
  expect(server.tools.map((t) => t.name)).toEqual([
    "MILESTONES",
    "READINESS",
    "ROUTES",
    "STATE_GET",
  ]);
  const call = async (name: string, a: object = {}) => {
    const x = await server.tools.find((t) => t.name === name)?.handler(a);
    return { error: x?.isError === true, text: x?.content[0]?.text ?? "" };
  };
  // Nothing on disk is an error or a "none", never an empty success.
  expect((await call("STATE_GET", { key: "phase" })).error).toBe(true);
  writeFileSync(join(r.dir, "migration.json"), '{"phase":"fix"}');
  expect(JSON.parse((await call("STATE_GET", { key: "phase" })).text)).toEqual({
    key: "phase",
    set: true,
    value: "fix",
  });
  expect((await call("STATE_GET", { key: "constructor" })).error).toBe(true);
  expect(JSON.parse((await call("ROUTES")).text)).toEqual({ state: "none" });
  writeFileSync(join(r.dir, "routes.json"), "{");
  expect((await call("ROUTES")).error).toBe(true);
  for (const t of ["MILESTONES", "READINESS"]) expect((await call(t)).text).toMatch(/^[[{]/);
});

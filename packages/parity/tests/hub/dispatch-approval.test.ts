import { writeFileSync } from "node:fs";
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
async function attempt(...commands: string[]): Promise<{ out: DispatchResult; said: Answer[] }> {
  const said: Answer[] = [];
  const sdk = fakeSdk(async function* (_, call) {
    yield INIT;
    for (const command of commands)
      said.push(await call("Bash", { command, description: `${Math.random()}` }));
    yield said.some((a) => a.interrupt) ? failure("error_during_execution") : success();
  });
  return { out: await dispatch(r.input({ task: { card: "7" } }), sdk.deps), said };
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

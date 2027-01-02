import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type AgentTools, agentServers, agentToolsFor } from "../../src/hub/agent-tools.ts";
import { dispatch } from "../../src/hub/dispatch.ts";
import type { runProcess } from "../../src/hub/worker.ts";
import { CONTEXT_FILE } from "../../src/storage/capture-store.ts";
import { INIT, fakeSdk, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "x");
  r = rig();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const MCP: Extract<AgentTools, { use: "mcp" }> = {
  use: "mcp",
  cand: "http://localhost:4100",
  prodUrl: "https://www.example.com/some-landing",
  pages: [
    { path: "/", target: 95 },
    { path: "/sale", target: null },
  ],
  selector: "header .menu",
};

type Handler = (
  args: unknown,
  extra: unknown,
) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
/** The servers with their tools in reach: arguments go through the schema first, as the SDK does. */
function tools(
  over: Partial<Parameters<typeof agentServers>[1]> = {},
  said = "same: both sides\nfile: /tmp/x.json",
) {
  const ran: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv; cwdThere: boolean }> = [];
  const run = (async (argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => {
    ran.push({ argv, cwd: o.cwd, env: o.env, cwdThere: existsSync(o.cwd) });
    return { exit: said.startsWith("same") ? 0 : 1, out: said, err: "" };
  }) as unknown as typeof runProcess;
  const all = new Map<string, { schema: z.ZodRawShape; handler: Handler; always: unknown }>();
  const sdk = {
    tool: (
      name: string,
      _d: string,
      schema: z.ZodRawShape,
      handler: Handler,
      e: { alwaysLoad?: boolean },
    ) => {
      all.set(name, { schema, handler, always: e.alwaysLoad });
      return { name };
    },
    createSdkMcpServer: (o: unknown) => o,
  } as unknown as Parameters<typeof agentServers>[0];
  const made = agentServers(sdk, {
    ...{ dir: r.dir, tools: MCP, delivery: { off: "not here" }, env: { PATH: "/bin" } },
    ...{ hide: <T>(v: T) => v, signal: new AbortController().signal, run },
    ...over,
  });
  const call = async (name: string, args: unknown) => {
    const t = all.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    const out = await t.handler(z.object(t.schema).parse(args), {});
    return { text: out.content[0]?.text ?? "", error: out.isError === true };
  };
  return { ...made, all, call, ran };
}
describe("PROBE and HEATMAP", () => {
  it("measure with this same CLI, in a fresh folder and with what the hub filled in", async () => {
    const t = tools();
    const out = await t.call("PROBE", {
      page: "/sale",
      selectors: ["--config=x", ".menu a"],
      viewports: ["mobile"],
    });
    expect(out).toEqual({ text: "same: both sides\nfile: /tmp/x.json", error: false });
    const ran = t.ran[0];
    expect(ran?.argv[0]).toBe(process.execPath);
    expect(ran?.argv).toEqual(
      expect.arrayContaining([
        ...["probe", "--cand=http://localhost:4100", "--prod=https://www.example.com"],
        ...["--page=/sale", "--viewports=mobile"],
        // One argument each, after `=`: an element that looks like an option is still an element.
        ...["--select=--config=x", "--select=.menu a"],
      ]),
    );
    expect(ran?.cwdThere).toBe(true);
    expect(ran?.cwd.startsWith(r.work)).toBe(false);
    expect(ran?.env).toEqual({ PATH: "/bin", TMPDIR: ran?.cwd });
    t.close();
    expect(existsSync(ran?.cwd ?? "")).toBe(false);
    for (const [, x] of t.all) expect(x.always).toBe(true);
  });

  it("answers a heatmap with the target in force, or that none is set", async () => {
    const rec = join(r.dir, "golden");
    mkdirSync(rec);
    writeFileSync(join(rec, CONTEXT_FILE), "{}");
    const t = tools({}, "different: 2 finding(s)");
    const home = await t.call("HEATMAP", { page: "/", component: "#menu" });
    expect(home.text).toMatch(/^different: 2 finding\(s\)\ntarget in force: 95 /);
    expect(home.error).toBe(false);
    expect(t.ran[0]?.argv).toEqual(
      expect.arrayContaining([
        ...[
          "heatmap",
          `--golden=${rec}`,
          "--prod=https://www.example.com/",
          "--cand=http://localhost:4100/",
        ],
        ...["--selector=header .menu", "--cand-selector=#menu", `--out-dir=${t.ran[0]?.cwd}`],
      ]),
    );
    expect((await t.call("HEATMAP", { page: "/sale" })).text).toContain("no visual target is set");
  });

  it("never reads no recording as a pass", async () => {
    const t = tools();
    expect((await t.call("HEATMAP", { page: "/" })).text).toMatch(
      /^could not judge: there is no recording/,
    );
    expect(t.ran).toHaveLength(0);
  });

  it("calls anything but an answer an error", async () => {
    for (const said of ["", "TypeError: x is undefined", "error: no browser"]) {
      const t = tools({}, said);
      const out = await t.call("PROBE", { page: "/", selectors: ["a"] });
      expect(out.text).toMatch(/^error:/);
      expect(out.error).toBe(true);
    }
  });

  it("refuse a page that is not of the task, out of the routes' scope, or an address", async () => {
    const refused = async (t: ReturnType<typeof tools>, page: string, why: string) => {
      const out = await t.call("PROBE", { page, selectors: ["a"] });
      expect(out.text).toMatch(/^refused:/);
      expect(out.text).toContain(why);
      expect(out.error).toBe(true);
      expect(t.ran).toHaveLength(0);
    };
    await refused(tools(), "/account", "not a page of this task");
    await refused(tools(), "https://other.example/", "not a page of this task");
    const odd = { ...MCP, pages: [{ path: "//other.example/x", target: null }] };
    await refused(tools({ tools: odd }), "//other.example/x", "not a path of the site");
    writeFileSync(join(r.dir, "routes.json"), JSON.stringify({ allow: ["/"], deny: [] }));
    await refused(tools(), "/sale", "outside the migration's route scope");
    writeFileSync(join(r.dir, "routes.json"), "{ not json");
    await refused(tools(), "/", "is invalid");
  });

  it("take no component the plan cannot point to, and nothing the schema does not name", async () => {
    const t = tools({ tools: { ...MCP, selector: undefined } });
    expect((await t.call("HEATMAP", { page: "/", component: "#menu" })).text).toMatch(/^refused:/);
    const bad = [
      { page: "/", selectors: [] },
      { page: "/", selectors: ["a\nb"] },
      { page: "/", selectors: ["a\u0000"] },
      { page: "/", selectors: ["a"], viewports: ["../x"] },
      { page: "/", selectors: Array(6).fill("a") },
    ];
    for (const args of bad) await expect(t.call("PROBE", args)).rejects.toThrow();
    expect(t.ran).toHaveLength(0);
  });

  it("take the tokens out of an answer", async () => {
    const t = tools(
      { hide: <T>(v: T) => String(v).replaceAll("org-secret-value", "[hidden]") as T },
      `different: org-secret-value ghp_${"a1B2".repeat(9)}`,
    );
    const { text } = await t.call("PROBE", { page: "/", selectors: ["a"] });
    expect(text).toContain("[hidden]");
    expect(text).not.toMatch(/org-secret-value|ghp_a1B2/);
  });

  it("run one at a time", async () => {
    let now = 0;
    let most = 0;
    const run = (async () => {
      most = Math.max(most, ++now);
      await new Promise((d) => setTimeout(d, 5));
      now--;
      return { exit: 0, out: "same: x", err: "" };
    }) as unknown as typeof runProcess;
    const t = tools({ run });
    await Promise.all([1, 2, 3].map(() => t.call("PROBE", { page: "/", selectors: ["a"] })));
    expect(most).toBe(1);
  });
});

describe("the pilot's two groups", () => {
  const on = { cand: MCP.cand, prodUrl: MCP.prodUrl, pages: ["/"] };
  it("is off unless the migration says so, and for a dispatch with nothing to measure on", () => {
    for (const state of [null, {}, { agentTools: false }, { agentTools: "true" }])
      expect(agentToolsFor(r.dir, state, 0, on)).toBeUndefined();
    const state = { agentTools: true };
    expect(agentToolsFor(r.dir, state, 0, { ...on, cand: undefined })).toBeUndefined();
    expect(agentToolsFor(r.dir, state, 0, { ...on, prodUrl: undefined })).toBeUndefined();
    expect(agentToolsFor(r.dir, state, 0, { ...on, pages: [] })).toBeUndefined();
  });
  it("alternates by place and attempt", () => {
    const uses = [0, 1, 2, 3].map((n) => agentToolsFor(r.dir, { agentTools: true }, n, on)?.use);
    expect(uses).toEqual(["mcp", "shell", "mcp", "shell"]);
  });
});

describe("a dispatch", () => {
  const seen = async (over: Parameters<typeof r.input>[0]) => {
    const asks: Record<string, string> = {};
    const sdk = fakeSdk(async function* (_o, call) {
      yield INIT;
      for (const t of ["mcp__base__PROBE", "mcp__visual__HEATMAP", "mcp__base__DELIVER"]) {
        asks[t] = (await call(t, {})).behavior;
        asks[`runner ${t}`] = (await call(t, {}, { id: "s1", type: "runner" })).behavior;
      }
      yield success();
    });
    await dispatch(r.input(over), sdk.deps);
    return { asks, o: sdk.seen[0]?.options as Options, start: r.events("agent-start")[0] };
  };

  it("with tools has the two servers, their part of the prompt, and its group on record", async () => {
    const { asks, o, start } = await seen({ agentTools: MCP });
    expect(Object.keys(o.mcpServers ?? {})).toEqual(expect.arrayContaining(["base", "visual"]));
    expect(String(o.systemPrompt)).toContain("## Your measuring tools");
    // The rig's remote is a folder on this disk, as a joined computer's is: no delivery from the hub's process.
    expect(String(o.systemPrompt)).toContain("There is no delivery tool in this task");
    expect(start?.tools).toBe("mcp");
    expect(o.allowedTools).toBeUndefined();
    expect(asks).toEqual({
      mcp__base__PROBE: "allow",
      mcp__visual__HEATMAP: "allow",
      mcp__base__DELIVER: "deny",
      "runner mcp__base__PROBE": "deny",
      "runner mcp__visual__HEATMAP": "deny",
      "runner mcp__base__DELIVER": "deny",
    });
  });

  it("without them has neither, and only the pilot's says which group it is", async () => {
    const shell = await seen({ agentTools: { use: "shell" } });
    expect(Object.keys(shell.o.mcpServers ?? {})).not.toContain("base");
    expect(String(shell.o.systemPrompt)).not.toContain("measuring tools");
    expect(shell.start?.tools).toBe("shell");
    expect(shell.asks.mcp__base__PROBE).toBe("deny");
  });

  it("outside the pilot says nothing", async () => {
    expect((await seen({})).start).not.toHaveProperty("tools");
  });
});

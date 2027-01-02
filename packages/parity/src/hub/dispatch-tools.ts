/**
 * The hub's reads as in-process tools of a dispatched agent: small JSON from the same handlers the
 * hub's `/mcp` answers with, instead of a CLI call whose output the agent has to parse.
 */
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { type ToolResult, fail, json } from "../mcp/rpc.ts";
import { STATE_KEY_NAMES, isRegisteredKey, misplacedHome } from "../migrate/state-layout.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { defaultOutput, readJson } from "./data.ts";
import { hubTools } from "./tools.ts";

type Sdk = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "createSdkMcpServer" | "tool">;

/** The SDK's result type is open to more keys; an interface is not assignable to it, its spread is. */
const reply = (r: ToolResult) => ({ ...r });

export function dispatchTools(sdk: Sdk, dir: string): McpSdkServerConfigWithInstance {
  const hub = hubTools({ planDir: dir, output: defaultOutput(dir), outputIsDefault: true }, "mcp");
  const fromHub = (name: string) => {
    const t = hub.find((x) => x.name === name);
    if (!t) throw new Error(`the hub has no tool ${name}`);
    return sdk.tool(name, t.description, {}, async () => reply(await t.handler({})));
  };
  return sdk.createSdkMcpServer({
    name: "parity",
    tools: [
      fromHub("MILESTONES"),
      fromHub("READINESS"),
      sdk.tool(
        "ROUTES",
        "The paths this migration may visit (routes.json). `state: none` = no list was set. An invalid file is an error, never an open scope.",
        {},
        async () => {
          const r = resolveRoutesScope(dir);
          return reply(r.state === "invalid" ? fail(`${r.file} is invalid: ${r.reason}`) : json(r));
        },
      ),
      sdk.tool(
        "STATE_GET",
        "One registered key of migration.json (`parity state get`). `set: false` = the key is absent, which is not the same as null.",
        { key: z.string() },
        async ({ key }) => {
          if (!isRegisteredKey(key))
            return reply(
              fail(
                `"${key}" is not registered. ${misplacedHome(key) ?? `Keys: ${STATE_KEY_NAMES.join(", ")}`}`,
              ),
            );
          const state = readJson<Record<string, unknown>>(`${dir}/migration.json`);
          if (!state) return reply(fail(`cannot read ${dir}/migration.json`));
          return reply(json({ key, set: Object.hasOwn(state, key), value: state[key] ?? null }));
        },
      ),
    ],
  });
}

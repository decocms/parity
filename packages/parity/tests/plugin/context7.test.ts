import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");
const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

// Library docs through Context7, for the agents that write target code.
//
// The rule lives INSIDE each agent's own file, between markers, and is the same
// block in all four. Not in a separate file the agent is told to read: a subagent
// runs in the target repo, so a plugin-relative path like `skills/...` resolves
// against the client's repo and the read fails (measured: porter, asked to open
// two such files, reported "File does not exist" for both).

const RESOLVE = "mcp__plugin_parity_context7__resolve-library-id";
const QUERY = "mcp__plugin_parity_context7__query-docs";
// Writers plus the agents that judge code or plans: a gate that rules on an API
// it half-remembers is the same failure as a writer that guesses one.
const WRITERS = [
  "builder",
  "cms-writer",
  "fallbacker",
  "fixer",
  "hunter",
  "perf-optimizer",
  "porter",
  "qa",
  "reconciler",
  "reviewer",
  "security",
  "spa-strategist",
  "triager",
];
const BEGIN = "<!-- library-docs:begin -->";
const END = "<!-- library-docs:end -->";

function toolsOf(agentFile: string): string[] {
  const front = read("agents", agentFile).split("---")[1] ?? "";
  const list = /tools:\s*\[([^\]]*)\]/s.exec(front)?.[1] ?? "";
  return list
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function ruleOf(agent: string): string {
  const body = read("agents", `${agent}.md`);
  const start = body.indexOf(BEGIN);
  const end = body.indexOf(END);
  return start >= 0 && end > start ? body.slice(start + BEGIN.length, end) : "";
}

describe("context7 — server", () => {
  it("is registered in the plugin's .mcp.json", () => {
    const mcp = JSON.parse(read(".mcp.json"));
    expect(mcp.mcpServers?.context7, ".mcp.json has a context7 entry").toBeTruthy();
    expect(mcp.mcpServers.context7.type).toBe("http");
    expect(mcp.mcpServers.context7.url).toMatch(/^https:\/\/mcp\.context7\.com\/mcp/);
  });

  it("carries no key: the repo is public", () => {
    const entry = JSON.stringify(JSON.parse(read(".mcp.json")).mcpServers?.context7 ?? {});
    expect(entry).not.toMatch(/ctx7sk|bearer/i);
  });
});

describe("context7 — who gets the tools", () => {
  const agentFiles = readdirSync(resolve(root, "agents")).filter((f) => f.endsWith(".md"));

  it("only the agents that write or judge target code", () => {
    // Floor first: an empty agents/ dir would make the grant set trivially right.
    expect(agentFiles.length).toBeGreaterThanOrEqual(15);
    const granted = agentFiles
      .filter((f) => toolsOf(f).some((t) => t === RESOLVE || t === QUERY))
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
    expect(granted).toEqual(WRITERS);
  });

  it("each of them gets both tools", () => {
    for (const name of WRITERS) {
      const tools = toolsOf(`${name}.md`);
      expect(tools, `${name}: resolve-library-id`).toContain(RESOLVE);
      expect(tools, `${name}: query-docs`).toContain(QUERY);
    }
  });

  it("the runner executes, it does not decide, so it gets no docs tools", () => {
    const tools = toolsOf("runner.md");
    expect(tools.length, "runner declares tools").toBeGreaterThan(0);
    expect(tools).not.toContain(RESOLVE);
    expect(tools).not.toContain(QUERY);
  });
});

describe("context7 — the rule, inside each agent", () => {
  it("is present in every writer, between its markers", () => {
    for (const name of WRITERS) expect(ruleOf(name).trim(), name).not.toBe("");
  });

  it("is the same block in every agent, so it cannot drift", () => {
    const blocks = WRITERS.map(ruleOf);
    expect(blocks[0]?.trim()).not.toBe("");
    for (const [i, b] of blocks.entries()) expect(b, WRITERS[i]).toBe(blocks[0]);
  });

  it("does not send the agent to another plugin file", () => {
    // The whole point of inlining it: no `skills/...` path for the agent to miss.
    expect(ruleOf("porter")).not.toMatch(/(^|[^{/\w])skills\//);
  });

  const rule = () => ruleOf("porter");

  it("pins the doc set for VTEX instead of letting the agent pick", () => {
    // Measured: resolving "VTEX Intelligent Search API" led to
    // /vtex-apps/search-graphql (a GraphQL app) for a REST task, and a wrong answer.
    expect(rule()).toContain("/websites/developers_vtex");
  });

  it("never looks up @decocms/*", () => {
    // Not indexed; the resolver answers anyway (@decocms/start → TanStack Start).
    expect(rule()).toContain("@decocms/");
    expect(rule()).toMatch(/never/i);
  });

  it("makes a live call, and ranks its answer above the docs", () => {
    // Measured: guessed Intelligent Search paths compile and return zero products.
    expect(rule()).toMatch(/live call/i);
    expect(rule()).toMatch(/empty/i);
    expect(rule()).toMatch(/live answer wins/i);
  });

  it("asks by version, sends no client code, carries on without the tools", () => {
    expect(rule()).toContain("package.json");
    expect(rule()).toMatch(/client code/i);
    expect(rule()).toContain("error output");
    expect(rule()).toMatch(/unavailable/i);
  });
});

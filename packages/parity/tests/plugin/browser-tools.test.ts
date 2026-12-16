import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

// The Playwright MCP is opt-in: the plugin does not start it, so an agent that lists its tools may
// run without them. That must be said in the agent's own file (a plugin-relative path would
// resolve against the client's repo), or a sweeper with no browser reports a clean sweep.
const BEGIN = "<!-- browser-tools:begin -->";
const END = "<!-- browser-tools:end -->";
const withBrowser = readdirSync(resolve(root, "agents"))
  .filter((f) => f.endsWith(".md"))
  .filter((f) => /^tools:.*playwright/m.test(read(`agents/${f}`).split("---")[1] ?? ""));

describe("the Playwright MCP is opt-in", () => {
  it("the plugin does not start it by default", () => {
    const servers = Object.keys(JSON.parse(read(".mcp.json")).mcpServers ?? {});
    expect(servers.length).toBeGreaterThan(0); // floor: the file was read
    expect(servers).not.toContain("playwright");
  });

  it("finds the agents that list browser tools (floor)", () => {
    expect(withBrowser).toContain("sweeper.md");
  });

  it.each(withBrowser)("%s says what to do when the browser tools are absent", (file) => {
    const body = read(`agents/${file}`);
    const start = body.indexOf(BEGIN);
    expect(start).toBeGreaterThan(-1);
    const rule = body.slice(start, body.indexOf(END, start));
    expect(rule).toContain("browser_navigate"); // how it detects the absence
    expect(rule).toContain("parity probe"); // what it falls back to
    expect(rule).toMatch(/unattempted/); // what it must not hide
    expect(rule).toMatch(/blocked/);
    expect(rule).toMatch(/never write|must never/i); // no clean report without eyes
    // User-added servers are named `playwright`, not the plugin's: both must be allowed.
    const tools = /tools:\s*\[([^\]]*)\]/s.exec(body.split("---")[1] ?? "")?.[1] ?? "";
    expect(tools).toContain("mcp__playwright__*");
  });

  it("the dispatchers tell the orchestrator an absent-browser sweep is incomplete", () => {
    expect(read("commands/sweep.md")).toMatch(/NOT complete/);
    expect(read("skills/migration-orchestrator/phases/parity.md")).toMatch(/incomplete/);
  });
});

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hubAppHtml } from "../../src/hub/app.ts";
import { HUB_HTML } from "../../src/hub/ui.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The real build, into a temp dir: the document a host would be handed.
const tmp = makeTmpDir("mcp-app-");
const cockpit = join(import.meta.dirname, "..", "..", "..", "cockpit");
let html = "";
beforeAll(() => {
  execFileSync("bunx", ["vite", "build", "-c", "vite.config.mcp.ts", "--outDir", tmp.path, "--emptyOutDir"], { cwd: cockpit, stdio: "pipe", env: { ...process.env, NODE_ENV: "production" } });
  html = readFileSync(join(tmp.path, "mcp.html"), "utf8");
}, 120_000);
afterAll(() => tmp.cleanup());

describe("ui://parity/hub resource", () => {
  it("is one file", () => {
    expect(readdirSync(tmp.path)).toEqual(["mcp.html"]);
  });

  it("is self-contained: no external script, style, font or image URL", () => {
    expect(html.length).toBeGreaterThan(100_000); // the React app is in there, not an empty shell
    expect(html).toContain("ui/initialize");
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*\shref=/i);
    expect(html).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
    expect(html).not.toMatch(/@import\s+(url\()?["']?(https?:)?\/\//i);
    expect(html).not.toMatch(/\.woff2/);
  });

  it("stays inside the size budget", () => {
    // 700 kB: the React app with its CSS, fonts left to the system stack. A font or an image slipping in blows it.
    expect(Buffer.byteLength(html)).toBeLessThan(700_000);
  });

  it("is what the hub serves, and the vanilla page is the fallback", () => {
    expect(hubAppHtml(tmp.path)).toBe(html);
    expect(hubAppHtml("")).toBe(HUB_HTML);
  });
});

describe("the read tools behind the cockpit's routes", () => {
  it("answer on an empty run instead of throwing", async () => {
    const t = makeTmpDir("mcp-app-run-");
    try {
      const tools = hubTools({ planDir: t.path, output: t.path, prodUrl: "https://prod.example" }, "mcp");
      const run = async (name: string, a: Record<string, unknown> = {}) => tools.find((x) => x.name === name)!.handler(a);
      const ctx = await run("HUB_CONTEXT");
      expect(JSON.parse((ctx.content[0] as { text: string }).text)).toEqual({ prodUrl: "https://prod.example", candUrl: null, hasPlan: false });
      expect(JSON.parse(((await run("COMPONENTS")).content[0] as { text: string }).text)).toEqual([]);
      expect((await run("PLAN_OVERVIEW")).isError).toBe(true);
      expect((await run("COMPONENT_CARD", { name: "Nope" })).isError).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});

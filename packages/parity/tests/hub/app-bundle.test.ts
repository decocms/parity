import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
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

  it("carries the style of every class its components name", async () => {
    // Tailwind itself, as the build resolves it, told to look at the files the App imports and at no others.
    const at = (from: string, name: string) => createRequire(from).resolve(name);
    const plugin = at(join(cockpit, "package.json"), "@tailwindcss/vite");
    const { compile } = await import(at(plugin, "@tailwindcss/node"));
    const { Scanner } = createRequire(plugin)("@tailwindcss/oxide");

    const src = join(cockpit, "src");
    const ui = join(cockpit, "vendor", "decocms-ui");
    const files = new Set([join(src, "mcp-main.tsx")]);
    for (const file of files)
      for (const [, path = ""] of readFileSync(file, "utf8").matchAll(/from "([^"]+\.tsx?)"/g)) {
        const to = path.startsWith("@ui/") ? join(ui, path.slice(4)) : join(dirname(file), path);
        if (to.startsWith(cockpit)) files.add(to);
      }
    expect([...files].filter((f) => f.startsWith(src)).length).toBeGreaterThanOrEqual(20);
    expect([...files].filter((f) => f.startsWith(ui)).length).toBeGreaterThanOrEqual(3);

    const named = new Scanner({ sources: [] }).scanFiles(
      [...files].map((f) => ({ content: readFileSync(f, "utf8"), extension: extname(f).slice(1) })),
    );
    const tailwind = await compile(readFileSync(join(src, "styles.css"), "utf8"), {
      base: src,
      onDependency() {},
    });
    const CLASS = /\.((?:\\.|[a-z_-])(?:\\.|[\w-])*)/gi;
    // A first digit is written `\32 xl` or `\32xl`: the same name to a browser.
    const plain = (css: string) =>
      css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\\3(\d) ?/g, "_$1");
    const classes = (css: string) => new Set([...plain(css).matchAll(CLASS)].map((m) => m[1]));
    const always = classes(tailwind.build([])); // styles.css's own rules, and "woff2" from a font's address
    const wanted = [...classes(tailwind.build(named))].filter((c) => !always.has(c));
    const has = classes(/<style[^>]*>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "");
    expect(wanted.length).toBeGreaterThan(400);
    // Missing one? Its component is not in the list of src/mcp.css.
    expect(wanted.filter((c) => !has.has(c))).toEqual([]);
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

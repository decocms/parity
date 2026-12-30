import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { inScope as tsInScope } from "../../src/scope/routes.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "routes-scope-guard.mjs");
const PREFIXES = ["mcp__plugin_parity_playwright__", "mcp__playwright__"];
const PW = PREFIXES[0];

function run(input: Record<string, unknown>, cwd: string) {
  const out = execFileSync("node", [script], { input: JSON.stringify({ cwd, ...input }), cwd, encoding: "utf8" });
  return { out, denied: out.includes('"permissionDecision":"deny"') };
}
function mig(routes: string | null, phase = "porting") {
  const dir = mkdtempSync(join(tmpdir(), "parity-routes-hook-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase }));
  if (routes !== null) writeFileSync(join(dir, ".parity", "routes.json"), routes);
  return dir;
}
const nav = (url: string) => ({ tool_name: `${PW}browser_navigate`, tool_input: { url } });
const scoped = JSON.stringify({ allow: ["/lookbook", "/lookbook/**"], deny: ["/lookbook/draft/**"] });

describe("routes-scope-guard hook", () => {
  it("opt-in: no routes.json, or no active migration, allows everything", () => {
    expect(run(nav("https://x.com/brand-x"), mig(null)).denied).toBe(false);
    expect(run(nav("https://x.com/brand-x"), mig(scoped, "done")).denied).toBe(false);
    expect(run(nav("https://x.com/brand-x"), mkdtempSync(join(tmpdir(), "parity-none-"))).denied).toBe(false);
  });
  it("denies navigation outside the list, allows inside, allows about:blank", () => {
    const d = mig(scoped);
    expect(run(nav("https://x.com/lookbook/blog/a"), d).denied).toBe(false);
    expect(run(nav("https://x.com/brand-x"), d).denied).toBe(true);
    expect(run(nav("https://x.com/lookbook/draft/z"), d).denied).toBe(true);
    expect(run(nav("about:blank"), d).denied).toBe(false);
    expect(run({ tool_name: `${PW}browser_tabs`, tool_input: { action: "new", url: "https://x.com/account" } }, d).denied).toBe(true);
  });
  it("denies a script that navigates; allows one that does not", () => {
    const d = mig(scoped);
    const code = (c: string) => ({ tool_name: `${PW}browser_run_code_unsafe`, tool_input: { code: c } });
    expect(run(code("await page.goto('https://x.com/brand-x')"), d).denied).toBe(true);
    expect(run(code("return document.title"), d).denied).toBe(false);
  });
  it.each([["empty allow", '{"allow":[]}'], ["corrupt", "{nope"], ["no slash", '{"allow":["lookbook"]}']])(
    "%s routes.json is a visible deny, never open and never silent",
    (_n, body) => {
      const r = run(nav("https://x.com/lookbook"), mig(body));
      expect(r.denied).toBe(true);
      expect(r.out).toContain("invalid");
    },
  );
  it.each(PREFIXES)("%s: denies a navigation and a navigating script outside the list", (pw) => {
    const d = mig(scoped);
    expect(run({ tool_name: `${pw}browser_navigate`, tool_input: { url: "https://x.com/brand-x" } }, d).denied).toBe(true);
    expect(run({ tool_name: `${pw}browser_navigate`, tool_input: { url: "https://x.com/lookbook/a" } }, d).denied).toBe(false);
    expect(run({ tool_name: `${pw}browser_run_code_unsafe`, tool_input: { code: "await page.goto('https://x.com/a')" } }, d).denied).toBe(true);
  });
  it("is wired in hooks.json for the playwright tools", () => {
    const h = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
    const e = h.hooks.PreToolUse.find((x: { matcher: string }) => x.matcher.includes("playwright"));
    expect(e).toBeDefined();
    for (const pw of PREFIXES) {
      for (const t of ["navigate", "tabs", "run_code_unsafe", "evaluate"]) {
        expect(new RegExp(e.matcher).test(`${pw}browser_${t}`), `${pw}${t}`).toBe(true);
      }
    }
    expect(new RegExp(e.matcher).test("mcp__playwright__browser_click")).toBe(false);
  });
  it("its matcher agrees with src/scope/routes.ts over one table (floor 12)", async () => {
    const mod = await import(resolve(root, "hooks", "lib", "routes-scope.mjs"));
    const scope = { allow: ["/lookbook", "/lookbook/**", "/a/*/c"], deny: ["/lookbook/draft/**"] };
    const paths = ["/lookbook", "/lookbook/", "/lookbook/x/y", "/lookbooks", "/", "/brand-x", "/lookbook/draft", "/lookbook/draft/a", "/a/b/c", "/a/b/d/c", "https://h.com/lookbook/q?x=1#h", "/account"];
    expect(paths.length).toBeGreaterThanOrEqual(12);
    for (const p of paths) expect(mod.inScope(p, scope), p).toBe(tsInScope(p, scope));
  });
});

describe("route scope in the plugin docs", () => {
  const agents = ["sweeper", "hunter", "qa", "fixer", "porter", "scout", "perf-optimizer", "security", "card-reviewer"];
  it("floor + every navigating agent carries the routes-scope block", () => {
    expect(agents.length).toBeGreaterThanOrEqual(9);
    for (const a of agents) {
      const s = readFileSync(join(root, "agents", `${a}.md`), "utf8");
      expect(s, a).toContain("<!-- routes-scope:begin -->");
      expect(s, a).toContain("routes_file");
    }
  });
  it("the orchestrator and discovery name the file", () => {
    const skill = readFileSync(join(root, "skills/migration-orchestrator/SKILL.md"), "utf8");
    const disc = readFileSync(join(root, "skills/migration-orchestrator/phases/discovery.md"), "utf8");
    expect(skill).toContain("## Routes discipline");
    expect(disc).toContain("**Route scope.**");
    expect(disc).toContain("Routes: `<allow list>`");
  });
});

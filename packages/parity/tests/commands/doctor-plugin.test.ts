import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPluginInstall } from "../../src/commands/doctor-plugin.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function install(home: string, loaded: string, versions: Record<string, string>) {
  const plugins = join(home, ".claude", "plugins");
  mkdirSync(plugins, { recursive: true });
  writeFileSync(
    join(plugins, "installed_plugins.json"),
    JSON.stringify({ plugins: { "parity@parity": [{ version: loaded }] } }),
  );
  for (const [v, model] of Object.entries(versions)) {
    const dir = join(plugins, "cache", "parity", "parity", v, "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "runner.md"), `---\nname: runner\nmodel: ${model}\n---\n`);
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
const tmpDir = (prefix: string) => {
  const t = makeTmpDir(prefix);
  cleanups.push(t.cleanup);
  return t.path;
};

describe("parity doctor: stale plugin copies", () => {
  it("warns about every version that is not the loaded one, and about a dated model pin", () => {
    const home = tmpDir("doctor-");
    install(home, "0.35.207", { "0.35.165": "claude-haiku-4-5-20251001", "0.35.207": "haiku" });
    const f = checkPluginInstall(home);
    expect(f.length).toBe(2);
    expect(f[0]?.message).toContain("0.35.165");
    expect(f[0]?.message).toContain("loaded: 0.35.207");
    expect(f[1]?.message).toContain("claude-haiku-4-5-20251001");
  });
  it("treats user and project scope copies as loaded, and checks every agent for a dated pin", () => {
    const home = tmpDir("doctor-");
    install(home, "0.35.207", { "0.35.207": "haiku", "0.35.208": "haiku" });
    const plugins = join(home, ".claude", "plugins");
    writeFileSync(
      join(plugins, "installed_plugins.json"),
      JSON.stringify({
        plugins: { "parity@parity": [{ version: "0.35.207" }, { version: "0.35.208" }] },
      }),
    );
    expect(checkPluginInstall(home)).toEqual([]);
    writeFileSync(
      join(plugins, "cache", "parity", "parity", "0.35.208", "agents", "hunter.md"),
      "---\nmodel: claude-sonnet-4-5-20250929\n---\n",
    );
    const f = checkPluginInstall(home);
    expect(f.length).toBe(1);
    expect(f[0]?.message).toContain("hunter.md");
  });
  it("is silent when only the loaded copy exists with an alias (false-positive fixture)", () => {
    const home = tmpDir("doctor-");
    install(home, "0.35.207", { "0.35.207": "haiku" });
    expect(checkPluginInstall(home)).toEqual([]);
  });
  it("is silent when the plugin was never installed from a marketplace", () => {
    expect(checkPluginInstall(tmpDir("doctor-"))).toEqual([]);
  });
});

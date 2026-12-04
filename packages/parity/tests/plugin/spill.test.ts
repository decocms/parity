import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const spill = resolve(root, "hooks", "lib", "spill.mjs");

function run(cmd: string) {
  const cwd = mkdtempSync(join(tmpdir(), "parity-spill-"));
  const r = spawnSync("node", [spill], { input: cmd, cwd, encoding: "utf8" });
  const dir = join(cwd, ".parity", "spill");
  const files = (() => {
    try {
      return readdirSync(dir).map((f) => join(dir, f));
    } catch {
      return [];
    }
  })();
  return { out: r.stdout, code: r.status, files };
}

describe("spill — runner output stays out of the context", () => {
  it("small output passes through unchanged, exit code kept, nothing left on disk", () => {
    const r = run("echo one; echo two >&2; exit 3");
    expect(r.out).toBe("one\ntwo\n");
    expect(r.code).toBe(3);
    expect(r.files).toEqual([]);
  });

  it("large output is spilled: the file holds all of it, the summary is short and shows the error", () => {
    const r = run(
      'for i in $(seq 400); do echo "line $i"; done; echo "src/x.ts(3,1): error TS2304: boom" >&2; for i in $(seq 50); do echo "after $i"; done; exit 2',
    );
    expect(r.code).toBe(2);
    expect(r.files).toHaveLength(1);
    const full = readFileSync(r.files[0] as string, "utf8").split("\n").filter(Boolean);
    expect(full).toHaveLength(451);
    expect(full[400]).toContain("error TS2304"); // stderr kept in place, not appended
    expect(r.out).toMatch(/^\[spill\] exit 2 · 451 lines/);
    expect(r.out).toContain("L401: src/x.ts(3,1): error TS2304: boom");
    expect(r.out).toContain(".parity/spill/");
    expect(r.out).toContain("line 1\n");
    expect(r.out).toContain("after 50\n");
    expect(r.out).not.toContain("line 200\n");
    expect(r.out.split("\n").length).toBeLessThan(60);
  });

  it("few lines but many bytes (a minified bundle line) still spills, lines are cut", () => {
    const r = run("printf 'x%.0s' $(seq 6000); echo");
    expect(r.files).toHaveLength(1);
    expect(r.out.length).toBeLessThan(1000);
  });

  it("a flood of error lines is capped, with the count and a grep to get the rest", () => {
    const r = run('for i in $(seq 100); do echo "error $i"; done');
    expect(r.out).toContain("errors/warnings (100):");
    expect(r.out).toContain("60 more: grep -nEi");
  });

  it("the PreToolUse guard still reads the command inside the heredoc", () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-spill-guard-"));
    mkdirSync(join(dir, ".parity"));
    writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
    const command = `node "${spill}" <<'PARITY_CMD'\nnpx wrangler deploy\nPARITY_CMD`;
    const r = spawnSync("node", [resolve(root, "hooks", "require-runner.mjs")], {
      input: JSON.stringify({ tool_name: "Bash", agent_type: "runner", cwd: dir, tool_input: { command } }),
      cwd: dir,
      encoding: "utf8",
    });
    expect(r.stdout).toContain('"permissionDecision":"deny"');
  });
});

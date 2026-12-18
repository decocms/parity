import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TAIL_LINES, execCommand, summarizeExec } from "../../src/commands/exec.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const r = { code: 2, ms: 1234, log: ".parity/logs/x.log" };

describe("summarizeExec", () => {
  it("prints exit, time, log path, flagged lines with their numbers, and the last 20 lines", () => {
    const body = [
      ...Array.from({ length: 100 }, (_, i) => `line ${i + 1}`),
      "src/x.ts(3,1): error TS2304: Cannot find name 'y'.",
      ...Array.from({ length: 50 }, (_, i) => `after ${i + 1}`),
    ].join("\n");
    const out = summarizeExec(`${body}\n`, r);
    expect(out).toMatch(/^\[exec\] exit 2 · 1\.2s · 151 lines/);
    expect(out).toContain("log: .parity/logs/x.log");
    expect(out).toContain("L101: src/x.ts(3,1): error TS2304");
    expect(out).toContain("tail (20):");
    expect(out).toContain("after 50\n");
    expect(out).not.toContain("line 50\n");
    expect(out.split("\n").length).toBeLessThan(40);
  });

  it.each([
    ["tsc", "src/a.ts:3:1 - error TS2322: Type 'string' is not assignable"],
    ["biome", "src/a.ts:3:1 lint/suspicious/noExplicitAny ━━━━━━"],
    ["next build", "Failed to compile."],
    ["next build type error", "Type error: Property 'x' does not exist"],
    ["yarn", "error Command failed with exit code 1."],
    ["npm", "npm ERR! code ELIFECYCLE"],
    ["warning", "warning: unused variable"],
  ])("flags a %s line", (_n, line) => {
    const filler = Array.from({ length: 100 }, (_, i) => `ok ${i}`);
    const out = summarizeExec([...filler.slice(0, 5), line, ...filler.slice(5)].join("\n"), r);
    expect(out).toContain(`L6: ${line}`);
  });

  it("false-positive guard: ordinary progress lines are not flagged", () => {
    const calm = Array.from({ length: 100 }, (_, i) => `compiled module ${i} in 12ms`).join("\n");
    const out = summarizeExec(calm, { ...r, code: 0 });
    expect(out).toContain("errors/warnings: 0 matched");
    expect(out).not.toMatch(/ {2}L\d+:/);
  });

  it("prints a flagged line once: only inside the tail when it is there", () => {
    const pad = Array.from({ length: 100 }, (_, i) => `ok ${i}`);
    const out = summarizeExec([...pad, "error: boom", "ok"].join("\n"), r);
    expect(out).toContain("1 matched, 0 before the tail");
    expect(out.match(/error: boom/g)).toHaveLength(1);
  });

  it("returns output under 80 lines and 4 KB whole, with a header, not the last 20", () => {
    const body = Array.from({ length: 40 }, (_, i) => `  "field${i}": ${i},`).join("\n");
    const out = summarizeExec(`${body}\n`, { ...r, code: 0 });
    expect(out).toBe(`[exec] exit 0 · 1.2s · 40 lines\n${body}\n`);
    expect(out).not.toContain("log:"); // nothing was cut, so there is no log to point at
  });

  it("spills at the limit: 81 lines, or 4 KB in one line", () => {
    const eighty = Array.from({ length: 80 }, (_, i) => `l${i}`).join("\n");
    expect(summarizeExec(`${eighty}\n`, r)).not.toContain("tail (");
    expect(summarizeExec(`${eighty}\nl80\n`, r)).toContain("tail (20):");
    expect(summarizeExec(`${"x".repeat(4097)}\n`, r)).toContain("tail (1):");
  });

  it("false-positive guard: an empty JSON `error`/`warnings` field is data, a filled one is a finding", () => {
    const json = Array.from({ length: 120 }, (_, i) => `  {"id": ${i}, "error": null, "warnings": [], "failed": false},`);
    const quiet = summarizeExec(json.join("\n"), { ...r, code: 0 });
    expect(quiet).toContain("errors/warnings: 0 matched");
    const loud = summarizeExec([...json.slice(0, 5), '  {"id": 5, "error": "boom"},', ...json.slice(5)].join("\n"), r);
    expect(loud).toContain('L6:   {"id": 5, "error": "boom"},');
  });

  it("caps the flagged list and says where the rest is", () => {
    const many = Array.from({ length: 100 }, (_, i) => `error number ${i}`).concat(
      Array.from({ length: TAIL_LINES }, () => "ok"),
    );
    const out = summarizeExec(many.join("\n"), r);
    expect(out).toContain("… 60 more: grep -nEi");
  });

  it("cuts a minified single line", () => {
    const out = summarizeExec(`${"x".repeat(5000)} error\n`, r);
    expect(out).toContain("…");
    expect(out.length).toBeLessThan(1000);
  });
});

describe("execCommand", () => {
  const tmps: { cleanup: () => void }[] = [];
  afterEach(() => {
    for (const t of tmps.splice(0)) t.cleanup();
  });
  const run = (argv: string[], stdin?: string) => {
    const tmp = makeTmpDir("parity-exec-");
    tmps.push(tmp);
    const cwd = tmp.path;
    let printed = "";
    const code = execCommand(argv, { cwd, stdin, write: (s) => { printed += s; } });
    const dir = join(cwd, ".parity", "logs");
    const logs = (() => {
      try {
        return readdirSync(dir).map((f) => join(dir, f));
      } catch {
        return [];
      }
    })();
    return { code, printed, logs };
  };

  it("keeps the whole output in the log and prints only the summary", () => {
    const x = run([], "for i in $(seq 400); do echo \"line $i\"; done; echo 'src/x.ts(3,1): error TS2304: boom' >&2; for i in $(seq 30); do echo \"after $i\"; done; exit 3");
    expect(x.code).toBe(3);
    expect(x.logs).toHaveLength(1);
    const full = readFileSync(x.logs[0] as string, "utf8").split("\n").filter(Boolean);
    expect(full).toHaveLength(431);
    expect(x.printed).toContain("exit 3");
    expect(x.printed).toContain("L401"); // an error next to the line that caused it, not appended
    expect(x.printed).toContain(".parity/logs/");
    expect(x.printed).not.toContain("line 100\n");
    expect(x.printed.split("\n").length).toBeLessThan(40);
  });

  it("output that came back whole leaves no log behind; larger output keeps its log", () => {
    const small = run([], "echo hi");
    expect(small.code).toBe(0);
    expect(small.printed).toContain("hi\n");
    expect(small.printed).not.toContain("log:");
    expect(small.logs).toEqual([]); // the loop that would otherwise fill .parity/logs/ with copies
    const big = run([], "for i in $(seq 200); do echo line $i; done");
    expect(big.logs).toHaveLength(1);
    expect(big.printed).toContain("log: .parity/logs/");
  });

  it("argv runs without a shell, so quoting survives and pipes do not exist", () => {
    const x = run(["node", "-e", "console.log(JSON.stringify(process.argv.slice(1))); process.exit(4)", "a b", "c"]);
    expect(x.code).toBe(4);
    expect(x.printed).toContain('["a b","c"]\n');
  });

  it("names the log without leaking a KEY=value or a flag value", () => {
    const x = run([], "TOKEN=hunter2 bash -c 'seq 1 200' --token=hunter2"); // 200 lines, so the log is kept
    expect(x.logs).toHaveLength(1);
    expect(x.logs[0]).not.toContain("hunter2");
  });

  it("exit 127 when the command cannot start, exit 2 with no command", () => {
    expect(run(["definitely-not-a-binary-xyz"]).code).toBe(127);
    expect(run([], "  ").code).toBe(2);
  });
});

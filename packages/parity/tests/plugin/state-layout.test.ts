import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditStateLayout } from "../../src/commands/doctor.ts";
import { stateGetCommand } from "../../src/commands/state.ts";
import {
  MISPLACED,
  PARITY_ENTRIES,
  STATE_KEYS,
  STATE_KEY_NAMES,
  layoutJson,
  misplacedHome,
  renderLayoutTable,
} from "../../src/migrate/state-layout.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe("layout registry", () => {
  it("has a floor and no duplicate names", () => {
    expect(STATE_KEYS.length).toBeGreaterThan(30);
    expect(PARITY_ENTRIES.length).toBeGreaterThan(40);
    for (const list of [STATE_KEYS, PARITY_ENTRIES]) {
      const names = list.map((i) => i.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("every item is read through a parity command; only internal ones have none", () => {
    for (const i of [...STATE_KEYS, ...PARITY_ENTRIES]) {
      if (i.read === null) expect(i.internal, `${i.name} has no reader and is not internal`).toBe(true);
      else expect(i.read, i.name).toMatch(/^parity [a-z]/);
      expect(i.owner.length, `${i.name} has no owner`).toBeGreaterThan(3);
    }
  });

  it("the append-only data (events, usage, job logs) is marked and never has a whole-file reader", () => {
    const grows = PARITY_ENTRIES.filter((e) => e.neverReadWhole).map((e) => e.name);
    expect(grows.length).toBeGreaterThan(5);
    for (const n of ["events.jsonl", "llm-usage.jsonl", "jobs/"]) expect(grows).toContain(n);
    const events = PARITY_ENTRIES.find((e) => e.name === "events.jsonl");
    expect(events?.read).toMatch(/--limit/);
  });

  it("every documented migration.json key (SKILL.md State schema) is registered", () => {
    const skill = read("skills/migration-orchestrator/SKILL.md");
    const block = skill.slice(skill.indexOf("## State schema"));
    const jsonc = block.slice(block.indexOf("```jsonc") + 8, block.indexOf("```", block.indexOf("```jsonc") + 8));
    const documented = [...jsonc.matchAll(/^ {2}"([A-Za-z]+)":/gm)].map((m) => m[1] as string);
    expect(documented.length).toBeGreaterThan(25);
    for (const k of documented) expect(STATE_KEY_NAMES, `SKILL.md documents "${k}"`).toContain(k);
    // keys the code reads or writes that the schema block does not list
    for (const k of ["decisions", "pagesClosed", "siteIndex", "platform", "siteProfile"])
      expect(STATE_KEY_NAMES).toContain(k);
  });

  it("every `state.<key>` the skills, agents and commands name is a registered key", () => {
    const files = [
      ...walk(join(root, "skills/migration-orchestrator")),
      ...walk(join(root, "agents")),
      ...walk(join(root, "commands")),
    ].filter((f) => f.endsWith(".md") && !f.endsWith("state-layout.md"));
    expect(files.length).toBeGreaterThan(25);
    // not keys: a sentence ("state.json"), a JS method call
    const NOT_KEYS = new Set(["json", "md", "js", "ts"]);
    const seen = new Set<string>();
    const unknown: string[] = [];
    for (const f of files)
      for (const m of read(relative(root, f)).matchAll(/\bstate\.([A-Za-z]+)/g)) {
        const k = m[1] as string;
        if (NOT_KEYS.has(k)) continue;
        seen.add(k);
        if (!STATE_KEY_NAMES.includes(k)) unknown.push(`${relative(root, f)}: state.${k}`);
      }
    expect(seen.size).toBeGreaterThan(15);
    expect(unknown).toEqual([]);
  });

  it("every reader command exists in the real CLI tree, with the flags it names", async () => {
    const { program } = await import("../../src/cli.ts");
    const resolveCmd = (read: string): string | null => {
      let cmd: Command = program;
      for (const tok of read.replace(/^parity /, "").split(/\s+/)) {
        if (tok.startsWith("-")) break;
        if (cmd.commands.length === 0 || tok.startsWith("<") || /^[0-9]/.test(tok)) break;
        const sub = cmd.commands.find((c) => c.name() === tok);
        if (!sub) {
          // an argument of a command that also has subcommands (e.g. `parity state get x`): no
          // sub-command by that name and none expected → must not happen
          return `no command "${tok}" under "${cmd.name()}"`;
        }
        cmd = sub;
      }
      for (const flag of read.match(/--[a-z-]+/g) ?? []) {
        if (!cmd.options.some((o) => o.long === flag)) return `"${cmd.name()}" has no ${flag}`;
      }
      return null;
    };
    const readers = [...STATE_KEYS, ...PARITY_ENTRIES].filter((i) => i.read);
    expect(readers.length).toBeGreaterThan(50);
    const broken = readers.map((i) => [i.name, resolveCmd(i.read as string)] as const).filter(([, e]) => e);
    expect(broken).toEqual([]);
  });

  it("the generated hook JSON and skill table match the registry (run `bun run sync-state-layout`)", () => {
    expect(read("hooks/lib/state-layout.json")).toBe(`${JSON.stringify(layoutJson(), null, 2)}\n`);
    expect(read("skills/migration-orchestrator/state-layout.md")).toBe(renderLayoutTable());
  });

  it("the orchestrator skill points at the table by path", () => {
    expect(read("skills/migration-orchestrator/SKILL.md")).toContain("skills/migration-orchestrator/state-layout.md");
  });
});

describe("parity doctor", () => {
  const mkParity = (state: Record<string, unknown>, extra: (dir: string) => void = () => {}) => {
    const dir = join(tmp("parity-doctor-"), ".parity");
    mkdirSync(dir);
    writeFileSync(join(dir, "migration.json"), JSON.stringify(state));
    extra(dir);
    return dir;
  };

  it("flags scopePages and a .local.json copy with the right home, and ignores attic/", () => {
    const dir = mkParity({ phase: "porting", scopePages: ["/a"], round3: {} }, (d) => {
      mkdirSync(join(d, "attic"));
      writeFileSync(join(d, "attic", "scopePages.json"), "{}");
      writeFileSync(join(d, "migration-plan.local.json"), "{}");
      writeFileSync(join(d, "foo.local.json"), "{}");
      mkdirSync(join(d, "golden-foo-v2"));
    });
    const r = auditStateLayout(dir);
    if ("error" in r) throw new Error(r.error);
    expect(r.checked.keys).toBe(3); // floor: it looked at the keys
    const by = new Map(r.findings.map((f) => [f.name, f]));
    expect(by.get("scopePages")?.home).toMatch(/routes\.json/);
    expect(by.get("round3")?.home).toMatch(/rounds\//);
    expect(by.get("foo.local.json")).toBeDefined();
    expect(by.get("migration-plan.local.json")?.home).toMatch(/migration-plan\.json/);
    expect(by.get("golden-foo-v2/")?.home).toMatch(/OUTSIDE/);
    expect([...by.keys()].some((n) => n.includes("attic"))).toBe(false);
    expect(by.has("phase")).toBe(false);
  });

  it("FALSE POSITIVE guard: a clean layout reports nothing, a scoped sub-plan dir is not a stray", () => {
    const dir = mkParity({ phase: "porting", siteProfile: "content", intake: { path: "intake.json", confirmedBy: "owner" } }, (d) => {
      writeFileSync(join(d, "routes.json"), "{}");
      writeFileSync(join(d, "events.jsonl"), "");
      mkdirSync(join(d, "rounds"));
      mkdirSync(join(d, "attic"));
      mkdirSync(join(d, "checkout-flow"));
      writeFileSync(join(d, "checkout-flow", "migration-plan.json"), "{}");
      writeFileSync(join(d, ".gitignore"), "*");
    });
    const r = auditStateLayout(dir);
    if ("error" in r) throw new Error(r.error);
    expect(r.checked.entries).toBeGreaterThan(3);
    expect(r.findings).toEqual([]);
  });

  it("an intake that carries more than the pointer is reported as a copy", () => {
    const r = auditStateLayout(mkParity({ intake: { path: "intake.json", confirmedBy: "o", scope: { pages: ["/x"] } } }));
    if ("error" in r) throw new Error(r.error);
    expect(r.findings.map((f) => f.name)).toEqual(["intake"]);
    expect(r.findings[0]?.message).toMatch(/pointer/);
  });

  it("nothing to check is an error, never a clean pass", () => {
    const dir = tmp("parity-doctor-empty-");
    expect(auditStateLayout(dir)).toHaveProperty("error");
  });

  it("every misplaced hint matches at least one name it was written for", () => {
    expect(MISPLACED.length).toBeGreaterThan(5);
    for (const [name, rx] of [["scopePages", 0], ["round4", 1], ["golden-x-v3", 2], ["phaseLog", 3], ["x.pid", 8]] as const) {
      expect(misplacedHome(name), name).toBe(MISPLACED[rx]?.home);
    }
    expect(misplacedHome("scope")).toBeNull(); // the registered key is not a stray
    expect(misplacedHome("phase")).toBeNull();
  });
});

describe("write guard hook (state-layout-guard.mjs)", () => {
  const script = join(root, "hooks", "state-layout-guard.mjs");
  const run = (input: Record<string, unknown>) => {
    const out = execFileSync("node", [script], { input: JSON.stringify(input), encoding: "utf8" });
    const parsed = out ? JSON.parse(out).hookSpecificOutput : {};
    return { denied: parsed.permissionDecision === "deny", reason: parsed.permissionDecisionReason as string | undefined, warning: parsed.additionalContext as string | undefined };
  };
  const stateFile = (state: unknown) => {
    const d = tmp("parity-guard-");
    mkdirSync(join(d, ".parity"));
    const f = join(d, ".parity", "migration.json");
    writeFileSync(f, JSON.stringify(state, null, 2));
    return f;
  };
  const write = (f: string, content: unknown) => ({ tool_name: "Write", tool_input: { file_path: f, content: JSON.stringify(content) } });

  it("denies a Write that introduces an unregistered key, and says where the data lives", () => {
    const f = stateFile({ phase: "porting" });
    const r = run(write(f, { phase: "porting", scopePages: ["/a"] }));
    expect(r.denied).toBe(true);
    expect(r.reason).toMatch(/scopePages/);
    expect(r.reason).toMatch(/routes\.json/);
    expect(r.reason).toMatch(/parity state get/);
  });

  it("denies a new key arriving through an Edit and through a MultiEdit", () => {
    const f = stateFile({ phase: "porting" });
    const edit = run({ tool_name: "Edit", tool_input: { file_path: f, old_string: '"phase": "porting"', new_string: '"phase": "porting",\n  "round4": {}' } });
    expect(edit.denied).toBe(true);
    expect(edit.reason).toMatch(/rounds\//);
    const multi = run({ tool_name: "MultiEdit", tool_input: { file_path: f, edits: [{ old_string: '"porting"', new_string: '"fix"' }, { old_string: '"fix"', new_string: '"fix", "notes": []' }] } });
    expect(multi.denied).toBe(true);
  });

  it("denies a pointer key that grows a copy of the file it points to", () => {
    const f = stateFile({ intake: { path: "intake.json", confirmedBy: "o" } });
    const r = run(write(f, { intake: { path: "intake.json", confirmedBy: "o", scope: { pages: ["/a"] } } }));
    expect(r.denied).toBe(true);
    expect(r.reason).toMatch(/pointer/);
  });

  it("FALSE POSITIVE guard: registered keys, legacy keys already on disk and other files pass", () => {
    const f = stateFile({ phase: "porting", legacyNote: "x" });
    expect(run(write(f, { phase: "fix", legacyNote: "x", siteProfile: "content", queue: [] })).denied).toBe(false);
    expect(STATE_KEY_NAMES).toContain("queue"); // the registry really has what was written above
    const other = join(tmp("parity-guard-other-"), "package.json");
    expect(run(write(other, { anything: 1 })).denied).toBe(false);
    expect(run({ tool_name: "Read", tool_input: { file_path: f } }).denied).toBe(false);
  });

  it("WARNS (does not deny) when it cannot see the resulting file", () => {
    const f = stateFile({ phase: "porting" });
    const r = run({ tool_name: "Edit", tool_input: { file_path: f, old_string: "not in the file", new_string: '"scopePages": 1' } });
    expect(r.denied).toBe(false);
    expect(r.warning).toMatch(/could NOT verify/);
    const notJson = run({ tool_name: "Write", tool_input: { file_path: f, content: "{ nope" } });
    expect(notJson.denied).toBe(false);
    expect(notJson.warning).toMatch(/could NOT verify/);
  });

  it("is wired in hooks.json for Write, Edit and MultiEdit", () => {
    const hooks = JSON.parse(read("hooks/hooks.json")).hooks.PreToolUse as { matcher: string; hooks: { command: string }[] }[];
    const entry = hooks.find((h) => h.hooks.some((x) => x.command.includes("state-layout-guard.mjs")));
    expect(entry?.matcher).toBe("Write|Edit|MultiEdit");
  });
});

describe("parity state get", () => {
  afterEach(() => vi.restoreAllMocks());
  const mk = () => {
    const dir = join(tmp("parity-state-"), ".parity");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "porting", siteProfile: "content", queue: new Array(200).fill({ id: "x".repeat(50) }) }),
    );
    const ev = (type: string, i: number) => JSON.stringify({ ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), type });
    writeFileSync(join(dir, "events.jsonl"), [...Array.from({ length: 80 }, (_, i) => ev("note", i)), ev("phase-change", 81), ev("round-summary", 82)].join("\n"));
    return dir;
  };
  const capture = (fn: () => number) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = fn();
    return { code, out: log.mock.calls.map((c) => c.join(" ")).join("\n"), err: err.mock.calls.map((c) => c.join(" ")).join("\n") };
  };

  it("returns ONE key, never the file", () => {
    const dir = mk();
    const r = capture(() => stateGetCommand({ dir, name: "siteProfile", json: true }));
    expect(r.code).toBe(0);
    expect(r.out).toBe('"content"');
    expect(r.out.length).toBeLessThan(50); // the file is several KB; the answer is the value
  });

  it("an unregistered name exits 2 with the place that data lives; nothing is printed", () => {
    const dir = mk();
    const r = capture(() => stateGetCommand({ dir, name: "scopePages" }));
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/not registered/);
    expect(r.err).toMatch(/routes\.json/);
  });

  it("a registered key that is not set prints null and says so on stderr", () => {
    const r = capture(() => stateGetCommand({ dir: mk(), name: "milestones", json: true }));
    expect(r.code).toBe(0);
    expect(r.out).toBe("null");
    expect(r.err).toMatch(/not set/);
  });

  it("events are filtered by type, since and limit, and bounded by default", () => {
    const dir = mk();
    const all = capture(() => stateGetCommand({ dir, name: "events.jsonl", json: true }));
    expect(JSON.parse(all.out)).toHaveLength(50); // default limit: 82 events recorded, 50 shown
    expect(all.err).toMatch(/50 of 82/);
    const typed = capture(() => stateGetCommand({ dir, name: "events.jsonl", json: true, type: "phase-change,round-summary" }));
    expect(JSON.parse(typed.out).map((e: { type: string }) => e.type)).toEqual(["phase-change", "round-summary"]);
    const since = capture(() => stateGetCommand({ dir, name: "events.jsonl", json: true, since: "2026-01-01T01:19:00Z" }));
    expect(JSON.parse(since.out)).toHaveLength(3);
    const limited = capture(() => stateGetCommand({ dir, name: "events.jsonl", json: true, type: "note", limit: 2 }));
    expect(JSON.parse(limited.out)).toHaveLength(2);
  });

  it("filters on a non-event name are refused, and an empty match says it is empty", () => {
    const dir = mk();
    expect(capture(() => stateGetCommand({ dir, name: "phase", type: "x" })).code).toBe(2);
    const none = capture(() => stateGetCommand({ dir, name: "events.jsonl", json: true, type: "does-not-exist" }));
    expect(none.out).toBe("[]");
    expect(none.err).toMatch(/0 of 0 matching/);
  });
});

/**
 * Item 7: one reader per datum. An agent, skill or command that tells an agent to open a registered
 * file raw (`cat`, `jq`, "Read `.parity/x.json`") bypasses the reader, and for the files that only
 * grow it costs tens of thousands of tokens. The scan is a heuristic on lines, so the allowlist below
 * is the escape hatch: each entry says why that line is not an instruction to read the file.
 */
describe("no raw read of a registered datum in agents, skills and commands", () => {
  const files = [
    ...walk(join(root, "agents")),
    ...walk(join(root, "commands")),
    ...walk(join(root, "skills")).filter((f) => !f.includes("/skills/knowledge/")),
  ].filter((f) => f.endsWith(".md") && !f.endsWith("state-layout.md"));

  // registered files that have a reader, or that only grow
  const names = PARITY_ENTRIES.filter((e) => e.kind === "file" && (e.read !== null || e.neverReadWhole)).map((e) => e.name);
  const READ_VERB = /\b(cat|jq|read|reads|Read|open|opens|parse|parses|load|loads)\b/;
  const POINTS_AT_COMMAND = /parity [a-z]+/;

  const ALLOW: { file: string; includes: string; why: string }[] = [
    { file: "agents/runner.md", includes: "Never cat `migration.json`", why: "a prohibition, not an instruction to read" },
    { file: "skills/knowledge-map/context-budget.md", includes: "Never read `migration.json`", why: "a prohibition, not an instruction to read" },
    { file: "skills/migration-orchestrator/SKILL.md", includes: "events all read `migration-plan.json`", why: "describes what the cockpit commands read" },
    { file: "skills/migration-orchestrator/SKILL.md", includes: "The cockpit's live feed reads", why: "describes the cockpit daemon" },
    { file: "skills/migration-orchestrator/SKILL.md", includes: '"intake": null,', why: "the State schema block itself" },
    { file: "skills/migration-orchestrator/phases/repo-setup.md", includes: "the cockpit reads `source.repo`", why: "describes the cockpit, the agent only WRITES the key" },
  ];

  const hits = files.flatMap((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .flatMap((line, i) => {
        const named = names.find((n) => new RegExp(`(^|[^A-Za-z0-9_-])${n.replace(/[.]/g, "\\.")}(?![A-Za-z0-9_-])`).test(line));
        if (!named || !READ_VERB.test(line) || POINTS_AT_COMMAND.test(line)) return [];
        return [{ file: relative(root, f), line: i + 1, text: line.trim(), named }];
      }),
  );

  it("scans a real corpus", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(names.length).toBeGreaterThan(10);
    expect(names).toContain("migration.json");
    expect(names).toContain("events.jsonl");
  });

  it("finds no raw read outside the justified allowlist", () => {
    const unjustified = hits.filter((h) => !ALLOW.some((a) => a.file === h.file && h.text.includes(a.includes)));
    expect(unjustified.map((h) => `${h.file}:${h.line} [${h.named}] ${h.text.slice(0, 120)}`)).toEqual([]);
  });

  it("the allowlist stays small and every entry still matches a real line (no stale excuses)", () => {
    expect(ALLOW.length).toBeLessThan(10);
    for (const a of ALLOW)
      expect(hits.some((h) => h.file === a.file && h.text.includes(a.includes)), `stale allowlist entry: ${a.file} ${a.includes}`).toBe(true);
  });

  it("the scan itself catches a raw read (it is not vacuous)", () => {
    const sample = "Read `.parity/migration.json` and `cat .parity/events.jsonl`";
    const named = names.filter((n) => sample.includes(n));
    expect(named).toEqual(expect.arrayContaining(["migration.json", "events.jsonl"]));
    expect(READ_VERB.test(sample) && !POINTS_AT_COMMAND.test(sample)).toBe(true);
  });
});

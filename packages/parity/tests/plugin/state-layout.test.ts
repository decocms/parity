import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditStateLayout } from "../../src/commands/doctor.ts";
import { stateGetCommand, stateSetCommand } from "../../src/commands/state.ts";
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
    expect(by.get("golden-foo-v2/")?.home).toMatch(/golden replace/);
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

  it("the keys and dirs a real migration grew have a home (#885)", () => {
    const strays = { goLiveNotes: /cutover/, routingConflicts: /parity question add/, lockfiles: /conventions\.rules/ };
    const dir = mkParity({ phase: "go-live", ...Object.fromEntries(Object.keys(strays).map((k) => [k, []])) }, (d) => {
      mkdirSync(join(d, "briefs"));
      mkdirSync(join(d, "migrate", "www.example.com"), { recursive: true });
    });
    const r = auditStateLayout(dir);
    if ("error" in r) throw new Error(r.error);
    expect(r.checked.entries).toBe(3); // floor: migration.json and both dirs were looked at
    expect(r.findings.map((f) => f.name).sort()).toEqual(Object.keys(strays).sort());
    for (const [k, home] of Object.entries(strays)) expect(r.findings.find((f) => f.name === k)?.home, k).toMatch(home);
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

describe("parity state set / merge — the one writer", () => {
  afterEach(() => vi.restoreAllMocks());
  const mk = (state: Record<string, unknown>) => {
    const d = join(tmp("parity-set-"), ".parity");
    mkdirSync(d);
    writeFileSync(join(d, "migration.json"), JSON.stringify(state));
    return d;
  };
  const stateOf = (d: string) => JSON.parse(readFileSync(join(d, "migration.json"), "utf8"));
  const events = (d: string) => {
    try {
      return readFileSync(join(d, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const quiet = () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    return vi.spyOn(console, "error").mockImplementation(() => {});
  };

  it("sets one registered key, keeps the rest, and logs a short state-set event", () => {
    quiet();
    const d = mk({ phase: "porting", queue: [] });
    expect(stateSetCommand({ dir: d, key: "phase", json: '"fix"' })).toBe(0);
    expect(stateOf(d)).toEqual({ phase: "fix", queue: [] });
    const ev = events(d).filter((e) => e.type === "state-set");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ key: "phase" });
    expect(JSON.stringify(ev[0]).length).toBeLessThan(120); // short: never the value
  });

  it("refuses an unregistered key with its home, and writes nothing", () => {
    const err = quiet();
    const d = mk({ phase: "porting" });
    expect(stateSetCommand({ dir: d, key: "scopePages", json: '["/a"]' })).toBe(2);
    expect(String(err.mock.calls.at(-1)?.[0])).toMatch(/routes\.json/);
    expect(stateOf(d)).toEqual({ phase: "porting" });
    expect(events(d)).toEqual([]);
  });

  it("merge with no key applies several registered keys in ONE write, and one bad key stops all of them", () => {
    quiet();
    const d = mk({ phase: "porting", round: 1 });
    expect(stateSetCommand({ dir: d, merge: true, json: '{"phase":"fix","round":2}' })).toBe(0);
    expect(stateOf(d)).toEqual({ phase: "fix", round: 2 });
    expect(events(d).filter((e) => e.type === "state-set").map((e) => e.key)).toEqual(["phase", "round"]);
    expect(stateSetCommand({ dir: d, merge: true, json: '{"phase":"done","round3":{}}' })).toBe(2);
    expect(stateOf(d)).toEqual({ phase: "fix", round: 2 }); // all or nothing
  });

  it("merge <key> folds into the existing object, and a pointer key cannot grow a copy", () => {
    const err = quiet();
    const d = mk({ cms: { siteId: "x" }, intake: { path: "intake.json", confirmedBy: "o" } });
    expect(stateSetCommand({ dir: d, key: "cms", merge: true, json: '{"branchId":"b1"}' })).toBe(0);
    expect(stateOf(d).cms).toEqual({ siteId: "x", branchId: "b1" });
    expect(stateSetCommand({ dir: d, key: "intake", merge: true, json: '{"scope":{"pages":["/a"]}}' })).toBe(2);
    expect(String(err.mock.calls.at(-1)?.[0])).toMatch(/pointer/);
    expect(stateOf(d).intake).toEqual({ path: "intake.json", confirmedBy: "o" });
  });

  it("never rewrites source.snapshot, but lets reconciledTo advance", () => {
    quiet();
    const d = mk({ source: { snapshot: "abc", reconciledTo: "abc" } });
    expect(stateSetCommand({ dir: d, key: "source", merge: true, json: '{"snapshot":"def"}' })).toBe(2);
    expect(stateSetCommand({ dir: d, key: "source", merge: true, json: '{"reconciledTo":"def"}' })).toBe(0);
    expect(stateOf(d).source).toEqual({ snapshot: "abc", reconciledTo: "def" });
  });

  it("needs exactly one value source and valid JSON", () => {
    quiet();
    const d = mk({ phase: "porting" });
    expect(stateSetCommand({ dir: d, key: "phase" })).toBe(2);
    expect(stateSetCommand({ dir: d, key: "phase", json: "{nope" })).toBe(2);
    expect(stateSetCommand({ dir: join(d, "missing"), key: "phase", json: '"x"' })).toBe(2);
    expect(stateOf(d)).toEqual({ phase: "porting" });
  });
});

describe("Bash safety net (state-stray-key.mjs)", () => {
  const script = join(root, "hooks", "state-stray-key.mjs");
  const call = (phase: "PreToolUse" | "PostToolUse", file: string, command: string) => {
    const out = execFileSync("node", [script], {
      input: JSON.stringify({ hook_event_name: phase, tool_name: "Bash", tool_use_id: "toolu_t1", session_id: "s-t1", cwd: join(file, "..", ".."), tool_input: { command } }),
      encoding: "utf8",
    });
    return out ? (JSON.parse(out).hookSpecificOutput as { additionalContext?: string }) : {};
  };
  const mk = (state: unknown) => {
    const d = tmp("parity-stray-");
    mkdirSync(join(d, ".parity"));
    const f = join(d, ".parity", "migration.json");
    writeFileSync(f, JSON.stringify(state));
    return f;
  };
  const events = (f: string) => {
    try {
      return readFileSync(join(f, "..", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  // What the shell command does to the file between the Pre and the Post hook.
  const shellWrites = (f: string, mutate: (s: Record<string, unknown>) => void) => {
    const s = JSON.parse(readFileSync(f, "utf8"));
    mutate(s);
    writeFileSync(f, JSON.stringify(s));
  };
  const CMD = "jq '.scopePages=[\"/a\"]' .parity/migration.json > /tmp/x && mv /tmp/x .parity/migration.json";

  it("a shell write that introduces scopePages gets a warning and a state-stray-key event", () => {
    const f = mk({ phase: "porting", legacyNote: "x" });
    expect(call("PreToolUse", f, CMD)).toEqual({});
    shellWrites(f, (s) => {
      s.scopePages = ["/a"];
    });
    const post = call("PostToolUse", f, CMD);
    expect(post.additionalContext).toMatch(/scopePages/);
    expect(post.additionalContext).toMatch(/routes\.json/); // where the data lives
    expect(post.additionalContext).toMatch(/parity state/); // how to remove it
    const ev = events(f).filter((e) => e.type === "state-stray-key");
    expect(ev).toHaveLength(1); // floor before the key assertion
    expect(ev[0]).toMatchObject({ key: "scopePages" });
  });

  it("FALSE POSITIVE guard: a registered key, a legacy key already on disk, and an unrelated command produce nothing", () => {
    const f = mk({ phase: "porting", legacyNote: "x" });
    call("PreToolUse", f, CMD);
    shellWrites(f, (s) => {
      s.phase = "fix";
      s.queue = [];
      s.legacyNote = "changed";
    });
    expect(call("PostToolUse", f, CMD)).toEqual({});
    expect(events(f)).toEqual([]);
    // no mention of migration.json: no snapshot, and even a stray key that appears is not this hook's business
    expect(call("PreToolUse", f, "ls -la")).toEqual({});
    shellWrites(f, (s) => {
      s.scopePages = [];
    });
    expect(call("PostToolUse", f, "ls -la")).toEqual({});
    expect(events(f)).toEqual([]);
  });

  it("a shell write of a `gates…` key is a registered family: no warning, no event", () => {
    const f = mk({ phase: "fix" });
    call("PreToolUse", f, CMD);
    shellWrites(f, (s) => {
      s.gatesPr41 = { pr: 41 };
    });
    expect(call("PostToolUse", f, CMD)).toEqual({});
    expect(events(f)).toEqual([]);
  });

  it("flags a pointer key that grew a copy through the shell", () => {
    const f = mk({ intake: { path: "intake.json", confirmedBy: "o" } });
    call("PreToolUse", f, CMD);
    shellWrites(f, (s) => {
      (s.intake as Record<string, unknown>).scope = { pages: [] };
    });
    expect(call("PostToolUse", f, CMD).additionalContext).toMatch(/pointer/);
    expect(events(f).map((e) => e.key)).toEqual(["intake"]);
  });

  it("without a snapshot it compares against nothing and stays silent", () => {
    const f = mk({ phase: "porting" });
    shellWrites(f, (s) => {
      s.scopePages = [];
    });
    expect(call("PostToolUse", f, CMD)).toEqual({});
  });

  it("is wired for PreToolUse and PostToolUse on Bash", () => {
    const hooks = JSON.parse(read("hooks/hooks.json")).hooks as Record<string, { matcher: string; hooks: { command: string }[] }[]>;
    for (const phase of ["PreToolUse", "PostToolUse"]) {
      const entry = hooks[phase]?.find((h) => h.hooks.some((x) => x.command.includes("state-stray-key.mjs")));
      expect(entry?.matcher, phase).toBe("Bash");
    }
  });
});

describe("no raw write of migration.json in agents, skills and commands", () => {
  const files = [
    ...walk(join(root, "agents")),
    ...walk(join(root, "commands")),
    ...walk(join(root, "skills")).filter((f) => !f.includes("/skills/knowledge/")),
  ].filter((f) => f.endsWith(".md") && !f.endsWith("state-layout.md"));

  // A line that names the state file AND a way of writing it by hand.
  const WRITES = [
    /\bjq\b[^\n]*(>|\|\s*sponge|-i\b)/,
    /\b(mv|cp|tee)\b/,
    /\bsed\s+-i\b/,
    /json\.dump|writeFileSync|open\([^)]*['"]w/,
    /(^|\s)>>?\s*\S*migration\.json/,
    /\b(Edit|MultiEdit|Write)\b/,
    /\b(write|writes|rewrite|update|edit)\b[^.\n]*`?[^\s`]*migration\.json/i,
  ];
  // Empty on purpose: the rule that forbids a hand write is written without naming the file on the same line.
  const ALLOW: { file: string; includes: string; why: string }[] = [];
  const hits = files.flatMap((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .flatMap((line, i) =>
        /migration\.json/.test(line) && !/parity state (set|merge)/.test(line) && WRITES.some((rx) => rx.test(line))
          ? [{ file: relative(root, f), line: i + 1, text: line.trim() }]
          : [],
      ),
  );

  it("scans a real corpus", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.endsWith("migration-orchestrator/SKILL.md"))).toBe(true);
  });

  it("finds no raw write outside the justified allowlist", () => {
    const unjustified = hits.filter((h) => !ALLOW.some((a) => a.file === h.file && h.text.includes(a.includes)));
    expect(unjustified.map((h) => `${h.file}:${h.line} ${h.text.slice(0, 130)}`)).toEqual([]);
  });

  it("the allowlist stays small and every entry still matches a real line", () => {
    expect(ALLOW.length).toBeLessThan(5);
    for (const a of ALLOW)
      expect(hits.some((h) => h.file === a.file && h.text.includes(a.includes)), `stale allowlist entry: ${a.file} ${a.includes}`).toBe(true);
  });

  it("the scan itself catches the real patterns (it is not vacuous)", () => {
    for (const sample of [
      "jq '.x=1' .parity/migration.json > tmp && mv tmp .parity/migration.json",
      "python3 - <<EOF  json.dump(state, open('.parity/migration.json','w'))",
      "sed -i 's/a/b/' .parity/migration.json",
      "Write or update `.parity/migration.json`.",
    ])
      expect(WRITES.some((rx) => rx.test(sample)) && /migration\.json/.test(sample), sample).toBe(true);
  });
});

describe("state writer: lists only grow, first write, key families", () => {
  afterEach(() => vi.restoreAllMocks());
  const quiet = () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    return vi.spyOn(console, "error").mockImplementation(() => {});
  };
  const mk = (state?: Record<string, unknown>) => {
    const d = join(tmp("parity-grow-"), ".parity");
    mkdirSync(d);
    if (state) writeFileSync(join(d, "migration.json"), JSON.stringify(state));
    return d;
  };
  const stateOf = (d: string) => JSON.parse(readFileSync(join(d, "migration.json"), "utf8"));
  const old = { date: "2026-01-01", delegated: true, why: "owner delegated" };

  it("merge REFUSES a list, so a delegated decision is never dropped; append keeps the old ones", () => {
    const err = quiet();
    const d = mk({ decisions: [old], queue: [{ id: "a" }] });
    expect(stateSetCommand({ dir: d, merge: true, json: '{"decisions":[{"date":"2026-02-02"}]}' })).toBe(2);
    expect(String(err.mock.calls.at(-1)?.[0])).toMatch(/state append/);
    expect(stateOf(d).decisions).toEqual([old]); // floor: the old entry is really there to lose
    expect(stateSetCommand({ dir: d, key: "decisions", merge: true, json: "[]" })).toBe(2);
    // a null or a scalar over a list erased the delegated decision too
    for (const v of ["null", '"x"', "0", '{"a":1}'])
      expect(stateSetCommand({ dir: d, merge: true, json: `{"decisions":${v}}` }), v).toBe(2);
    expect(stateOf(d).decisions).toEqual([old]);
    expect(stateSetCommand({ dir: d, append: true, json: '{"decisions":{"date":"2026-02-02"},"queue":[{"id":"b"},{"id":"c"}]}' })).toBe(0);
    expect(stateOf(d).decisions).toEqual([old, { date: "2026-02-02" }]);
    expect(stateOf(d).queue.map((c: { id: string }) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("append creates an absent list and refuses a key that is not a list", () => {
    quiet();
    const d = mk({ phase: "porting" });
    expect(stateSetCommand({ dir: d, key: "queue", append: true, json: '{"id":"a"}' })).toBe(0);
    expect(stateOf(d).queue).toEqual([{ id: "a" }]);
    expect(stateSetCommand({ dir: d, key: "phase", append: true, json: '"x"' })).toBe(2);
  });

  it("merge shallow-merges objects and replaces scalars, without losing sibling sub-keys", () => {
    quiet();
    const d = mk({ autonomy: { mode: "autonomous", decisions: "delegated" }, phase: "porting" });
    expect(stateSetCommand({ dir: d, merge: true, json: '{"autonomy":{"mode":"supervised"},"phase":"fix"}' })).toBe(0);
    expect(stateOf(d)).toEqual({ autonomy: { mode: "supervised", decisions: "delegated" }, phase: "fix" });
  });

  it("the first write of a migration works: `{}` is created when .parity/ exists, --init creates .parity/ too", () => {
    quiet();
    const d = mk(); // .parity/ exists, no migration.json
    expect(existsSync(join(d, "migration.json"))).toBe(false);
    expect(stateSetCommand({ dir: d, merge: true, json: '{"phase":"discovery"}' })).toBe(0);
    expect(stateOf(d)).toEqual({ phase: "discovery" });
    const fresh = join(tmp("parity-init-"), ".parity");
    expect(stateSetCommand({ dir: fresh, merge: true, json: '{"phase":"discovery"}' })).toBe(2); // no dir, no --init
    expect(stateSetCommand({ dir: fresh, merge: true, json: '{"phase":"discovery"}', init: true })).toBe(0);
    expect(stateOf(fresh)).toEqual({ phase: "discovery" });
  });

  it("every `gates…` key is a registered family (the code reads them all); a look-alike is not", () => {
    quiet();
    const d = mk({ phase: "fix" });
    expect(stateSetCommand({ dir: d, key: "gatesPr41", json: '{"pr":41,"ok":true}' })).toBe(0);
    expect(stateSetCommand({ dir: d, key: "gateway", json: "1" })).toBe(2);
    const audit = auditStateLayout(d);
    if ("error" in audit) throw new Error(audit.error);
    expect(audit.checked.keys).toBe(2); // floor
    expect(audit.findings).toEqual([]);
  });

  it("productionUrl points at target.productionUrl, never at source.prodUrl", () => {
    expect(misplacedHome("productionUrl")).toMatch(/target\.productionUrl/);
    expect(misplacedHome("productionUrl")).toMatch(/NOT source\.prodUrl/);
  });

  it("the doctor does not call an empty state clean", () => {
    const d = mk({});
    const r = auditStateLayout(d);
    expect("error" in r).toBe(true);
  });
});

describe("hooks run through a symlink and a path with a space (the dev install)", () => {
  const linked = (name: string) => {
    const dir = join(tmp("parity-link-"), "my plugin");
    mkdirSync(dir);
    const link = join(dir, name);
    symlinkSync(join(root, "hooks", name), link);
    return link;
  };

  it("state-layout-guard.mjs still denies a new key", () => {
    const d = tmp("parity-linked-state-");
    mkdirSync(join(d, ".parity"));
    const f = join(d, ".parity", "migration.json");
    writeFileSync(f, JSON.stringify({ phase: "fix" }));
    const out = execFileSync("node", [linked("state-layout-guard.mjs")], {
      input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: f, content: JSON.stringify({ phase: "fix", scopePages: [] }) } }),
      encoding: "utf8",
    });
    expect(out).not.toBe(""); // floor: it spoke at all
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("state-stray-key.mjs still reports a stray key", () => {
    const script = linked("state-stray-key.mjs");
    const d = tmp("parity-linked-stray-");
    mkdirSync(join(d, ".parity"));
    const f = join(d, ".parity", "migration.json");
    writeFileSync(f, JSON.stringify({ phase: "fix" }));
    const run = (phase: string) =>
      execFileSync("node", [script], {
        input: JSON.stringify({ hook_event_name: phase, tool_name: "Bash", tool_use_id: "toolu_link", session_id: "s-link", cwd: d, tool_input: { command: "jq . .parity/migration.json" } }),
        encoding: "utf8",
      });
    run("PreToolUse");
    writeFileSync(f, JSON.stringify({ phase: "fix", scopePages: [] }));
    expect(run("PostToolUse")).toMatch(/scopePages/);
  });

  it("drops snapshots an hour old (a Pre another hook denied never gets its Post)", () => {
    const snaps = join(tmpdir(), "parity-state-snap");
    mkdirSync(snaps, { recursive: true });
    const stale = join(snaps, "stale-test-orphan.json");
    writeFileSync(stale, "{}");
    const past = new Date(Date.now() - 2 * 3600_000);
    utimesSync(stale, past, past);
    expect(existsSync(stale)).toBe(true);
    const d = tmp("parity-sweep-");
    mkdirSync(join(d, ".parity"));
    writeFileSync(join(d, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
    execFileSync("node", [join(root, "hooks", "state-stray-key.mjs")], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_sweep", session_id: "s-sweep", cwd: d, tool_input: { command: "cat .parity/migration.json" } }),
    });
    expect(existsSync(stale)).toBe(false);
  });
});

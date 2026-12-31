import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const read = (...seg: string[]) => readFileSync(resolve(root, ...seg), "utf8");

// The map is only useful while it is complete: a skill or knowledge file nobody
// lists is one no agent is ever sent to. The subject here is a filesystem walk,
// out of the reader's sight, so it gets a floor (AGENTS.md enumeration rule).
function walk(dir: string): string[] {
  return readdirSync(resolve(root, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => join(e.parentPath, e.name).slice(root.length + 1));
}

const map = read("skills", "knowledge-map", "SKILL.md");
const listed = new Set(
  [...map.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/(skills\/[A-Za-z0-9._/-]+\.md)/g)].map(
    (m) => m[1] as string,
  ),
);

describe("knowledge map", () => {
  const skills = walk("skills").filter(
    (p) => /\/SKILL\.md$/.test(p) && !p.includes("knowledge-map"),
  );
  const knowledge = walk("skills/knowledge");

  it("floors: it found the files it is supposed to cover", () => {
    expect(skills.length).toBeGreaterThanOrEqual(13);
    expect(knowledge.length).toBeGreaterThanOrEqual(45);
  });

  // The fixer looks its symptom up in this index, not in the map.
  it("the index leads to the known issues", () => {
    expect(read("agents", "fixer.md")).toContain("skills/knowledge/INDEX.md");
    expect(read("skills", "knowledge", "INDEX.md")).toContain(
      "| `skills/knowledge/known-issues/SKILL.md` |",
    );
  });

  it("lists every SKILL.md and every knowledge file", () => {
    const missing = [...skills, ...knowledge].filter((p) => !listed.has(p));
    expect(missing, "files the map does not list").toEqual([]);
  });

  it("lists no path that does not exist", () => {
    expect(listed.size).toBeGreaterThan(50);
    expect([...listed].filter((p) => !existsSync(resolve(root, p)))).toEqual([]);
  });

  it("stays an index, not a manual", () => {
    expect(map.split("\n").length).toBeLessThanOrEqual(190);
  });
});

describe("every agent starts from the map", () => {
  const dir = resolve(root, "agents");
  const names = readdirSync(dir).filter((f) => f.endsWith(".md"));
  // runner executes one command and returns its signal; it decides nothing, so
  // it has nothing to look up. Every other agent decides something.
  const EXEMPT = ["runner"];
  // Context7 is for agents that write or judge library code; the rest load the
  // map and references but have no library API to check.
  const NO_DOCS = [
    "scout",
    "catalog-migrator",
    "parity-specialist",
    "briefer",
    "card-reviewer",
    "sweeper",
    "deployer",
  ];

  it("floor", () => expect(names.length).toBeGreaterThanOrEqual(21));

  for (const f of names.filter((n) => !EXEMPT.includes(n.replace(/\.md$/, "")))) {
    it(`${f}: Before you start, the map, and refsUsed`, () => {
      const text = read("agents", f);
      expect(text).toContain("<!-- before-you-start:begin -->");
      expect(text).toContain("${CLAUDE_PLUGIN_ROOT}/skills/knowledge-map/SKILL.md");
      expect(text).toMatch(/PARITY_RESULT: \{"refsUsed"/);
      const block = text.slice(
        text.indexOf("<!-- before-you-start:begin -->"),
        text.indexOf("<!-- before-you-start:end -->"),
      );
      const docs = !NO_DOCS.includes(f.replace(/\.md$/, ""));
      expect(
        /Context7/.test(block) && /secrets/.test(block),
        `${f} Context7 + privacy sentence`,
      ).toBe(docs);
    });
  }
});

describe("emit-activity: ref-read and doc-lookup", () => {
  const script = resolve(root, "hooks", "emit-activity.mjs");
  const fire = (dir: string, payload: unknown) =>
    execFileSync("node", [script], {
      input: JSON.stringify(payload),
      cwd: dir,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: "/plug" },
    });
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-refs-"));
    mkdirSync(join(dir, ".parity"));
    writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "porting" }));
    return dir;
  };
  const events = (dir: string) => {
    const f = join(dir, ".parity", "events.jsonl");
    return existsSync(f)
      ? readFileSync(f, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  };

  it("records a plugin skill read, and ignores a client repo's own skills/", () => {
    const dir = setup();
    const base = { tool_name: "Read", agent_type: "porter", cwd: dir };
    fire(dir, { ...base, tool_input: { file_path: "/plug/skills/knowledge/vtex/cart.md" } });
    fire(dir, { ...base, tool_input: { file_path: `${dir}/skills/mine.md` } });
    const ev = events(dir);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      type: "ref-read",
      agent: "porter",
      path: "skills/knowledge/vtex/cart.md",
    });
  });

  it("records the library, never the query", () => {
    const dir = setup();
    fire(dir, {
      tool_name: "mcp__plugin_parity_context7__query-docs",
      agent_type: "fixer",
      cwd: dir,
      tool_input: { libraryId: "/websites/tanstack_start", query: "secret client question" },
    });
    const ev = events(dir);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      type: "doc-lookup",
      agent: "fixer",
      library: "/websites/tanstack_start",
    });
    expect(JSON.stringify(ev)).not.toContain("secret client");
  });
});

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { skill, skillPart } from "../../src/llm/skill.ts";
import { SOURCE_KINDS, getSource } from "../../src/migrate/sources/index.ts";
import { getTargetPlaybook, listTargets } from "../../src/migrate/targets/index.ts";

const root = join(import.meta.dirname, "../..");

// The text each call sent when it still lived in the code (v0.36.0), so moving it changed nothing.
// Changing a prompt means changing its hash here, on purpose and with a measurement (#916, slice c).
// Slice (c) moved the stack knowledge of explain, section-understanding, selector-discovery and
// step-recovery to `skills/<name>/<stack>.md`; these are the bases, measured before and after.
const SENT: Record<string, string> = {
  explain: "9c5fe555c0cb201a",
  "section-understanding": "e2cfd65c96af56df",
  "component-detection": "81e3f938ef014be9",
  "selector-discovery": "7d0fe803b0d978e9",
  "step-recovery": "95afef99fb338868",
  "search-terms": "c85e5034096901d2",
  "pdp-matching": "6826c36113112bd9",
  "plp-matching": "37c1419988cb8bbb",
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ file: f, text: readFileSync(join(root, "src", f), "utf8") }));

/** `feature` + `systemPrompt` of every model call: the object passed to callTool / callMessage. */
const calls = sources.flatMap(({ file, text }) =>
  [...text.matchAll(/\bfeature: "([\w-]+)",\s*systemPrompt:\s*([^\n]+)/g)].map((m) => ({
    file,
    feature: m[1] as string,
    prompt: m[2] as string,
  })),
);

/**
 * Instructions to an agent written in a source file: a string that tells the reader who it is, or
 * prose inside something named a prompt, a playbook or instructions. The syntax tree, not a grep:
 * the comments of this repo talk about prompts all the time.
 */
function agentText(file: string, text: string): string[] {
  if (!/prompt|playbook|instruction|\b[Yy]ou are\b/i.test(text)) return [];
  const found: string[] = [];
  const visit = (node: ts.Node, named: boolean): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      // The text only: an interpolated expression is visited on its own.
      const prose = ts.isTemplateExpression(node)
        ? [node.head, ...node.templateSpans.map((s) => s.literal)].map((l) => l.text).join(" ")
        : node.text;
      const words = prose.match(/[A-Za-z]{2,}/g)?.length ?? 0;
      if (/\bYou are\b/.test(prose) || (named && words >= 12)) found.push(prose);
    }
    const name = (node as ts.NamedDeclaration).name?.getText() ?? "";
    ts.forEachChild(node, (c) => visit(c, named || /prompt|playbook|instruction/i.test(name)));
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), false);
  return found;
}

describe("prompts live in skills/, not in the code (#916)", () => {
  it("every model call reads the skill named after its feature", () => {
    expect(calls.length).toBeGreaterThanOrEqual(8);
    // A call written in another shape would escape the pattern above: count the invocations too.
    const invoked = sources
      .filter(({ text }) => /from "[^"]*\/client\.ts"/.test(text)) // MCP has a callTool of its own
      .flatMap(({ text }) => [...text.matchAll(/\b(?:callTool|callMessage)(?:<[^(]*>)?\(/g)]);
    expect(invoked.length).toBe(calls.length);
    // The base alone, or the base and the parts of the run's stacks (`llm/stacks.ts`).
    for (const c of calls)
      expect(c.prompt, c.file).toMatch(
        new RegExp(`^(skill\\("${c.feature}"\\)|skillFor\\("${c.feature}", .+\\)),?$`),
      );
    expect(calls.map((c) => c.feature).sort()).toEqual(Object.keys(SENT).sort());
  });

  it("no system prompt is written in src/", () => {
    // Exempt: the identity string of a credential probe. It asks for one token and judges nothing.
    const EXEMPT = [join("server", "hub-accounts.ts")];
    expect(sources.length).toBeGreaterThan(300);
    const found = sources.filter(
      ({ file, text }) =>
        !EXEMPT.includes(file) &&
        /\b(?:system|systemPrompt):\s*["'`][^"'`]{20}|\b\w*SYSTEM_PROMPT\s*=\s*["'`]/.test(text),
    );
    expect(found.map((f) => f.file)).toEqual([]);
  });

  it("no agent prompt is written in src/", () => {
    // One string each, never a whole file, so a new instruction beside it still fails.
    const EXEMPT = [
      // The identity string of a credential probe. It asks for one token and judges nothing.
      ["server/hub-accounts.ts", "You are Claude Code"],
      // The run's own numbers with one-line labels: verdict, score, counts.
      ["report/prompt-builder.ts", "# Migration Parity Report"],
      // A result, not an instruction: nothing was compared.
      ["report/visual-prompt-builder.ts", "_No visual comparison ran in this run"],
      // Asks a person at the terminal, not an agent.
      ["engine/interactive-module-prompt.ts", "  Type numbers to UNCHECK"],
      // The label above the findings of a task: the data follows it.
      ["hub/page-loop-steps.ts", "Findings (each one in full"],
    ];
    // The detector sees each shape it exists for, and not a comment or a short label.
    expect(agentText("a.ts", 'const lines = ["You are a parity worker."];')).toHaveLength(1);
    const prose = "Port every page of the plan in order and record each one when it is done.";
    expect(agentText("a.ts", `function workerPrompt() { return ["${prose}"]; }`)).toHaveLength(1);
    expect(agentText("a.ts", `const x = { playbook: \`${prose}\` };`)).toHaveLength(1);
    expect(agentText("a.ts", `// prompt: You are\nconst x = "${prose}";`)).toEqual([]);

    expect(sources.length).toBeGreaterThan(300);
    const found = sources.flatMap(({ file, text }) =>
      agentText(file, text).map((t) => ({ file: file.replaceAll("\\", "/"), text: t })),
    );
    const exempts = (e: string[], f: { file: string; text: string }) =>
      f.file === e[0] && f.text.startsWith(e[1] as string);
    expect(found.filter((f) => !EXEMPT.some((e) => exempts(e, f)))).toEqual([]);
    // An exemption that matches nothing any more is removed, not kept.
    expect(EXEMPT.filter((e) => !found.some((f) => exempts(e, f)))).toEqual([]);
  });

  it("the code and the skill files name the same parts", () => {
    const used = sources.flatMap(({ text }) =>
      [...text.matchAll(/\bskillPart\(\s*"([\w-]+)",\s*"([\w-]+)"/g)].map((m) => `${m[1]}/${m[2]}`),
    );
    const written = readdirSync(join(root, "skills")).flatMap((name) =>
      [...skill(name).matchAll(/^<!-- part: ([\w-]+) -->$/gm)].map((m) => `${name}/${m[1]}`),
    );
    expect(written.length).toBeGreaterThanOrEqual(34);
    expect(new Set(written).size).toBe(written.length);
    expect([...new Set(used)].sort()).toEqual([...written].sort());
  });

  it("every source and target playbook is a file", () => {
    const registered: Array<[string, string | undefined]> = [
      ...SOURCE_KINDS.map((k): [string, string | undefined] => [
        `source-${k}.md`,
        getSource(k)?.playbook,
      ]),
      ...listTargets().map((t): [string, string | undefined] => [
        `target-${t.id}.md`,
        getTargetPlaybook(t.id),
      ]),
    ];
    expect(registered.length).toBeGreaterThanOrEqual(9);
    for (const [file, text] of registered) expect(text, file).toBe(skill("migration-prompt", file));
    const files = readdirSync(join(root, "skills", "migration-prompt"));
    expect(files.filter((f) => f !== "SKILL.md").sort()).toEqual(registered.map(([f]) => f).sort());
  });

  it("a part is sent whole or not at all", () => {
    const remote = (slots: Record<string, string | undefined>) =>
      skillPart("plan-worker", "remote", slots);
    // A value is data: slot syntax and replacement patterns in it arrive as they are.
    expect(remote({ id: "{{pages}} $&", pages: "{{id}}" })).toMatch(
      /worker \{\{pages\}\} \$&, [\s\S]*nothing else: \{\{id\}\}\./,
    );
    expect(() => remote({ id: "a" })).toThrow(/slot not filled: \{\{pages\}\}/);
    expect(() => remote({ id: "a", pages: undefined })).toThrow(/slot not filled/);
    expect(() => remote({ id: "a", pages: "b", extra: "c" })).toThrow(/no slot for extra/);
    expect(() => skillPart("plan-worker", "no-such-part")).toThrow(/part missing or empty/);
    // `split` puts text before the first marker at index 0: it must not be reachable as a part.
    expect(() => skillPart("explain", "remote")).toThrow(/part missing or empty/);
  });

  it.each(Object.entries(SENT))("%s sends the same text as before", (name, sha) => {
    expect(hash(skill(name))).toBe(sha);
  });

  it("explain asks the same question as before, of any migration", () => {
    expect(skill("explain", "REQUEST.md")).toBe(
      "Faça um deep-dive técnico sobre esta issue específica desta migração. Liste causa raiz prováveis e ações concretas em ordem de probabilidade.",
    );
  });

  it("a missing skill is an error, never an empty prompt", () => {
    expect(() => skill("no-such-skill")).toThrow(/skill file not found: skills\/no-such-skill/);
  });

  it("the package ships them", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.files).toContain("skills");
  });
});

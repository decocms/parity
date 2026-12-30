import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { skill } from "../../src/llm/skill.ts";

const root = join(import.meta.dirname, "../..");

// The text each call sent when it still lived in the code (v0.36.0), so moving it changed nothing.
// Changing a prompt means changing its hash here, on purpose and with a measurement (#916, slice c).
const SENT: Record<string, string> = {
  explain: "68cae3d008963ef2",
  "section-understanding": "447156fef7be962f",
  "component-detection": "81e3f938ef014be9",
  "selector-discovery": "a7763af50b1d33da",
  "step-recovery": "fc31ac6cd3b93dfd",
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

describe("prompts live in skills/, not in the code (#916)", () => {
  it("every model call reads the skill named after its feature", () => {
    expect(calls.length).toBeGreaterThanOrEqual(8);
    // A call written in another shape would escape the pattern above: count the invocations too.
    const invoked = sources
      .filter(({ text }) => /from "[^"]*\/client\.ts"/.test(text)) // MCP has a callTool of its own
      .flatMap(({ text }) => [...text.matchAll(/\b(?:callTool|callMessage)(?:<[^(]*>)?\(/g)]);
    expect(invoked.length).toBe(calls.length);
    for (const c of calls) expect(c, c.file).toMatchObject({ prompt: `skill("${c.feature}"),` });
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

  it.each(Object.entries(SENT))("%s sends the same text as before", (name, sha) => {
    expect(hash(skill(name))).toBe(sha);
  });

  it("explain asks the same question as before", () => {
    expect(skill("explain", "REQUEST.md")).toBe(
      "Faça um deep-dive técnico sobre esta issue específica de uma migração Deco. Liste causa raiz prováveis e ações concretas em ordem de probabilidade.",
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

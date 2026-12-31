import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompts: string[] = [];
vi.mock("../../src/llm/client.ts", () => ({
  callTool: async (p: { systemPrompt: string }) => {
    prompts.push(p.systemPrompt);
    return null;
  },
}));

import { discoverSelectors } from "../../src/llm/discover-selectors.ts";
import { suggestRecovery } from "../../src/llm/recover-step.ts";
import { skill } from "../../src/llm/skill.ts";
import {
  STACK_PARTS,
  detectedStacks,
  recordedStacks,
  skillFor,
  stackOfPlatform,
} from "../../src/llm/stacks.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const skills = join(import.meta.dirname, "../../skills");

/** Names of a stack, a platform or one stack's own API. Case-sensitive where the word is English. */
const STACK =
  /tanstack|preact|\bdeno\b|tailwind|cloudflare|faststore|shopify|vtex|\bdeco\b|nuvemshop|salesforce|demandware|next\.js|registerSections|useDevice|orderForm/i;
const CASED = /\bFresh\b|\bReact\b|\bWake\b/;

/**
 * Base files that may name a stack, one reason each; `text` is matched against the line, so a new
 * sentence in an allowed file still fails.
 */
const ALLOWED: Array<[file: string, text: RegExp, why: string]> = [
  [
    "finding-causes/SKILL.md",
    /./,
    "the index of the per-stack cause files: it says which file goes with which stack; not sent to a model",
  ],
  [
    "migration-prompt/SKILL.md",
    /suggested Tailwind classes/,
    "names a field the capture writes for every site (its suggested classes), not the site's stack",
  ],
  [
    "dispatch/SKILL.md",
    /-tanstack`, `-faststore`/,
    "how the scout tells a migration's target directory from its source, by name",
  ],
  [
    "dispatch/SKILL.md",
    /^PARITY_RESULT: \{"refsUsed"/,
    "the scout's answer schema: the source kinds it may report",
  ],
  [
    "dispatch/SKILL.md",
    /on the deco control plane|vars\.DECO_SITE_NAME/,
    "the hosting task: dispatched only for a target hosted on deco",
  ],
  [
    "dispatch/SKILL.md",
    /^`deco-migrate` has just|^- `theme-block`|`\.deco\/(sections\.gen|blocks\/Theme)/,
    "the scaffold task: dispatched only after deco-migrate transpiled a deco source",
  ],
];

/** Files loaded for one stack only: declared in STACK_PARTS, or chosen by --source / --target. */
const stackFile = (name: string, file: string) =>
  (STACK_PARTS[name] ?? []).some((s) => `${s}.md` === file) ||
  (name === "migration-prompt" && /^(source|target)-/.test(file)) ||
  (name === "finding-causes" && file !== "SKILL.md");

const baseFiles = readdirSync(skills).flatMap((name) =>
  readdirSync(join(skills, name))
    .filter((f) => f.endsWith(".md") && !stackFile(name, f))
    .map((f) => `${name}/${f}`),
);

const named = (text: string) =>
  text.split("\n").filter((line) => STACK.test(line) || CASED.test(line));

describe("a base skill names no stack (#916)", () => {
  it("outside the allowlist", () => {
    // Floor: the scan saw the skills, every LLM call's among them.
    expect(baseFiles.length).toBeGreaterThanOrEqual(15);
    for (const name of Object.keys(STACK_PARTS)) expect(baseFiles).toContain(`${name}/SKILL.md`);
    const found = baseFiles.flatMap((file) =>
      named(readFileSync(join(skills, file), "utf8")).map((text) => ({ file, text: text.trim() })),
    );
    const allows = (a: (typeof ALLOWED)[number], f: { file: string; text: string }) =>
      a[0] === f.file && a[1].test(f.text);
    expect(found.filter((f) => !ALLOWED.some((a) => allows(a, f)))).toEqual([]);
    // An entry that allows nothing any more is removed, not kept.
    expect(ALLOWED.filter((a) => !found.some((f) => allows(a, f)))).toEqual([]);
  });

  it("sees the shapes it exists for, and not the English word", () => {
    expect(named("(Fresh → TanStack Start)")).toHaveLength(1);
    expect(named("ex: VTEX usa `.vtex-cart`")).toHaveLength(1);
    expect(named("Section not registered in `registerSections()`")).toHaveLength(1);
    expect(named("a fresh context; wake the worker; react to the click")).toEqual([]);
  });

  it("every stack file is declared, and every declared one exists", () => {
    const declared = Object.entries(STACK_PARTS).flatMap(([n, s]) => s.map((x) => `${n}/${x}.md`));
    expect(declared.length).toBeGreaterThanOrEqual(5);
    for (const f of declared) expect(skill(f.split("/")[0]!, f.split("/")[1])).not.toBe("");
    const onDisk = Object.keys(STACK_PARTS).flatMap((n) =>
      readdirSync(join(skills, n))
        .filter((f) => !["SKILL.md", "REQUEST.md"].includes(f))
        .map((f) => `${n}/${f}`),
    );
    expect(onDisk.sort()).toEqual(declared.sort());
  });
});

describe("skillFor", () => {
  it("an unknown stack gets the base alone", () => {
    for (const name of Object.keys(STACK_PARTS)) expect(skillFor(name, [])).toBe(skill(name));
  });

  it("adds the part of each stack the run has, and of no other", () => {
    const deco = skillFor("selector-discovery", ["deco"]);
    expect(deco).toContain("Deco TanStack");
    expect(deco).not.toMatch(/vtex|shopify/i);
    expect(skillFor("selector-discovery", ["vtex", "deco"])).toMatch(/VTEX[\s\S]*Deco TanStack/);
  });

  it("a declared part whose file is gone is an error, never a silent base", () => {
    const parts = STACK_PARTS as Record<string, string[]>;
    const before = parts.explain!;
    parts.explain = [...before, "shopify"];
    try {
      expect(() => skillFor("explain", ["shopify"])).toThrow(
        /skill file not found: skills\/explain\/shopify\.md/,
      );
    } finally {
      parts.explain = before;
    }
  });
});

describe("where the stacks come from", () => {
  const tmp = makeTmpDir("parity-stacks-");
  afterAll(() => tmp.cleanup());
  const recorded = (state: object) => {
    const dir = join(tmp.path, String(Math.random()).slice(2));
    mkdirSync(dir);
    writeFileSync(join(dir, "migration.json"), JSON.stringify(state));
    return recordedStacks(dir);
  };

  it("a detected platform; unknown is none", () => {
    expect(stackOfPlatform("vtex-fs")).toBe("vtex");
    expect(stackOfPlatform("deco")).toBe("deco");
    expect(stackOfPlatform("custom")).toBeNull();
    expect(stackOfPlatform(undefined)).toBeNull();
  });

  // The marks a deco TanStack store renders, with no Fresh marker `detectPlatform` reads.
  const decoTanstack =
    '<html><head><link href="https://acme.vtexassets.com/a.css"></head><body><div data-product-list><a aria-label="view product" href="/x/p">x</a></div><script>window.$_TSR={}</script></body></html>';

  it("a deco TanStack page is deco, by the rule intake uses", () => {
    const url = "https://www.example.com/";
    expect(detectedStacks([{ url, html: decoTanstack }])).toContain("deco");
    // No commerce, the word deco nowhere: TanStack alone is no stack.
    const bare = '<html><body><a href="/x">x</a><script>window.$_TSR={}</script></body></html>';
    expect(detectedStacks([{ url, html: bare }])).toEqual([]);
    // The marks without the TanStack router state are not this rule's to judge.
    expect(detectedStacks([{ url, html: decoTanstack.replace("window.$_TSR={}", "") }])).toEqual(
      [],
    );
  });

  it("the run state", () => {
    expect(recordedStacks(join(tmp.path, "nowhere"))).toEqual([]);
    expect(
      recorded({ source: { kind: "deco-fresh" }, target: { platform: "tanstack-deco" } }).sort(),
    ).toEqual(["deco", "deco", "fresh-to-tanstack"]);
    expect(recorded({ source: { kind: "vtex-io" }, target: { name: "faststore-v4" } })).toEqual([
      "vtex",
      "vtex",
    ]);
    expect(recorded({ source: { kind: "shopify" }, platform: "custom-store" })).toEqual([
      "shopify",
    ]);
    // Only Fresh → TanStack is that pair: a TanStack source is not.
    expect(
      recorded({ source: { kind: "tanstack-deco" }, target: { name: "faststore-v4" } }),
    ).not.toContain("fresh-to-tanstack");
  });
});

describe("the purchase-journey calls keep a deco store's knowledge", () => {
  const tmp = makeTmpDir("parity-stacks-calls-");
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(() => {
    prompts.length = 0;
    // No run state: what is added comes from detection alone.
    cwd = vi.spyOn(process, "cwd").mockReturnValue(tmp.path);
  });
  afterEach(() => cwd?.mockRestore());
  afterAll(() => tmp.cleanup());

  // A deco TanStack page carries no marker the detector reads: prod's platform has to reach it.
  const tanstackPage =
    '<html><body><div data-product-list><a aria-label="view product" href="/x/p">x</a></div></body></html>';

  it("step recovery: prod's platform, else the page's own, else the base", async () => {
    const run = (platform?: "deco" | "custom", html = tanstackPage) =>
      suggestRecovery({ stepName: "enter-pdp", intendedAction: "open a product", html, platform });
    await run("deco");
    await run("custom");
    await run(undefined, `<html><body>${'<div class="vtex-shelf"></div>'.repeat(6)}</body></html>`);
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("Pattern Deco TanStack");
    expect(prompts[1]).toBe(skill("step-recovery"));
    expect(prompts[2]).toContain(".vtex-minicart-2-x-checkoutButton");
    expect(prompts[2]).not.toMatch(/deco/i);
  });

  it("step recovery: a deco TanStack page gets the deco patterns from its own markup", async () => {
    const tsr = tanstackPage.replace(
      "</body>",
      '<link href="https://acme.vtexassets.com/a.css"><script>window.$_TSR={}</script></body>',
    );
    await suggestRecovery({
      stepName: "open-minicart",
      intendedAction: "open",
      html: tsr,
      platform: "custom",
    });
    await suggestRecovery({
      stepName: "open-minicart",
      intendedAction: "open",
      html: '<html><body><a href="/x">x</a><script>window.$_TSR={}</script></body></html>',
      platform: "custom",
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("[aria-label='Sacola']");
    expect(prompts[1]).toBe(skill("step-recovery"));
  });

  it("the recorded stacks come from the run's --plan-dir, not the working directory", async () => {
    const planDir = join(tmp.path, "plan");
    mkdirSync(planDir, { recursive: true });
    writeFileSync(
      join(planDir, "migration.json"),
      JSON.stringify({ source: { kind: "deco-fresh" }, target: { platform: "tanstack-deco" } }),
    );
    const html = "<html><body><p>shop</p></body></html>";
    await suggestRecovery({
      stepName: "enter-pdp",
      intendedAction: "open",
      html,
      parityDir: planDir,
    });
    await suggestRecovery({ stepName: "enter-pdp", intendedAction: "open", html });
    await discoverSelectors(
      { home: "https://www.example.com/" },
      { home: html },
      { noCache: true, cacheDir: join(tmp.path, "cache"), parityDir: planDir },
    );
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("Pattern Deco TanStack");
    // The working directory holds no run state: without the folder, nothing is recorded.
    expect(prompts[1]).toBe(skill("step-recovery"));
    expect(prompts[2]).toContain("Deco TanStack");
  });

  it("selector discovery: the platform of the pages it reads", async () => {
    const fresh = `<html><head><script src="/_frsh/js/a/main.js"></script></head><body>${'<section data-section="site/sections/A.tsx"></section>'.repeat(4)}</body></html>`;
    const cache = join(tmp.path, "cache");
    await discoverSelectors(
      { home: "https://www.example.com/" },
      { home: fresh },
      { noCache: true, cacheDir: cache },
    );
    await discoverSelectors(
      { home: "https://www.example.com/" },
      { home: "<html><body><p>shop</p></body></html>" },
      { noCache: true, cacheDir: cache },
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("Deco TanStack");
    expect(prompts[1]).toBe(skill("selector-discovery"));
  });
});

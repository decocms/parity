import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Platform, detectPlatform } from "../learned/platform.ts";
import { isDecoTanstack } from "../migrate/sources/classify.ts";
import { skill } from "./skill.ts";

/**
 * A stack a skill can carry knowledge for, in `skills/<name>/<stack>.md` (#916, slice c). The base
 * `SKILL.md` names no stack: told about a stack the site does not run, a model looks for causes and
 * markup that cannot exist there.
 */
export type Stack = "deco" | "vtex" | "shopify" | "fresh-to-tanstack";

/**
 * Which skill has a file for which stack. Declared here, not found by listing the folder: a file
 * that goes missing is then a "skill file not found" error, not a stack that quietly loses its part.
 * The order is the order the parts are appended in.
 */
export const STACK_PARTS: Readonly<Record<string, readonly Stack[]>> = {
  "step-recovery": ["deco", "vtex"],
  "selector-discovery": ["vtex", "shopify", "deco"],
  "section-understanding": ["fresh-to-tanstack"],
  explain: ["fresh-to-tanstack"],
  "issues-prompt": ["fresh-to-tanstack"],
  "visual-prompt": ["deco"],
};

/** The stack a detected platform (`learned/platform.ts`) is. `custom` is unknown: no stack. */
export function stackOfPlatform(platform: Platform | undefined): Stack | null {
  if (platform === "vtex" || platform === "vtex-fs") return "vtex";
  if (platform === "shopify" || platform === "deco") return platform;
  return null;
}

/**
 * Each page's platform, by the one detector parity has, and `deco` for a deco TanStack page by the
 * rule intake uses. `detectPlatform` stays blind to TanStack on purpose: learned-selectors.json is
 * keyed by what it returns. A page with no HTML is skipped.
 */
export function detectedStacks(pages: Array<{ url: string; html?: string }>): Stack[] {
  return pages
    .flatMap((p) =>
      p.html ? [stackOfPlatform(detectPlatform(p)), isDecoTanstack(p.html) ? "deco" : null] : [],
    )
    .filter((s): s is Stack => s !== null);
}

/**
 * The stacks a migration recorded in `<parityDir>/migration.json`: its source kind and its target.
 * A decision beats detection, and it covers the calls that have no page to detect from (explain,
 * the reports, the section summary). No file, no stack.
 * `parityDir` is the run's migration folder (`--plan-dir`); the working directory's only by default.
 */
export function recordedStacks(parityDir = resolve(".parity")): Stack[] {
  let st: {
    source?: { kind?: unknown };
    target?: { platform?: unknown; name?: unknown };
    platform?: unknown;
  };
  try {
    st = JSON.parse(readFileSync(join(parityDir, "migration.json"), "utf8"));
  } catch {
    return [];
  }
  const text = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
  const source = text(st?.source?.kind);
  const target = text(st?.target?.platform) || text(st?.target?.name) || text(st?.platform);
  const out: Stack[] = [];
  for (const id of [source, target]) {
    if (/deco/.test(id)) out.push("deco");
    if (/vtex|faststore/.test(id)) out.push("vtex");
    if (/shopify/.test(id)) out.push("shopify");
  }
  if (source === "deco-fresh" && /tanstack/.test(target)) out.push("fresh-to-tanstack");
  return out;
}

/** The parts of a skill for these stacks, in `STACK_PARTS` order. A stack it has no file for adds nothing. */
export function stackParts(name: string, stacks: Iterable<Stack>): string[] {
  const want = new Set(stacks);
  return (STACK_PARTS[name] ?? []).filter((s) => want.has(s)).map((s) => skill(name, `${s}.md`));
}

/** The base skill, then its part for each stack the run has. An unknown stack gets the base alone. */
export function skillFor(name: string, stacks: Iterable<Stack>): string {
  return [skill(name), ...stackParts(name, stacks)].join("\n\n");
}

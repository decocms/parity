/**
 * The parts of an agent's file that apply to this migration, and only those (#908). An agent file is written for
 * every migration at once: the Figma design commands, `deco port-page`, the deco v8 rules, the route scope. In a real
 * run `routes show` was used by 16 of 171 tasks, and `design *` and `deco port-page` by none of 98: each was read on
 * every turn of every task where it could not apply.
 *
 * A part that applies only somewhere is fenced in the file:
 *
 *     <!-- when source=figma -->
 *     …
 *     <!-- /when -->
 *
 * `key=a,b` holds when the migration's fact is one of the values; several pairs on one fence must all hold. The keys
 * are `source` (`source.kind`), `target` (the target's canonical id) and `routes` (`scoped` when `routes.json` is
 * there). The older `routes-scope:begin/end` fence is `when routes=scoped`.
 *
 * What holds: a part is dropped only when a fact is known and says it does not apply. A fact nobody recorded, a key
 * this file does not know, or fences that do not pair keep the text as it was. The plugin reads the same files
 * directly, where a fence is a comment and everything stays.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getTarget } from "../migrate/targets/index.ts";
import { readJson } from "./data.ts";

export interface BriefFacts {
  source?: string;
  target?: string;
  routes?: "scoped" | "none";
}

export const WHEN_KEYS = ["source", "target", "routes"] as const;
type Key = (typeof WHEN_KEYS)[number];

const OPEN = /^[ \t]*<!-- (?:when ((?:[a-z]+=[\w,-]+ ?)+)|(routes-scope):begin) -->[ \t]*$/;
const CLOSE = /^[ \t]*<!-- (?:\/when|routes-scope:end) -->[ \t]*$/;

/** The migration's facts a fence is judged by, from `migration.json`; an empty object when there is none. */
export function briefFacts(dir: string): BriefFacts {
  const state = readJson<{
    source?: { kind?: unknown };
    target?: { platform?: unknown; name?: unknown };
    platform?: unknown;
  }>(join(dir, "migration.json"));
  if (!state) return {};
  const raw = [state.target?.platform, state.platform, state.target?.name].find(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return {
    source: typeof state.source?.kind === "string" ? state.source.kind : undefined,
    target: raw ? (getTarget(raw)?.id ?? raw) : undefined,
    routes: existsSync(join(dir, "routes.json")) ? "scoped" : "none",
  };
}

/** The fence's pairs; null when one names a key this file does not know. */
export function parseWhen(expr: string): Array<[Key, string[]]> | null {
  const pairs = expr
    .trim()
    .split(/\s+/)
    .map((p) => {
      const [k = "", v = ""] = p.split("=");
      return [k, v.split(",").filter(Boolean)] as [string, string[]];
    });
  return pairs.every(([k, v]) => (WHEN_KEYS as readonly string[]).includes(k) && v.length)
    ? (pairs as Array<[Key, string[]]>)
    : null;
}

const applies = (pairs: Array<[Key, string[]]> | null, facts: BriefFacts) =>
  !pairs || pairs.every(([k, values]) => facts[k] === undefined || values.includes(facts[k]));

/** `prompt` without the fenced parts that do not apply to `facts`, and without the fences. */
export function fitBrief(prompt: string, facts: BriefFacts): string {
  const lines = prompt.split("\n");
  const out: string[] = [];
  const open: boolean[] = [];
  for (const line of lines) {
    const o = OPEN.exec(line);
    if (o) {
      open.push(applies(o[2] ? [["routes", ["scoped"]]] : parseWhen(o[1] as string), facts));
      continue;
    }
    if (CLOSE.test(line)) {
      // A close with no open: the file is not what this reads, so it is left whole.
      if (!open.length) return prompt;
      open.pop();
      continue;
    }
    if (open.every(Boolean)) out.push(line);
  }
  return open.length ? prompt : out.join("\n");
}

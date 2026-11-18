import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A card's thread: `.parity/cards/<slug>.jsonl`, append-only. A card passes
 * through several short-lived agents that never talk to each other; this file is
 * what carries what one learned to the next (the orchestrator pastes it into the
 * dispatch). Format is additive-only, like events.
 */
export const CARD_KINDS = ["comment", "outcome", "verdict", "decision"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

export interface CardEntry {
  ts: string;
  kind: CardKind;
  text: string;
  agent?: string;
}

export const cardSlug = (component: string) =>
  component
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "card";

const file = (dir: string, component: string) => join(dir, "cards", `${cardSlug(component)}.jsonl`);

export function appendCard(
  dir: string,
  component: string,
  e: { kind: CardKind; text: string; agent?: string },
): CardEntry {
  const entry: CardEntry = {
    ts: new Date().toISOString(),
    kind: e.kind,
    text: e.text.replace(/\s+/g, " ").trim(),
    ...(e.agent ? { agent: e.agent } : {}),
  };
  mkdirSync(join(dir, "cards"), { recursive: true });
  appendFileSync(file(dir, component), `${JSON.stringify(entry)}\n`);
  return entry;
}

/** Newest first, at most `last` entries and, past the first, at most `maxChars` of rendered text. */
export function readCard(dir: string, component: string, last = 10, maxChars = 2000): CardEntry[] {
  const f = file(dir, component);
  if (!existsSync(f)) return [];
  const all: CardEntry[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r && typeof r.text === "string" && typeof r.kind === "string") all.push(r);
    } catch {
      /* a torn line is skipped */
    }
  }
  const out: CardEntry[] = [];
  let used = 0;
  for (const e of all.reverse().slice(0, last)) {
    used += renderEntry(e).length + 1;
    // The newest entry always goes in: it is the one the next agent most needs.
    if (out.length && used > maxChars) break;
    out.push(e);
  }
  return out;
}

export const renderEntry = (e: CardEntry) =>
  `- ${e.ts.slice(0, 16)} ${e.kind}${e.agent ? ` (${e.agent})` : ""}: ${e.text}`;

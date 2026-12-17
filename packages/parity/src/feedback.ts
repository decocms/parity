/**
 * `.parity/feedback.jsonl` — what agents report about parity itself (issue #606).
 *
 * Two steps, on purpose. RECORD is local, offline and cheap, so an agent does it at the moment it
 * hits the problem. FILE runs once at the end of a round, deterministically: it groups by
 * fingerprint, scrubs, refuses anything secret-shaped, caps, and only then touches a tracker. An
 * agent that filed issues itself would write them from memory, with client hostnames in them.
 *
 * Evidence is required: an issue with no number, command, finding id or recording path is an
 * opinion, and a tracker flooded with opinions stops being read. Same writer discipline as
 * `questions.ts`: append-only JSONL, every line through zod.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { emitEvent } from "./events.ts";
import { scrub } from "./learned/shared-lessons.ts";

/** The triggers of #606, by group. Group 3 is routed to another repository by the filing step. */
export const TRIGGERS = {
  "false-positive": "verdict",
  "missed-defect": "verdict",
  nondeterminism: "verdict",
  "not-compared": "verdict",
  "missing-command": "tool",
  "slow-command": "tool",
  "broken-command": "tool",
  "wrong-instruction": "tool",
  "transform-defect": "other-repo",
  "framework-defect": "other-repo",
  "missing-knowledge": "other-repo",
  "waited-for-human": "process",
  "spend-without-output": "process",
  "repeated-decision": "process",
  rework: "process",
} as const;
export type Trigger = keyof typeof TRIGGERS;

const Line = z.object({
  id: z.string(),
  ts: z.string(),
  trigger: z.enum(Object.keys(TRIGGERS) as [Trigger, ...Trigger[]]),
  agent: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(400),
  evidence: z
    .string()
    .trim()
    .min(1, "evidence is required: a command and its timing, a finding id, a recording path")
    .max(600),
  fingerprint: z.string(),
});
export type Feedback = z.infer<typeof Line>;

const file = (dir: string) => join(dir, "feedback.jsonl");

/** What `feedback-filed.json` remembers. The id alone is not enough: hand-written or older lines may share one. */
export const filedKey = (f: Feedback) => `${f.id}@${f.ts}`;

export function readFeedback(dir: string): Feedback[] {
  const text = existsSync(file(dir)) ? readFileSync(file(dir), "utf8") : "";
  const out: Feedback[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const p = Line.safeParse(JSON.parse(raw));
      if (p.success) out.push(p.data);
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** Strip what identifies a client from text bound for a public tracker: scrub() plus paths and ids. */
export function cleanForFiling(text: string): string {
  return scrub(text)
    .replace(/(?:\/[\w.@~-]+){2,}\/?/g, "<path>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<id>");
}

/** Same cause, same fingerprint: trigger + the cleaned reason with numbers and case flattened. */
export function fingerprint(trigger: string, reason: string): string {
  const norm = cleanForFiling(reason).toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
  return createHash("sha256").update(`${trigger}\n${norm}`).digest("hex").slice(0, 12);
}

const SECRET_SHAPES: [string, RegExp][] = [
  ["api key", /\bsk-[A-Za-z0-9_-]{16,}/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["aws key", /\bAKIA[0-9A-Z]{16}\b/],
  ["slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["jwt", /\beyJ[\w-]{10,}\.[\w-]{10,}\./],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i],
  ["credential assignment", /\b(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S{8,}/i],
];

/** The first secret shape in `text`, or null. A hit blocks filing of the whole group. */
export function secretShape(text: string): string | null {
  return SECRET_SHAPES.find(([, re]) => re.test(text))?.[0] ?? null;
}

export function recordFeedback(
  dir: string,
  input: { trigger: string; agent?: string; reason: string; evidence: string },
): { ok: true; value: Feedback } | { ok: false; error: string } {
  const parsed = Line.safeParse({
    // Unique, not a line count: agents record concurrently, and two reading the same count would share an id.
    id: `fb-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`,
    ts: new Date().toISOString(),
    trigger: input.trigger,
    agent: input.agent ?? process.env.PARITY_AGENT ?? "agent",
    reason: input.reason,
    evidence: input.evidence,
    fingerprint: fingerprint(input.trigger, input.reason),
  });
  if (!parsed.success)
    return {
      ok: false,
      error: parsed.error.issues
        .map((i) => `${i.path.join(".") || "line"}: ${i.message}`)
        .join("; "),
    };
  mkdirSync(dir, { recursive: true });
  appendFileSync(file(dir), `${JSON.stringify(parsed.data)}\n`);
  emitEvent(dir, "feedback-recorded", {
    id: parsed.data.id,
    trigger: parsed.data.trigger,
    agent: parsed.data.agent,
  });
  return { ok: true, value: parsed.data };
}

export interface Draft {
  fingerprint: string;
  trigger: Trigger;
  title: string;
  body: string;
  count: number;
  /** Where it belongs: group 3 goes to the repository that owns the defect, not to parity. */
  route: (typeof TRIGGERS)[Trigger];
  ids: string[];
  /** Set when a secret shape was found: the group is not filed and says why. */
  blocked?: string;
}

/** One draft per fingerprint, entries already filed left out. Pure: nothing is written. */
export function draftIssues(dir: string): Draft[] {
  const filed = new Set(Object.values(readFiled(dir)).flatMap((f) => f.ids));
  const groups = new Map<string, Feedback[]>();
  for (const f of readFeedback(dir).filter((x) => !filed.has(filedKey(x))))
    groups.set(f.fingerprint, [...(groups.get(f.fingerprint) ?? []), f]);
  return [...groups.entries()].map(([fp, items]) => {
    const first = items[0] as Feedback;
    const raw = items.map((i) => `${i.reason}\n${i.evidence}`).join("\n");
    const agents = [...new Set(items.map((i) => i.agent))].join(", ");
    return {
      fingerprint: fp,
      trigger: first.trigger,
      title: `feedback(${first.trigger}): ${cleanForFiling(first.reason).slice(0, 100)}`,
      body: [
        `**Trigger:** ${first.trigger} · **Reports:** ${items.length} · **Agents:** ${agents}`,
        "",
        ...items.map(
          (i) => `- ${cleanForFiling(i.reason)}\n  - evidence: ${cleanForFiling(i.evidence)}`,
        ),
        "",
        "_Filed from agent feedback; hostnames, urls, paths and ids are replaced by placeholders. Recordings are not attached._",
        `<!-- parity-feedback:${fp} -->`,
      ].join("\n"),
      count: items.length,
      route: TRIGGERS[first.trigger],
      ids: items.map(filedKey),
      blocked: secretShape(raw) ? `secret-shaped text (${secretShape(raw)})` : undefined,
    };
  });
}

interface Filed {
  issue: string;
  ids: string[];
}
const filedPath = (dir: string) => join(dir, "feedback-filed.json");
function readFiled(dir: string): Record<string, Filed> {
  try {
    return JSON.parse(readFileSync(filedPath(dir), "utf8"));
  } catch {
    return {};
  }
}

/** The tracker, so the dedup/cap/blocked logic is testable without `gh`. */
export interface Tracker {
  /** An existing issue carrying this fingerprint's marker, if any. */
  find(fp: string): string | null;
  create(title: string, body: string): string;
  comment(issue: string, body: string): void;
}

export interface FileResult {
  filed: { fingerprint: string; issue: string; action: "created" | "commented" }[];
  blocked: Draft[];
  /** Over the cap: left recorded, filed by a later round. */
  deferred: Draft[];
}

/** File this round's drafts: dedup by fingerprint against the tracker, at most `cap` of them. */
export function fileFeedback(dir: string, tracker: Tracker, cap = 5): FileResult {
  const drafts = draftIssues(dir);
  const res: FileResult = { filed: [], blocked: drafts.filter((d) => d.blocked), deferred: [] };
  const state = readFiled(dir);
  for (const d of drafts.filter((x) => !x.blocked)) {
    // ponytail: no routing yet — a defect that belongs to another repository must not land in parity's tracker.
    if (d.route === "other-repo" || res.filed.length >= cap) {
      res.deferred.push(d);
      continue;
    }
    const known = tracker.find(d.fingerprint);
    let issue: string;
    if (known) {
      tracker.comment(known, `${d.count} more report(s) of the same cause.\n\n${d.body}`);
      issue = known;
    } else issue = tracker.create(d.title, d.body);
    res.filed.push({ fingerprint: d.fingerprint, issue, action: known ? "commented" : "created" });
    const prev = state[d.fingerprint];
    state[d.fingerprint] = { issue, ids: [...(prev?.ids ?? []), ...d.ids] };
  }
  writeFileSync(filedPath(dir), `${JSON.stringify(state, null, 2)}\n`);
  return res;
}

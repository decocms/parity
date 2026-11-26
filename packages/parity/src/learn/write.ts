/**
 * `parity learn --write`: turn a defect review sent back into a lesson in the
 * knowledge base, on its own branch, ready for a human to review as a PR.
 *
 * A target is a card that shipped a defect (from `card-followup` /
 * `review-verdict`, the old-log fallbacks, or named with `--card`). parity
 * collects the evidence itself (the log lines about the card and its follow-ups,
 * and the store commits that fixed it) and hands it to an agent that may only
 * edit a fresh worktree of the parity repo. The agent fixes the file that taught
 * the bug, or adds one, and routes it from INDEX.md.
 *
 * The parity repo is public, so nothing that names the store leaves the machine:
 * the diff, the commit message and the PR body are checked against the migration's
 * own names (store, cards, hosts, commit hashes) and refused on any match.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MigrationEvent } from "../events.ts";
import type { LearnRun } from "./analyze.ts";

export interface LessonTarget {
  migration: string;
  card: string;
  followups: string[];
  foundBy: string[];
  reasons: string[];
}

/** One target per card that shipped a defect, or per `--card` (detected or not). */
export function lessonTargets(runs: LearnRun[], cards: string[] = []): LessonTarget[] {
  const by = new Map<string, LessonTarget>();
  for (const r of runs)
    for (const d of r.defects) {
      const k = `${r.migration}\u0000${d.card}`;
      const t = by.get(k) ?? {
        migration: r.migration,
        card: d.card,
        followups: [],
        foundBy: [],
        reasons: [],
      };
      if (d.followup && !t.followups.includes(d.followup)) t.followups.push(d.followup);
      if (d.foundBy && !t.foundBy.includes(d.foundBy)) t.foundBy.push(d.foundBy);
      if (d.reason && !t.reasons.includes(d.reason)) t.reasons.push(d.reason);
      by.set(k, t);
    }
  const all = [...by.values()];
  if (!cards.length) return all;
  // `--card X` matches a card or one of its follow-ups; a card the analysis missed still gets a target.
  return cards.map(
    (c) =>
      all.find((t) => t.card === c || t.followups.includes(c)) ?? {
        migration: runs[0]?.migration ?? "",
        card: c,
        followups: [],
        foundBy: [],
        reasons: [],
      },
  );
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A card id as a whole token: `B04b` must not match `B04b-3` or `XB04b`. */
const idRe = (id: string) => new RegExp(`(?<![\\w-])${esc(id)}(?![\\w-])`, "i");

const TEXT_KEYS = [
  "description",
  "text",
  "summary",
  "reason",
  "signal",
  "title",
  "task",
  "cmd",
  "message",
];

/** The log lines that mention the card or its follow-ups, oldest first, as `ts type agent: text`. */
export function evidenceLines(events: MigrationEvent[], t: LessonTarget, max = 60): string[] {
  const ids = [t.card, ...t.followups].map(idRe);
  const out: string[] = [];
  for (const e of events) {
    const raw = JSON.stringify(e);
    if (!ids.some((re) => re.test(raw))) continue;
    const text = TEXT_KEYS.map((k) => e[k])
      .filter((v): v is string => typeof v === "string" && v.trim() !== "")
      .join(" | ")
      .replace(/\s+/g, " ")
      .slice(0, 400);
    const who = typeof e.agent === "string" ? ` ${e.agent}` : "";
    out.push(`${e.ts.slice(0, 16)} ${e.type}${who}: ${text || raw.slice(0, 300)}`);
  }
  // Keep the start (what was asked) and the end (what review said and how it was fixed).
  return out.length <= max ? out : [...out.slice(0, max / 2), "…", ...out.slice(-max / 2)];
}

const git = (cwd: string, args: string[], input?: string) =>
  spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, maxBuffer: 64 << 20 });

export interface FixCommit {
  sha: string;
  subject: string;
  patch: string;
}

/** The store commits that name a follow-up (the fix) first, then the card itself. Patches capped. */
export function fixCommits(store: string, t: LessonTarget, maxBytes = 40_000): FixCommit[] {
  const ids = t.followups.length ? t.followups : [t.card];
  const seen = new Set<string>();
  const out: FixCommit[] = [];
  for (const id of ids) {
    const r = git(store, [
      "log",
      "--all",
      "-E",
      "-i",
      `--grep=(^|[^A-Za-z0-9-])${esc(id)}([^A-Za-z0-9-]|$)`,
      "--format=%H%x09%s",
    ]);
    if (r.status !== 0) continue;
    for (const line of r.stdout.split("\n").filter(Boolean).slice(0, 3)) {
      const [sha = "", subject = ""] = line.split("\t");
      if (seen.has(sha)) continue;
      seen.add(sha);
      const p = git(store, ["show", "--stat", "--patch", "--format=%H%n%s%n%n%b", sha]);
      const patch =
        p.stdout.length > maxBytes ? `${p.stdout.slice(0, maxBytes)}\n… (patch cut)` : p.stdout;
      out.push({ sha, subject, patch });
    }
  }
  return out;
}

/** Knowledge files copied from other repos by scripts/sync-skills.ts: a fix there is lost on the next sync. */
export function vendoredPaths(repo: string): string[] {
  const f = join(repo, "scripts", "sync-skills.ts");
  if (!existsSync(f)) return [];
  return [...readFileSync(f, "utf8").matchAll(/^\s*dest:\s*"([^"]+)"/gm)].map(
    (m) => m[1] as string,
  );
}

export interface Privacy {
  /** Matched in any case, as whole tokens. */
  terms: string[];
  /** Matched as written: card ids that are plain words (`FIELDS`) would otherwise flag ordinary prose. */
  exact: string[];
  patterns: RegExp[];
}

/** Hosts that name no one: platforms and tools, not the store. */
const PUBLIC_HOSTS =
  /(^|\.)(github\.com|githubusercontent\.com|vtex\.com|vtexassets\.com|vteximg\.com\.br|vtexcommercestable\.com\.br|deco\.cx|deco\.site|decocms\.com|cloudflare\.com|workers\.dev|npmjs\.com|jsr\.io|esm\.sh|deno\.land|tanstack\.com|example\.com|localhost)$/i;

/**
 * What must not reach the public repo: the migration's name, the store directory's name, every
 * card and follow-up id, the store's own hosts seen in the log, and the hashes of the fix commits.
 */
export function privacyFor(
  t: LessonTarget,
  events: MigrationEvent[],
  store: string | undefined,
  fixes: FixCommit[],
): Privacy {
  const terms = new Set<string>();
  const exact = new Set<string>();
  /** A card id with a digit or a hyphen is an id in any case; a plain word only as written. */
  const card = (id: string) => {
    if (id.length < 2) return;
    if (/[\d-]/.test(id)) terms.add(id);
    else exact.add(id);
  };
  // Card ids can be short (`B04`); names and hosts shorter than 3 would match ordinary words.
  const add = (s: string | undefined, min = 3) => {
    const v = s?.trim();
    if (v && v.length >= min) terms.add(v);
  };
  add(t.migration);
  if (store) add(store.replace(/\/+$/, "").split("/").pop());
  for (const id of [t.card, ...t.followups]) card(id);
  for (const e of events) {
    for (const m of JSON.stringify(e).matchAll(
      /\b((?:[a-z0-9-]+\.)+(?:com\.br|com|net|org|io|app|site|store|shop|br))\b/gi,
    )) {
      const h = (m[1] as string).toLowerCase().replace(/^www\./, "");
      if (!PUBLIC_HOSTS.test(h) && !/\.(ts|tsx|js|mjs|md|json)$/.test(h)) add(h);
    }
    if (typeof e.card === "string") card(e.card);
    if (typeof e.target === "string" && e.target.startsWith("card:")) card(e.target.slice(5));
  }
  for (const f of fixes) {
    add(f.sha.slice(0, 7));
    add(f.sha);
  }
  return {
    terms: [...terms],
    exact: [...exact].filter((x) => !terms.has(x)),
    patterns: [/(?<![\w&])#\d{2,5}\b/, /\bPR\s*#?\d+\b/i, /\/home\/[\w.-]+/],
  };
}

/** Every term or pattern found in `text` (case-insensitive, whole tokens for ids). */
export function leaks(text: string, p: Privacy): string[] {
  const found: string[] = [];
  for (const t of p.terms) if (idRe(t).test(text)) found.push(t);
  for (const t of p.exact)
    if (new RegExp(`(?<![\\w-])${esc(t)}(?![\\w-])`).test(text)) found.push(t);
  for (const re of p.patterns) {
    const m = text.match(re);
    if (m) found.push(m[0]);
  }
  return found;
}

export interface WriteInput {
  repo: string;
  target: LessonTarget;
  events: MigrationEvent[];
  store?: string;
  model?: string;
  budgetUsd?: number;
  pr?: boolean;
  /** For tests: replaces the agent. Gets the worktree and the prompt, edits files there. */
  agent?: (cwd: string, prompt: string) => Promise<string>;
}

export interface WriteResult {
  ok: boolean;
  branch?: string;
  worktree?: string;
  files: string[];
  commit?: string;
  pr?: string;
  title?: string;
  costUsd?: number;
  error?: string;
}

export function lessonPrompt(
  t: LessonTarget,
  lines: string[],
  fixes: FixCommit[],
  vendored: string[],
): string {
  return [
    "You are parity's learning step. A storefront migration finished, and review sent a card back: the agent's work shipped a defect that a follow-up card fixed. Your job: change parity's migration knowledge so the next agent doing that kind of card does it right the first time.",
    "",
    "## What happened",
    `Card ${t.card}${t.followups.length ? `, fixed by follow-up ${t.followups.join(", ")}` : ""}${t.foundBy.length ? `; found by ${t.foundBy.join(", ")}` : ""}.`,
    ...t.reasons.map((r) => `Review said: ${r}`),
    "",
    "Log lines that mention it (oldest first):",
    "```",
    ...(lines.length ? lines : ["(none)"]),
    "```",
    "",
    "## The fix",
    fixes.length
      ? fixes.map((f) => `\`\`\`diff\n${f.patch}\n\`\`\``).join("\n\n")
      : "(No commit in the store repo names this card; work from the log lines.)",
    "",
    "## Do this",
    "1. State the defect and the generic lesson for the NEXT storefront an agent ports or fixes — any migration kind this applies to (Fresh/Preact → TanStack/React, deco v7 → v8, FastStore…), not this store.",
    "2. Read skills/knowledge/INDEX.md and the files it points to for this topic. If one of them taught the wrong thing or missed it, fix it in place; otherwise add the lesson to the closest existing file, or create one file only when nothing fits. Keep the file's format.",
    "3. Make sure the INDEX.md row for that file uses words an agent with this card would match (the symptom as it shows up, the API or file names involved).",
    "4. End the lesson with how to verify it (a test or parity command).",
    "",
    "## Rules",
    "- This repo is PUBLIC. Never write the store's name or domain, people, card or queue ids, URLs, PR or commit numbers, or text copied from the log. Generic examples only.",
    '- Mark inferences with "Likely:".',
    "- Change at most two files, both under skills/knowledge/.",
    "- Keep it short: a new file under 80 lines, an edit to an existing one under 40 added lines. The next agent reads it mid-task.",
    vendored.length
      ? `- Do not edit these files: they are copied from other repos and a change here is overwritten: ${vendored.join(", ")}. If the lesson belongs in one of them, put it in another file or a new one and say so in your summary.`
      : "",
    "- Do not run git.",
    "",
    "Finish with exactly two lines:",
    "TITLE: <a commit title for the lesson, imperative or descriptive, no ids, under 90 chars>",
    "SKILL: <path of the main file you changed or created>",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

async function sdkAgent(
  cwd: string,
  prompt: string,
  model: string,
  budgetUsd: number,
): Promise<{ text: string; costUsd?: number }> {
  const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as {
    query: (p: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown>;
  };
  let text = "";
  let costUsd: number | undefined;
  for await (const m of sdk.query({
    prompt,
    options: {
      cwd,
      model,
      maxBudgetUsd: budgetUsd,
      maxTurns: 60,
      // Only what it needs, and only inside the worktree: dontAsk refuses everything else.
      allowedTools: ["Read", "Grep", "Glob", "Edit", "Write"],
      permissionMode: "dontAsk",
      settingSources: [],
    },
  })) {
    const msg = m as { type?: string; result?: string; total_cost_usd?: number };
    if (msg.type === "result") {
      text = msg.result ?? "";
      costUsd = msg.total_cost_usd;
    }
  }
  return { text, costUsd };
}

const field = (text: string, k: string) =>
  text.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1]?.trim();

/** One target → a branch in a fresh worktree with the lesson committed, and a draft PR when asked. */
export async function writeLesson(o: WriteInput): Promise<WriteResult> {
  const { repo, target: t } = o;
  const fixes = o.store ? fixCommits(o.store, t) : [];
  const lines = evidenceLines(o.events, t);
  const privacy = privacyFor(t, o.events, o.store, fixes);
  const vendored = vendoredPaths(repo);

  if (git(repo, ["fetch", "-q", "origin", "main"]).status !== 0)
    return { ok: false, files: [], error: "git fetch origin main failed" };
  const worktree = mkdtempSync(join(tmpdir(), "parity-learn-"));
  const tmpBranch = `learn/wip-${Date.now().toString(36)}`;
  const add = git(repo, ["worktree", "add", "-q", "-b", tmpBranch, worktree, "origin/main"]);
  if (add.status !== 0) return { ok: false, files: [], error: `worktree: ${add.stderr.trim()}` };

  const prompt = lessonPrompt(t, lines, fixes, vendored);
  let text: string;
  let costUsd: number | undefined;
  try {
    if (o.agent) text = await o.agent(worktree, prompt);
    else
      ({ text, costUsd } = await sdkAgent(worktree, prompt, o.model ?? "sonnet", o.budgetUsd ?? 3));
  } catch (e) {
    return {
      ok: false,
      worktree,
      branch: tmpBranch,
      files: [],
      error: `agent: ${(e as Error).message}`,
    };
  }

  git(worktree, ["add", "-A"]);
  const files = git(worktree, ["diff", "--cached", "--name-only"])
    .stdout.split("\n")
    .filter(Boolean);
  const fail = (error: string): WriteResult => ({
    ok: false,
    worktree,
    branch: tmpBranch,
    files,
    costUsd,
    error,
  });
  if (!files.length) return fail("the agent changed nothing");
  const outside = files.filter((f) => !f.startsWith("skills/knowledge/"));
  if (outside.length) return fail(`changed files outside skills/knowledge/: ${outside.join(", ")}`);
  const touchedVendored = files.filter((f) =>
    vendored.some((v) => f === v || f.startsWith(`${v}/`)),
  );
  if (touchedVendored.length)
    return fail(
      `changed vendored file(s), overwritten on the next sync: ${touchedVendored.join(", ")}`,
    );

  const title = (field(text, "TITLE") ?? "lesson from a finished migration").replace(
    /^docs\(knowledge\):\s*/i,
    "",
  );
  const skill = field(text, "SKILL") ?? files[0];
  const message = `docs(knowledge): ${title}\n\nWritten by parity learn from a defect that review sent back in a finished\nmigration, and the commit that fixed it.`;
  const diff = git(worktree, ["diff", "--cached"]).stdout;
  const found = [...new Set(leaks(`${diff}\n${message}`, privacy))];
  if (found.length) return fail(`refused: the lesson names the store (${found.join(", ")})`);

  const stem = (skill ?? "lesson").split("/").pop()?.replace(/\.md$/, "") ?? "lesson";
  const branch = `learn/${stem}-${Date.now().toString(36).slice(-4)}`;
  git(worktree, ["branch", "-m", branch]);
  const c = git(worktree, ["commit", "-q", "-F", "-"], message);
  if (c.status !== 0) return fail(`commit: ${c.stderr.trim()}`);
  const commit = git(worktree, ["rev-parse", "--short", "HEAD"]).stdout.trim();
  const result: WriteResult = { ok: true, worktree, branch, files, commit, title, costUsd };
  if (!o.pr) return result;

  const push = git(worktree, ["push", "-q", "-u", "origin", branch]);
  if (push.status !== 0) return { ...result, error: `push: ${push.stderr.trim()}` };
  const body = [
    "Written by `parity learn --write` from a defect that review sent back in a finished migration, and the commit that fixed it.",
    "",
    `Files: ${files.map((f) => `\`${f}\``).join(", ")}`,
    "",
    "Review before merging: the lesson must hold for the next storefront, not only for the one it came from.",
  ].join("\n");
  const bodyLeaks = leaks(body, privacy);
  if (bodyLeaks.length)
    return { ...result, error: `PR body names the store (${bodyLeaks.join(", ")})` };
  const pr = spawnSync(
    "gh",
    [
      "pr",
      "create",
      "--draft",
      "--base",
      "main",
      "--head",
      branch,
      "--title",
      `docs(knowledge): ${title}`,
      "--body",
      body,
    ],
    {
      cwd: worktree,
      encoding: "utf8",
    },
  );
  if (pr.status !== 0) return { ...result, error: `gh pr create: ${pr.stderr.trim()}` };
  return { ...result, pr: pr.stdout.trim().split("\n").pop() };
}
